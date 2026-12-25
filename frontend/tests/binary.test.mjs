import test from 'node:test';
import assert from 'node:assert/strict';
import {
  computeStrokeBBox,
  decodeActionPayload,
  decodeActionsStream,
  decodeStroke,
  encodeErase,
  encodeStroke,
} from '../src/binary.ts';
import { simplifyRDP } from '../src/canvas/simplify.ts';
import { findTopHit, hitTestStroke, strokeIntersectsRect } from '../src/canvas/hitTest.ts';
import { fitCameraToCrop } from '../src/canvas/camera.ts';

function makeStroke(points, overrides = {}) {
  const stroke = {
    color: [10, 20, 30, 255],
    baseWidth: 2.5,
    points,
    bbox: [0, 0, 0, 0],
    ...overrides,
  };
  stroke.bbox = computeStrokeBBox(stroke);
  return stroke;
}

test('stroke encode -> decode roundtrip preserves f32 width and points', () => {
  const stroke = makeStroke([
    { x: 0, y: 0 },
    { x: 1.25, y: -2.5 },
    { x: 10.75, y: 4.0 },
    { x: -3.0, y: 7.25 },
  ]);
  const payload = encodeStroke(stroke, 1);
  assert.equal(payload.length, 19 + 4 * 3);
  const decoded = decodeStroke(payload);
  assert.deepEqual(decoded.color, [10, 20, 30, 255]);
  assert.equal(decoded.baseWidth, 2.5);
  assert.equal(decoded.points.length, 4);
  assert.ok(Math.abs(decoded.points[0].x - 0) < 1e-4);
  assert.ok(Math.abs(decoded.points[1].x - 1.25) < 0.13);
  assert.ok(Math.abs(decoded.points[1].y - -2.5) < 0.13);
  assert.ok(Math.abs(decoded.points[3].x - -3.0) < 0.05);
  assert.ok(Math.abs(decoded.points[3].y - 7.25) < 0.05);
});

test('large jump inserts intermediate points to avoid i16 overflow', () => {
  const stroke = makeStroke(
    [
      { x: 0, y: 0 },
      { x: 25000, y: -19000 },
    ],
    { baseWidth: 4 },
  );
  const payload = encodeStroke(stroke, 1);
  const decoded = decodeStroke(payload);
  assert.ok(decoded.points.length > 2);
  const last = decoded.points[decoded.points.length - 1];
  assert.ok(Math.abs(last.x - 25000) < 0.5, `last.x=${last.x}`);
  assert.ok(Math.abs(last.y - -19000) < 0.5, `last.y=${last.y}`);
  assert.equal(decoded.baseWidth, 4);
});

test('single point stroke encodes to 19 bytes', () => {
  const payload = encodeStroke(makeStroke([{ x: 5.5, y: -3.25 }]), 1);
  assert.equal(payload.length, 19);
  const decoded = decodeStroke(payload);
  assert.equal(decoded.points.length, 1);
  assert.ok(Math.abs(decoded.points[0].x - 5.5) < 1e-4);
  assert.ok(Math.abs(decoded.points[0].y - -3.25) < 1e-4);
});

test('erase payload and action stream framing decode', () => {
  const strokePayload = encodeStroke(
    makeStroke([
      { x: 0, y: 0 },
      { x: 4, y: 4 },
    ]),
    1,
  );
  const erasePayload = encodeErase(0);
  assert.equal(erasePayload.length, 4);
  assert.equal(decodeActionPayload(1, erasePayload).targetSeq, 0);

  const header = new Uint8Array(8);
  const dv = new DataView(header.buffer);
  dv.setUint32(0, 42, true);
  dv.setUint32(4, 0xffffffff, true);

  const buildRecord = (seq, kind, payload) => {
    const rec = new Uint8Array(9 + payload.length);
    const rv = new DataView(rec.buffer);
    rv.setUint32(0, seq, true);
    rec[4] = kind;
    rv.setUint32(5, payload.length, true);
    rec.set(payload, 9);
    return rec;
  };

  const rec0 = buildRecord(0, 0, strokePayload);
  const rec1 = buildRecord(1, 1, erasePayload);
  const stream = new Uint8Array(8 + rec0.length + rec1.length);
  stream.set(header, 0);
  stream.set(rec0, 8);
  stream.set(rec1, 8 + rec0.length);

  const decoded = decodeActionsStream(stream);
  assert.equal(decoded.revision, 42);
  assert.equal(decoded.truncateTo, 0xffffffff);
  assert.equal(decoded.actions.length, 2);
  assert.equal(decoded.actions[0].seq, 0);
  assert.equal(decoded.actions[0].kind, 0);
  assert.ok(decoded.actions[0].stroke);
  assert.equal(decoded.actions[0].stroke.seq, 0);
  assert.equal(decoded.actions[1].kind, 1);
  assert.equal(decoded.actions[1].targetSeq, 0);

  const badKind = stream.slice();
  badKind[8 + 4] = 2;
  assert.throws(() => decodeActionsStream(badKind), /Invalid action kind/);
});

