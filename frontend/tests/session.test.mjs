import test from 'node:test';
import assert from 'node:assert/strict';
import {
  AUTH_TOKEN_STORAGE_KEY,
  clearStoredToken,
  loadStoredToken,
  normalizeToken,
  saveStoredToken,
} from '../src/session.ts';

function memoryStorage() {
  const data = new Map();
  return {
    getItem(key) {
      return data.has(key) ? data.get(key) : null;
    },
    setItem(key, value) {
      data.set(key, String(value));
    },
    removeItem(key) {
      data.delete(key);
    },
  };
}

test('normalizeToken accepts bare tokens and full #fragment links only', () => {
  assert.equal(normalizeToken('  abc_DEF-123  '), 'abc_DEF-123');
  assert.equal(
    normalizeToken('https://draw.example.com/path/?x=1#abc_DEF-123'),
    'abc_DEF-123',
  );
  assert.equal(normalizeToken('https://draw.example.com/#tok'), 'tok');
  assert.equal(normalizeToken('https://draw.example.com/?tok'), '');
  assert.equal(normalizeToken('?tok'), '');
  assert.equal(normalizeToken('/?tok'), '');
  assert.equal(normalizeToken('   '), '');
});

test('stored session token helpers save, load and clear cleanly', () => {
  const storage = memoryStorage();
  assert.equal(loadStoredToken(storage), null);
  saveStoredToken('player-token', storage);
  assert.equal(storage.getItem(AUTH_TOKEN_STORAGE_KEY), 'player-token');
  assert.equal(loadStoredToken(storage), 'player-token');
  saveStoredToken('  ', storage);
  assert.equal(loadStoredToken(storage), null);
  saveStoredToken('second', storage);
  clearStoredToken(storage);
  assert.equal(loadStoredToken(storage), null);
});
