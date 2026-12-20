import { test } from 'node:test';
import assert from 'node:assert/strict';
import { clearOfWindowEdge } from './helpers/clock.js';

test('clearOfWindowEdge returns at once with time left in the window, and waits past an edge that is near', async () => {
  const minute = 60_000;
  let started = Date.now();
  await clearOfWindowEdge(minute, 15_000, 5 * minute + 1_000);
  assert.ok(Date.now() - started < 50, '59 s left: no wait');

  started = Date.now();
  await clearOfWindowEdge(minute, 15_000, 6 * minute - 100);
  const waited = Date.now() - started;
  assert.ok(waited >= 140 && waited < 1_000, `0.1 s left: waited past the edge (${waited} ms)`);
});
