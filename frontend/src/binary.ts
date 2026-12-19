import type { Action, RGBA, Stroke, StrokePoint } from './types';

export interface DecodedActionsStream {
  revision: number;
  truncateTo: number;
  actions: Action[];
}

function clamp(v: number, min: number, max: number): number {
  return v < min ? min : v > max ? max : v;
}

export function computeStrokeBBox(stroke: Stroke): [number, number, number, number] {
  const pts = stroke.points;
  if (pts.length === 0) {
    return [0, 0, 0, 0];
  }
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  let maxHalf = 0;
  for (const p of pts) {
    if (p.x < minX) minX = p.x;
    if (p.y < minY) minY = p.y;
    if (p.x > maxX) maxX = p.x;
    if (p.y > maxY) maxY = p.y;
    const half = (stroke.baseWidth * Math.max(p.widthScale, 1)) / 128 / 2;
    if (half > maxHalf) maxHalf = half;
  }
  const pad = maxHalf + 1;
  return [minX - pad, minY - pad, maxX + pad, maxY + pad];
}

/**
 * Encodes a stroke into the compact binary payload (without the leading kind byte).
 * Layout (little-endian):
 *   color u8[4], pen_type u8, base_width_x10 u16, point_count u16,
 *   x0 f32, y0 f32, w0 u8,
 *   then (point_count - 1) * (dx i16, dy i16, width_scale u8)
 */
export function encodeStroke(stroke: Stroke): Uint8Array {
  const pts = stroke.points;
  if (pts.length === 0) {
    throw new Error('Cannot encode a stroke with no points');
  }
  const color: RGBA = [
    clamp(Math.round(stroke.color[0]), 0, 255),
    clamp(Math.round(stroke.color[1]), 0, 255),
    clamp(Math.round(stroke.color[2]), 0, 255),
    clamp(Math.round(stroke.color[3]), 0, 255),
  ];
  const baseWidthX10 = clamp(Math.round(stroke.baseWidth * 10), 0, 65535);
  const x0 = pts[0].x;
  const y0 = pts[0].y;
  const w0 = clamp(Math.round(pts[0].widthScale), 0, 255);

  let curX = x0;
  let curY = y0;
  const deltas: Array<{ dx: number; dy: number; ws: number }> = [];

  for (let i = 1; i < pts.length; i++) {
    const target = pts[i];
    const baseX = curX;
    const baseY = curY;
    const baseW = pts[i - 1].widthScale;
    const dxTotal = target.x - baseX;
    const dyTotal = target.y - baseY;
    const maxAbs = Math.max(Math.abs(dxTotal), Math.abs(dyTotal));
    // Keep each quantized step safely inside the i16 range (±32768 / 4 = 8192).
    const steps = Math.max(1, Math.ceil(maxAbs / 4000));
    for (let k = 1; k <= steps; k++) {
      const tx = k === steps ? target.x : baseX + (dxTotal * k) / steps;
      const ty = k === steps ? target.y : baseY + (dyTotal * k) / steps;
      const tw = baseW + (target.widthScale - baseW) * (k / steps);
      let qdx = Math.round((tx - curX) * 4);
      let qdy = Math.round((ty - curY) * 4);
      qdx = clamp(qdx, -32768, 32767);
      qdy = clamp(qdy, -32768, 32767);
      curX += qdx * 0.25;
      curY += qdy * 0.25;
      deltas.push({ dx: qdx, dy: qdy, ws: clamp(Math.round(tw), 0, 255) });
      if (deltas.length >= 65534) break;
    }
    if (deltas.length >= 65534) break;
  }

  const pointCount = 1 + deltas.length;
  const out = new Uint8Array(18 + deltas.length * 5);
  const dv = new DataView(out.buffer);
  out[0] = color[0];
  out[1] = color[1];
  out[2] = color[2];
  out[3] = color[3];
  out[4] = stroke.penType;
  dv.setUint16(5, baseWidthX10, true);
  dv.setUint16(7, pointCount, true);
  dv.setFloat32(9, x0, true);
  dv.setFloat32(13, y0, true);
  out[17] = w0;
  let off = 18;
  for (const d of deltas) {
    dv.setInt16(off, d.dx, true);
    dv.setInt16(off + 2, d.dy, true);
    out[off + 4] = d.ws;
    off += 5;
  }
  return out;
}

