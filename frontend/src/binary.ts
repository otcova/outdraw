import type { Action, RGBA, Stroke, StrokePoint } from './types';

export interface DecodedActionsStream {
  revision: number;
  truncateTo: number;
  actions: Action[];
}

export interface EncodedStroke {
  kind: 0 | 2 | 3;
  payload: Uint8Array;
}

function clamp(v: number, min: number, max: number): number {
  return v < min ? min : v > max ? max : v;
}

export function isStrokeKind(kind: number): kind is 0 | 2 | 3 {
  return kind === 0 || kind === 2 || kind === 3;
}

export function strokeHalfWidth(stroke: Stroke, widthScale: number): number {
  return stroke.penType === 0
    ? stroke.baseWidth / 2
    : (stroke.baseWidth * Math.max(widthScale, 1)) / 128 / 2;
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
    const half = strokeHalfWidth(stroke, p.widthScale);
    if (half > maxHalf) maxHalf = half;
  }
  const pad = maxHalf + 1;
  return [minX - pad, minY - pad, maxX + pad, maxY + pad];
}

function encodeStrokeWithStep(
  stroke: Stroke,
  kind: 0 | 2 | 3,
  deltaExp: number,
): Uint8Array {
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
  const wide = kind === 3;
  const headerLen = wide ? 21 : kind === 2 ? 19 : 18;
  const baseWidthX10 = clamp(Math.round(stroke.baseWidth * 10), 0, 65535);
  const x0 = pts[0].x;
  const y0 = pts[0].y;
  const w0 = clamp(Math.round(pts[0].widthScale), 0, 255);
  const step = kind === 2 || kind === 3 ? 2 ** deltaExp : 0.25;
  const maxDelta = kind === 2 || kind === 3 ? 30000 : 4000;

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
    const steps = Math.max(1, Math.ceil(maxAbs / (step * maxDelta)));
    for (let k = 1; k <= steps; k++) {
      const tx = k === steps ? target.x : baseX + (dxTotal * k) / steps;
      const ty = k === steps ? target.y : baseY + (dyTotal * k) / steps;
      const tw = baseW + (target.widthScale - baseW) * (k / steps);
      let qdx = Math.round((tx - curX) / step);
      let qdy = Math.round((ty - curY) / step);
      qdx = clamp(qdx, -32768, 32767);
      qdy = clamp(qdy, -32768, 32767);
      curX += qdx * step;
      curY += qdy * step;
      deltas.push({ dx: qdx, dy: qdy, ws: clamp(Math.round(tw), 0, 255) });
      if (deltas.length >= 65534) break;
    }
    if (deltas.length >= 65534) break;
  }

  const pointCount = 1 + deltas.length;
  const out = new Uint8Array(headerLen + deltas.length * 5);
  const dv = new DataView(out.buffer);
  out[0] = color[0];
  out[1] = color[1];
  out[2] = color[2];
  out[3] = color[3];
  out[4] = stroke.penType;
  if (wide) {
    dv.setFloat32(5, stroke.baseWidth, true);
    dv.setUint16(9, pointCount, true);
    dv.setFloat32(11, x0, true);
    dv.setFloat32(15, y0, true);
    out[19] = w0;
    dv.setInt8(20, deltaExp);
  } else {
    dv.setUint16(5, baseWidthX10, true);
    dv.setUint16(7, pointCount, true);
    dv.setFloat32(9, x0, true);
    dv.setFloat32(13, y0, true);
    out[17] = w0;
    if (kind === 2) dv.setInt8(18, deltaExp);
  }
  let off = headerLen;
  for (const d of deltas) {
    dv.setInt16(off, d.dx, true);
    dv.setInt16(off + 2, d.dy, true);
    out[off + 4] = d.ws;
    off += 5;
  }
  return out;
}

/**
 * Encodes a legacy fixed-step stroke (kind 0). Layout:
 *   color u8[4], pen_type u8, base_width_x10 u16, point_count u16,
 *   x0 f32, y0 f32, w0 u8,
 *   then (point_count - 1) * (dx i16, dy i16, width_scale u8)
 */
