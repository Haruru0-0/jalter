import { test } from 'node:test';
import assert from 'node:assert/strict';
import { CURVES, xpToNext, xpForLevel, levelFromXp, progress } from '../../src/features/leveling/curve.js';

test('CURVES lists the three curves', () => {
  assert.deepEqual(CURVES, ['linear', 'exponential', 'flat']);
});

test('exponential xpToNext follows 5L^2+50L+100', () => {
  assert.equal(xpToNext(0, 'exponential'), 100);
  assert.equal(xpToNext(1, 'exponential'), 155);
  assert.equal(xpToNext(2, 'exponential'), 220);
});

test('xpForLevel sums the steps', () => {
  assert.equal(xpForLevel(0, 'exponential'), 0);
  assert.equal(xpForLevel(2, 'exponential'), 255);
});

test('levelFromXp exponential boundaries', () => {
  assert.equal(levelFromXp(254, 'exponential'), 1);
  assert.equal(levelFromXp(255, 'exponential'), 2);
});

test('flat curve', () => {
  assert.equal(levelFromXp(299, 'flat'), 0);
  assert.equal(levelFromXp(300, 'flat'), 1);
  assert.equal(levelFromXp(600, 'flat'), 2);
});

test('linear xpToNext', () => {
  assert.equal(xpToNext(3, 'linear'), 250);
});

test('zero and negative XP are level 0', () => {
  for (const c of CURVES) {
    assert.equal(levelFromXp(0, c), 0);
    assert.equal(levelFromXp(-50, c), 0);
  }
});

test('levelFromXp inverts xpForLevel for 0..200', () => {
  for (const c of CURVES) {
    for (let n = 0; n <= 200; n++) {
      assert.equal(levelFromXp(xpForLevel(n, c), c), n);
    }
  }
});

test('progress', () => {
  assert.deepEqual(progress(300, 'flat'), { level: 1, into: 0, needed: 300 });
  assert.deepEqual(progress(-5, 'flat'), { level: 0, into: 0, needed: 300 });
  assert.deepEqual(progress(310, 'exponential'), { level: 2, into: 55, needed: 220 });
});
