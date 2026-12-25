import test from 'node:test';
import assert from 'node:assert/strict';
import {
  computeStrokeBBox,
  decodeActionPayload,
  decodeActionsStream,
  decodeStroke,
  encodeErase,
  encodeStroke,
  encodeStrokeV2,
} from '../src/binary.ts';
import { simplifyRDP, speedToWidthScale } from '../src/canvas/simplify.ts';
import { findTopHit, hitTestStroke, strokeIntersectsRect } from '../src/canvas/hitTest.ts';
import { fitCameraToCrop } from '../src/canvas/camera.ts';

function makeStroke(points, overrides = {}) {
  const stroke = {
    color: [10, 20, 30, 255],
    penType: 0,
    baseWidth: 2.5,
    points,
    bbox: [0, 0, 0, 0],
    ...overrides,
  };
  stroke.bbox = computeStrokeBBox(stroke);
  return stroke;
}

test('stroke encode -> decode roundtrip', () => {
  const stroke = makeStroke([
    { x: 0, y: 0, widthScale: 128 },
    { x: 1.25, y: -2.5, widthScale: 160 },
    { x: 10.75, y: 4.0, widthScale: 90 },
    { x: -3.0, y: 7.25, widthScale: 255 },
  ]);
  const payload = encodeStroke(stroke);
  assert.equal(payload.length, 18 + 5 * 3);
  const decoded = decodeStroke(payload);
  assert.deepEqual(decoded.color, [10, 20, 30, 255]);
  assert.equal(decoded.penType, 0);
  assert.equal(decoded.baseWidth, 2.5);
  assert.equal(decoded.points.length, 4);
  assert.ok(Math.abs(decoded.points[0].x - 0) < 1e-4);
  assert.ok(Math.abs(decoded.points[1].x - 1.25) < 0.13);
  assert.ok(Math.abs(decoded.points[1].y - -2.5) < 0.13);
  assert.equal(decoded.points[1].widthScale, 160);
  assert.equal(decoded.points[3].widthScale, 255);
  assert.ok(Math.abs(decoded.points[3].x - -3.0) < 0.05);
  assert.ok(Math.abs(decoded.points[3].y - 7.25) < 0.05);
});

test('large jump inserts intermediate points to avoid i16 overflow', () => {
  const stroke = makeStroke(
    [
      { x: 0, y: 0, widthScale: 128 },
      { x: 25000, y: -19000, widthScale: 220 },
    ],
    { penType: 1, baseWidth: 4 },
  );
  const payload = encodeStroke(stroke);
  const decoded = decodeStroke(payload);
  assert.ok(decoded.points.length > 2);
  const last = decoded.points[decoded.points.length - 1];
  assert.ok(Math.abs(last.x - 25000) < 0.5, `last.x=${last.x}`);
  assert.ok(Math.abs(last.y - -19000) < 0.5, `last.y=${last.y}`);
  assert.equal(decoded.penType, 1);
  assert.equal(decoded.baseWidth, 4);
  assert.equal(decoded.points[decoded.points.length - 1].widthScale, 220);
});

test('single point stroke encodes to 18 bytes', () => {
  const payload = encodeStroke(
    makeStroke([{ x: 5.5, y: -3.25, widthScale: 128 }]),
  );
  assert.equal(payload.length, 18);
  const decoded = decodeStroke(payload);
  assert.equal(decoded.points.length, 1);
  assert.ok(Math.abs(decoded.points[0].x - 5.5) < 1e-4);
  assert.ok(Math.abs(decoded.points[0].y - -3.25) < 1e-4);
});