export function encodeStroke(stroke: Stroke): Uint8Array {
  return encodeStrokeWithStep(stroke, 0, -2);
}

/**
 * Chooses a zoom-aware exponent for a kind=2 stroke, falling back to kind=0
 * when the optimal step matches the legacy 2^-2 quantization.
 */
export function encodeStrokeV2(stroke: Stroke, zoom: number): EncodedStroke {
  const maxStep = 0.25 / Math.max(zoom, 1e-6);
  const exponent = clamp(Math.ceil(Math.log2(maxStep)), -24, 8);
  const widthFitsLegacy =
    Number.isFinite(stroke.baseWidth) &&
    stroke.baseWidth >= 0.1 &&
    stroke.baseWidth <= 6553.5 &&
    Math.abs(stroke.baseWidth * 10 - Math.round(stroke.baseWidth * 10)) < 1e-6;
  if (!widthFitsLegacy) {
    return {
      kind: 3,
      payload: encodeStrokeWithStep(stroke, 3, exponent),
    };
  }
  if (exponent === -2) {
    return { kind: 0, payload: encodeStroke(stroke) };
  }
  return {
    kind: 2,
    payload: encodeStrokeWithStep(stroke, 2, exponent),
  };
}

export function encodeErase(targetSeq: number): Uint8Array {
  const out = new Uint8Array(4);
  new DataView(out.buffer).setUint32(0, targetSeq >>> 0, true);
  return out;
}

export function decodeStroke(
  payload: Uint8Array,
  kind: 0 | 2 | 3 = 0,
): Stroke {
  const wide = kind === 3;
  const headerLen = wide ? 21 : kind === 2 ? 19 : 18;
  if (payload.length < headerLen) {
    throw new Error('Invalid stroke payload: too short');
  }
  const dv = new DataView(payload.buffer, payload.byteOffset, payload.byteLength);
  const color: RGBA = [payload[0], payload[1], payload[2], payload[3]];
  const penType = (payload[4] === 1 ? 1 : 0) as 0 | 1;
  const baseWidth = wide
    ? dv.getFloat32(5, true)
    : dv.getUint16(5, true) / 10;
  if (!Number.isFinite(baseWidth) || baseWidth <= 0) {
    throw new Error('Invalid stroke payload: invalid base width');
  }
  const pointCount = dv.getUint16(wide ? 9 : 7, true);
  if (pointCount === 0) {
    throw new Error('Invalid stroke payload: zero points');
  }
  const expected = headerLen + 5 * (pointCount - 1);
  if (payload.length < expected) {
    throw new Error('Invalid stroke payload: truncated point data');
  }
  let step = 0.25;
  if (kind === 2 || kind === 3) {
    const deltaExp = dv.getInt8(wide ? 20 : 18);
    if (deltaExp < -24 || deltaExp > 8) {
      throw new Error('Invalid stroke payload: delta exponent out of range');
    }
    step = 2 ** deltaExp;
  }
  const x0 = dv.getFloat32(wide ? 11 : 9, true);
  const y0 = dv.getFloat32(wide ? 15 : 13, true);
  if (!Number.isFinite(x0) || !Number.isFinite(y0)) {
    throw new Error('Invalid stroke payload: non-finite origin');
  }
  const w0 = payload[wide ? 19 : 17];
  const points: StrokePoint[] = [{ x: x0, y: y0, widthScale: w0 }];
  let curX = x0;
  let curY = y0;
  let off = headerLen;
  for (let i = 1; i < pointCount; i++) {
    const dx = dv.getInt16(off, true);
    const dy = dv.getInt16(off + 2, true);
    const ws = payload[off + 4];
    curX += dx * step;
    curY += dy * step;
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
  kind: 0 | 1 | 2 | 3,
  payload: Uint8Array,
): { stroke?: Stroke; targetSeq?: number } {
  if (kind === 0 || kind === 2 || kind === 3) {
    return { stroke: decodeStroke(payload, kind) };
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
    if (kindByte !== 0 && kindByte !== 1 && kindByte !== 2 && kindByte !== 3) {
      throw new Error('Invalid action kind in stream');
    }
    const kind = kindByte as 0 | 1 | 2 | 3;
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
