import test from 'node:test';
import assert from 'node:assert/strict';
import { GameStore } from '../src/game/store.ts';
import { ApiError } from '../src/api.ts';
import { newOutboxId, isTransientOutboxError, retryDelayMs } from '../src/game/outbox.ts';
import { boundsOfStrokes, cloneStroke, transformSelectionStroke } from '../src/game/selection.ts';
import { computeStrokeBBox } from '../src/binary.ts';

function stroke(x, y) {
  const s = {
    color: [10, 20, 30, 255],
    penType: 0,
    baseWidth: 2,
    points: [{ x, y, widthScale: 128 }],
    bbox: [0, 0, 0, 0],
  };
  s.bbox = computeStrokeBBox(s);
  return s;
}

test('GameStore tracks sparse actions and visible strokes', () => {
  const store = new GameStore();
  const a = { seq: 0, kind: 0, payload: new Uint8Array(), stroke: { ...stroke(1, 2), seq: 0 } };
  const b = { seq: 1, kind: 0, payload: new Uint8Array(), stroke: { ...stroke(4, 6), seq: 1 } };
  const erase = { seq: 2, kind: 1, payload: new Uint8Array(), targetSeq: 0 };
  store.replaceAll([a, b, erase]);
  assert.equal(store.size, 3);
  assert.deepEqual(store.visibleStrokes(2).map((s) => s.seq), [1]);
  assert.deepEqual(store.truncateFrom(1).map((x) => x.seq), [1, 2]);
  assert.equal(store.last().seq, 0);
});

test('outbox helpers classify transient failures and jitter delays', () => {
  assert.equal(isTransientOutboxError(new ApiError(0, 'network', 'offline', true)), true);
  assert.equal(isTransientOutboxError(new ApiError(503, 'unavailable')), true);
  assert.equal(isTransientOutboxError(new ApiError(429, 'slow')), true);
  assert.equal(isTransientOutboxError(new ApiError(400, 'bad')), false);
  assert.equal(retryDelayMs(0, () => 0.5), 500);
  assert.equal(retryDelayMs(2, () => 0.5), 3000);
  assert.equal(newOutboxId(() => 'fixed-id'), 'fixed-id');
  assert.ok(newOutboxId().length > 0);
});

test('selection helpers clone, bounds and transform strokes', () => {
  const original = { ...stroke(0, 0), seq: 3 };
  original.points.push({ x: 10, y: 0, widthScale: 128 });
  original.bbox = computeStrokeBBox(original);
  const copy = cloneStroke(original);
  copy.points[0].x = 99;
  assert.equal(original.points[0].x, 0);
  assert.deepEqual(boundsOfStrokes([original]), original.bbox);
  const moved = transformSelectionStroke(original, {
    kind: 'move',
    center: { x: 0, y: 0 },
    deltaX: 5,
    deltaY: -2,
    factor: 1,
    angle: 0,
  });
  assert.equal(moved.points[1].x, 15);
  assert.equal(moved.points[1].y, -2);
  const scaled = transformSelectionStroke(original, {
    kind: 'scale',
    center: { x: 0, y: 0 },
    deltaX: 0,
    deltaY: 0,
    factor: 2,
    angle: 0,
  });
  assert.equal(scaled.points[1].x, 20);
  assert.equal(scaled.baseWidth, 4);
});