test('erase payload and action stream framing decode', () => {
  const strokePayload = encodeStroke(
    makeStroke([
      { x: 0, y: 0, widthScale: 128 },
      { x: 4, y: 4, widthScale: 128 },
    ]),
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
});

test('RDP simplifies collinear points', () => {
  const pts = [];
  for (let i = 0; i < 50; i++) {
    pts.push({ x: i, y: 0, widthScale: 128 });
  }
  const simplified = simplifyRDP(pts, 0.5);
  assert.equal(simplified.length, 2);
  assert.equal(simplified[0].x, 0);
  assert.equal(simplified[1].x, 49);
});

test('faster movement produces a thicker dynamic-pen stroke', () => {
  const slow = speedToWidthScale(0);
  const medium = speedToWidthScale(1.25);
  const fast = speedToWidthScale(2.5);
  assert.equal(slow, 64);
  assert.equal(fast, 220);
  assert.ok(slow < medium && medium < fast);
});

test('hit testing finds topmost stroke near segment and respects eraser radius', () => {
  const a = makeStroke([
    { x: 0, y: 0, widthScale: 128 },
    { x: 100, y: 0, widthScale: 128 },
  ]);
  a.seq = 0;
  const b = makeStroke(
    [
      { x: 0, y: 20, widthScale: 128 },
      { x: 100, y: 20, widthScale: 128 },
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
    { x: 0, y: 0, widthScale: 128 },
    { x: 100, y: 100, widthScale: 128 },
  ]);
  assert.equal(strokeIntersectsRect(diagonal, [80, 0, 100, 20]), false);
  assert.equal(strokeIntersectsRect(diagonal, [40, 40, 60, 60]), true);
  assert.equal(strokeIntersectsRect(diagonal, [90, 10, 110, 30]), false);
  // A segment crossing a thin rectangle is selected even when no endpoint is inside.
  assert.equal(strokeIntersectsRect(diagonal, [10, 45, 90, 55]), true);
  // Single-point dots respect their radius.
  const dot = makeStroke([{ x: 50, y: 50, widthScale: 128 }], { baseWidth: 16 });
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

  // Legacy frames without stored crop dimensions use the old 3:2 reference.
  const legacy = fitCameraToCrop(
    { cam_x: 0, cam_y: 0, cam_zoom: 1, cam_w: 0, cam_h: 0 },
    1000,
    800,
  );
  assert.ok(1146 * legacy.zoom <= 1000);
  assert.ok(764 * legacy.zoom <= 800);
});

test('v2 stroke encoding keeps sub-pixel accuracy across zoom levels', () => {
  for (const zoom of [0.001, 1, 100, 5000]) {
    const stroke = makeStroke([
      { x: 0, y: 0, widthScale: 128 },
      { x: 0.137, y: -0.291, widthScale: 128 },
      { x: 0.413, y: 0.089, widthScale: 128 },
    ]);
    const encoded = encodeStrokeV2(stroke, zoom);
    assert.ok(encoded.kind === 0 || encoded.kind === 2);
    const decoded = decodeStroke(encoded.payload, encoded.kind);
    assert.equal(decoded.points.length, stroke.points.length);
    for (let i = 0; i < stroke.points.length; i++) {
      const err = Math.hypot(
        decoded.points[i].x - stroke.points[i].x,
        decoded.points[i].y - stroke.points[i].y,
      );
      assert.ok(err < 0.5 / zoom, `zoom=${zoom} err=${err}`);
    }
  }
  assert.equal(encodeStrokeV2(makeStroke([{ x: 0, y: 0, widthScale: 128 }]), 1).kind, 0);
});

test('action stream decodes kind 2 strokes', () => {
  const stroke = makeStroke([
    { x: 0, y: 0, widthScale: 128 },
    { x: 0.25, y: 0.25, widthScale: 128 },
  ]);
  const encoded = encodeStrokeV2(stroke, 100);
  const stream = new Uint8Array(8 + 9 + encoded.payload.length);
  const dv = new DataView(stream.buffer);
  dv.setUint32(0, 7, true);
  dv.setUint32(4, 0xffffffff, true);
  dv.setUint32(8, 0, true);
  stream[12] = encoded.kind;
  dv.setUint32(13, encoded.payload.length, true);
  stream.set(encoded.payload, 17);
  const decoded = decodeActionsStream(stream);
  assert.equal(decoded.actions[0].kind, encoded.kind);
  assert.ok(decoded.actions[0].stroke);
  assert.ok(Math.abs(decoded.actions[0].stroke.points[1].x - 0.25) < 0.01);
});

test('v3 strokes preserve extreme widths and zoom levels', () => {
  for (const baseWidth of [0.000001, 0.05, 2.55, 1000000]) {
    for (const zoom of [0.000001, 1, 1000000]) {
      const stroke = makeStroke(
        [
          { x: 0, y: 0, widthScale: 128 },
          { x: 0.137, y: -0.291, widthScale: 160 },
        ],
        { baseWidth },
      );
      const encoded = encodeStrokeV2(stroke, zoom);
      assert.equal(encoded.kind, 3);
      assert.ok(encoded.payload.length >= 21 + 5);
      const decoded = decodeStroke(encoded.payload, encoded.kind);
      assert.ok(
        Math.abs(decoded.baseWidth - baseWidth) <= baseWidth * 1e-6,
        `width=${baseWidth} decoded=${decoded.baseWidth}`,
      );
      const last = decoded.points[decoded.points.length - 1];
      assert.ok(Math.abs(last.x - 0.137) < 0.5 / zoom);
      assert.ok(Math.abs(last.y + 0.291) < 0.5 / zoom);
    }
  }
});
