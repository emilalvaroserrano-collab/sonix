import { test } from 'node:test';
import assert from 'node:assert/strict';

test('shared types module loads', async () => {
  const mod = await import('../src/types.js');
  assert.equal(typeof mod, 'object');
});