export function encodeErase(targetSeq: number): Uint8Array {
  const out = new Uint8Array(4);
  new DataView(out.buffer).setUint32(0, targetSeq >>> 0, true);
  return out;
}

export function decodeStroke(payload: Uint8Array): Stroke {
  if (payload.length < 18) {
    throw new Error('Invalid stroke payload: too short');
  }
  const dv = new DataView(payload.buffer, payload.byteOffset, payload.byteLength);
  const color: RGBA = [payload[0], payload[1], payload[2], payload[3]];
  const penType = (payload[4] === 1 ? 1 : 0) as 0 | 1;
  const baseWidth = dv.getUint16(5, true) / 10;
  const pointCount = dv.getUint16(7, true);
  if (pointCount === 0) {
    throw new Error('Invalid stroke payload: zero points');
  }
  const expected = 18 + 5 * (pointCount - 1);
  if (payload.length < expected) {
    throw new Error('Invalid stroke payload: truncated point data');
  }
  const x0 = dv.getFloat32(9, true);
  const y0 = dv.getFloat32(13, true);
  const w0 = payload[17];
  const points: StrokePoint[] = [{ x: x0, y: y0, widthScale: w0 }];
  let curX = x0;
  let curY = y0;
  let off = 18;
  for (let i = 1; i < pointCount; i++) {
    const dx = dv.getInt16(off, true);
    const dy = dv.getInt16(off + 2, true);
    const ws = payload[off + 4];
    curX += dx * 0.25;
    curY += dy * 0.25;
    points.push({ x: curX, y: curY, widthScale: ws });
    off += 5;
  }
  const stroke: Stroke = {
    color,
    penType,
    baseWidth,
    points,
    bbox: [0, 0, 0, 0],
  };
  stroke.bbox = computeStrokeBBox(stroke);
  return stroke;
}

export function decodeActionPayload(
  kind: 0 | 1,
  payload: Uint8Array,
): { stroke?: Stroke; targetSeq?: number } {
  if (kind === 0) {
    return { stroke: decodeStroke(payload) };
  }
  if (payload.length < 4) {
    throw new Error('Invalid erase payload');
  }
  const targetSeq = new DataView(
    payload.buffer,
    payload.byteOffset,
    payload.byteLength,
  ).getUint32(0, true);
  return { targetSeq };
}

export function decodeActionsStream(buffer: ArrayBuffer | Uint8Array): DecodedActionsStream {
  const bytes = buffer instanceof Uint8Array ? buffer : new Uint8Array(buffer);
  if (bytes.length < 8) {
    throw new Error('Invalid actions stream: missing header');
  }
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const revision = dv.getUint32(0, true);
  const truncateTo = dv.getUint32(4, true);
  let off = 8;
  const actions: Action[] = [];
  while (off + 9 <= bytes.length) {
    const seq = dv.getUint32(off, true);
    const kindByte = bytes[off + 4];
    if (kindByte !== 0 && kindByte !== 1) {
      throw new Error('Invalid action kind in stream');
    }
    const kind = kindByte as 0 | 1;
    const payloadLen = dv.getUint32(off + 5, true);
    off += 9;
    if (off + payloadLen > bytes.length) {
      throw new Error('Invalid actions stream: truncated payload');
    }
    const payload = bytes.slice(off, off + payloadLen);
    off += payloadLen;
    const decoded = decodeActionPayload(kind, payload);
    const action: Action = { seq, kind, payload };
    if (decoded.stroke) {
      decoded.stroke.seq = seq;
      action.stroke = decoded.stroke;
    }
    if (decoded.targetSeq !== undefined) {
      action.targetSeq = decoded.targetSeq;
    }
    actions.push(action);
  }
  return { revision, truncateTo, actions };
}
