import test from 'node:test';
import assert from 'node:assert/strict';
import { ApiError } from '../src/api.ts';
import { newOutboxId, isTransientOutboxError, retryDelayMs } from '../src/game/outbox.ts';
import { boundsOfStrokes, cloneStroke, transformSelectionStroke } from '../src/game/selection.ts';
import { computeStrokeBBox } from '../src/binary.ts';

function stroke(x, y) {
  const s = {
    color: [10, 20, 30, 255],
    baseWidth: 2,
    points: [{ x, y }],
    bbox: [0, 0, 0, 0],
  };
  s.bbox = computeStrokeBBox(s);
  return s;
}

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
  original.points.push({ x: 10, y: 0 });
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
    factor: 2000000,
    angle: 0,
  });
  assert.equal(scaled.points[1].x, 20000000);
  assert.equal(scaled.baseWidth, 4000000);
  const tiny = transformSelectionStroke(
    { ...original, baseWidth: 1e-9 },
    {
      kind: 'scale',
      center: { x: 0, y: 0 },
      deltaX: 0,
      deltaY: 0,
      factor: 0.0001,
      angle: 0,
    },
  );
  assert.equal(tiny.baseWidth, 1e-12);
});
