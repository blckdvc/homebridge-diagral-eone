import test from 'node:test';
import assert from 'node:assert/strict';
import { pollSeconds } from '../src/settings';

test('pollInterval is clamped between 15 and 3600 seconds', () => {
  assert.equal(pollSeconds(undefined), 60);
  assert.equal(pollSeconds('abc'), 60);
  assert.equal(pollSeconds(5), 15);
  assert.equal(pollSeconds(120), 120);
  assert.equal(pollSeconds(3_000_000), 3600);
  assert.ok(pollSeconds(Number.MAX_SAFE_INTEGER) * 1000 < 2 ** 31 - 1);
});
