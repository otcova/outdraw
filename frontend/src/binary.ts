import type { Action, RGBA, Stroke, StrokePoint } from './types';

export interface DecodedActionsStream {
  revision: number;
  truncateTo: number;
  actions: Action[];
}

const STROKE_HEADER_LEN = 19;
const POINT_BYTES = 4;
const MAX_POINTS = 65535;
const DELTA_EXP_MIN = -24;
const DELTA_EXP_MAX = 24;

function clamp(v: number, min: number, max: number): number {
  return v < min ? min : v > max ? max : v;
}

export function isStrokeKind(kind: number): kind is 0 {
  return kind === 0;
}

export function strokeHalfWidth(stroke: Stroke): number {
  return stroke.baseWidth / 2;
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
  for (const p of pts) {
    if (p.x < minX) minX = p.x;
    if (p.y < minY) minY = p.y;
    if (p.x > maxX) maxX = p.x;
    if (p.y > maxY) maxY = p.y;
  }
  const pad = strokeHalfWidth(stroke) + 1;
  return [minX - pad, minY - pad, maxX + pad, maxY + pad];
}

/**
 * Encodes a static-width stroke:
 *   color u8[4], base_width f32, point_count u16, x0 f32, y0 f32,
 *   delta_exp i8, then (point_count - 1) * (dx i16, dy i16).
 */
export function encodeStroke(stroke: Stroke, zoom = 1): Uint8Array {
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
  const maxStep = 0.25 / Math.max(zoom, 1e-6);
  const deltaExp = clamp(Math.ceil(Math.log2(maxStep)), DELTA_EXP_MIN, DELTA_EXP_MAX);
  const step = 2 ** deltaExp;
  const maxDelta = 30000;
  const x0 = pts[0].x;
  const y0 = pts[0].y;

  let curX = x0;
  let curY = y0;
  const deltas: Array<{ dx: number; dy: number }> = [];
  for (let i = 1; i < pts.length; i++) {
    const target = pts[i];
    const baseX = curX;
    const baseY = curY;
    const dxTotal = target.x - baseX;
    const dyTotal = target.y - baseY;
    const maxAbs = Math.max(Math.abs(dxTotal), Math.abs(dyTotal));
    const steps = Math.max(1, Math.ceil(maxAbs / (step * maxDelta)));
    for (let k = 1; k <= steps; k++) {
      const tx = k === steps ? target.x : baseX + (dxTotal * k) / steps;
      const ty = k === steps ? target.y : baseY + (dyTotal * k) / steps;
      let qdx = Math.round((tx - curX) / step);
      let qdy = Math.round((ty - curY) / step);
      qdx = clamp(qdx, -32768, 32767);
      qdy = clamp(qdy, -32768, 32767);
      curX += qdx * step;
      curY += qdy * step;
      deltas.push({ dx: qdx, dy: qdy });
      if (deltas.length >= MAX_POINTS - 1) break;
    }
    if (deltas.length >= MAX_POINTS - 1) break;
  }

  const pointCount = 1 + deltas.length;
  const out = new Uint8Array(STROKE_HEADER_LEN + deltas.length * POINT_BYTES);
  const dv = new DataView(out.buffer);
  out.set(color, 0);
  dv.setFloat32(4, stroke.baseWidth, true);
  dv.setUint16(8, pointCount, true);
  dv.setFloat32(10, x0, true);
  dv.setFloat32(14, y0, true);
  dv.setInt8(18, deltaExp);
  let off = STROKE_HEADER_LEN;
  for (const d of deltas) {
    dv.setInt16(off, d.dx, true);
    dv.setInt16(off + 2, d.dy, true);
    off += POINT_BYTES;
  }
  return out;
}

export function encodeErase(targetSeq: number): Uint8Array {
  const out = new Uint8Array(4);
  new DataView(out.buffer).setUint32(0, targetSeq >>> 0, true);
  return out;
}

export function decodeStroke(payload: Uint8Array): Stroke {
  if (payload.length < STROKE_HEADER_LEN) {
    throw new Error('Invalid stroke payload: too short');
  }
  const dv = new DataView(payload.buffer, payload.byteOffset, payload.byteLength);
  const color: RGBA = [payload[0], payload[1], payload[2], payload[3]];
  const baseWidth = dv.getFloat32(4, true);
  if (!Number.isFinite(baseWidth) || baseWidth <= 0) {
    throw new Error('Invalid stroke payload: invalid base width');
  }
  const pointCount = dv.getUint16(8, true);
  if (pointCount === 0) {
    throw new Error('Invalid stroke payload: zero points');
  }
  const expected = STROKE_HEADER_LEN + POINT_BYTES * (pointCount - 1);
  if (payload.length !== expected) {
    throw new Error('Invalid stroke payload: invalid length');
  }
  const deltaExp = dv.getInt8(18);
  if (deltaExp < DELTA_EXP_MIN || deltaExp > DELTA_EXP_MAX) {
    throw new Error('Invalid stroke payload: delta exponent out of range');
  }
  const step = 2 ** deltaExp;
  const x0 = dv.getFloat32(10, true);
  const y0 = dv.getFloat32(14, true);
  if (!Number.isFinite(x0) || !Number.isFinite(y0)) {
    throw new Error('Invalid stroke payload: non-finite origin');
  }
  const points: StrokePoint[] = [{ x: x0, y: y0 }];
  let curX = x0;
  let curY = y0;
  let off = STROKE_HEADER_LEN;
  for (let i = 1; i < pointCount; i++) {
    const dx = dv.getInt16(off, true);
    const dy = dv.getInt16(off + 2, true);
    curX += dx * step;
    curY += dy * step;
    points.push({ x: curX, y: curY });
    off += POINT_BYTES;
  }
  const stroke: Stroke = {
    color,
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