test('RDP simplifies collinear points', () => {
  const pts = [];
  for (let i = 0; i < 50; i++) {
    pts.push({ x: i, y: 0 });
  }
  const simplified = simplifyRDP(pts, 0.5);
  assert.equal(simplified.length, 2);
  assert.equal(simplified[0].x, 0);
  assert.equal(simplified[1].x, 49);
});

test('hit testing finds topmost stroke near segment and respects eraser radius', () => {
  const a = makeStroke([
    { x: 0, y: 0 },
    { x: 100, y: 0 },
  ]);
  a.seq = 0;
  const b = makeStroke(
    [
      { x: 0, y: 20 },
      { x: 100, y: 20 },
    ],
    { color: [200, 0, 0, 255] },
  );
  b.seq = 1;
  assert.equal(hitTestStroke(a, 50, 1, 1), true);
  assert.equal(hitTestStroke(a, 50, 30, 1), false);
  assert.equal(hitTestStroke(a, 50, 10, 1), false);
  assert.equal(hitTestStroke(a, 50, 10, 12), true);
  assert.equal(findTopHit([a, b], 50, 20, 2)?.seq, 1);
  assert.equal(findTopHit([a, b], 50, 0, 2)?.seq, 0);
});

test('rectangle selection uses stroke geometry instead of only bbox overlap', () => {
  // Diagonal stroke from (0,0) to (100,100): its bbox covers the top-right
  // corner (80,0)-(100,20), but the curve itself stays far from that corner.
  const diagonal = makeStroke([
    { x: 0, y: 0 },
    { x: 100, y: 100 },
  ]);
  assert.equal(strokeIntersectsRect(diagonal, [80, 0, 100, 20]), false);
  assert.equal(strokeIntersectsRect(diagonal, [40, 40, 60, 60]), true);
  assert.equal(strokeIntersectsRect(diagonal, [90, 10, 110, 30]), false);
  // A segment crossing a thin rectangle is selected even when no endpoint is inside.
  assert.equal(strokeIntersectsRect(diagonal, [10, 45, 90, 55]), true);
  // Single-point dots respect their radius.
  const dot = makeStroke([{ x: 50, y: 50 }], { baseWidth: 16 });
  assert.equal(strokeIntersectsRect(dot, [58, 40, 70, 60]), true);
  assert.equal(strokeIntersectsRect(dot, [62, 40, 70, 60]), false);
});

test('saved crop restores contain-fit across desktop and portrait viewports', () => {
  const desktopCrop = { cam_x: 120, cam_y: -40, cam_zoom: 1, cam_w: 480, cam_h: 320 };
  const portrait = fitCameraToCrop(desktopCrop, 390, 844);
  assert.equal(portrait.x, 120);
  assert.equal(portrait.y, -40);
  assert.ok(480 * portrait.zoom <= 390);
  assert.ok(320 * portrait.zoom <= 844);
  assert.ok(Math.abs(480 * portrait.zoom - 390 * 0.96) < 0.01);

  const mobileCrop = { cam_x: -8, cam_y: 14, cam_zoom: 2, cam_w: 160, cam_h: 106.6666667 };
  const desktop = fitCameraToCrop(mobileCrop, 1280, 800);
  assert.equal(desktop.x, -8);
  assert.equal(desktop.y, 14);
  assert.ok(160 * desktop.zoom <= 1280);
  assert.ok(106.6666667 * desktop.zoom <= 800);
  assert.ok(Math.abs(106.6666667 * desktop.zoom - 800 * 0.96) < 0.01);
});

test('stroke encoding keeps sub-pixel accuracy across zoom levels', () => {
  for (const zoom of [0.000001, 0.001, 1, 100, 5000, 1000000]) {
    const stroke = makeStroke([
      { x: 0, y: 0 },
      { x: 0.137, y: -0.291 },
      { x: 0.413, y: 0.089 },
    ]);
    const payload = encodeStroke(stroke, zoom);
    const decoded = decodeStroke(payload);
    assert.ok(decoded.points.length >= stroke.points.length);
    for (const target of stroke.points) {
      const err = Math.min(
        ...decoded.points.map((p) => Math.hypot(p.x - target.x, p.y - target.y)),
      );
      assert.ok(err < 0.5 / zoom, `zoom=${zoom} err=${err}`);
    }
  }
});

test('f32 stroke widths preserve twelve orders of magnitude', () => {
  for (const baseWidth of [1e-12, 0.0001, 0.1, 2.55, 1e6, 1e12]) {
    for (const zoom of [0.000001, 1, 1000000]) {
      const stroke = makeStroke(
        [
          { x: 0, y: 0 },
          { x: 0.137, y: -0.291 },
        ],
        { baseWidth },
      );
      const payload = encodeStroke(stroke, zoom);
      const decoded = decodeStroke(payload);
      assert.ok(
        Math.abs(decoded.baseWidth - baseWidth) <= Math.abs(baseWidth) * 1e-6,
        `width=${baseWidth} decoded=${decoded.baseWidth}`,
      );
      const last = decoded.points[decoded.points.length - 1];
      assert.ok(Math.abs(last.x - 0.137) < 0.5 / zoom);
      assert.ok(Math.abs(last.y + 0.291) < 0.5 / zoom);
    }
  }
});
