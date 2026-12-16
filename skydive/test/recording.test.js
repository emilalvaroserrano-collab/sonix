import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRecordingExecutor } from '../src/executors/recording.js';

test('recording executor logs calls and returns OK', async () => {
  const ex = createRecordingExecutor({ screen: { width: 100, height: 50 } });
  const r = await ex.perform({ id: 'a', name: 'left_click', input: { coordinate: [1, 2] } });
  assert.equal(r.text, 'OK');
  assert.deepEqual(ex.log.map((c) => c.name), ['left_click']);
});

test('recording executor serves queued screenshots then repeats the last', async () => {
  const a = Buffer.from('a');
  const b = Buffer.from('b');
  const ex = createRecordingExecutor({ screen: { width: 10, height: 10 }, shots: [a, b] });
  assert.equal((await ex.screenshot()).png, a);
  assert.equal((await ex.perform({ id: 's', name: 'screenshot', input: {} })).png, b);
  assert.equal((await ex.screenshot()).png, b);
});

test('recording executor can be told to fail a named action', async () => {
  const ex = createRecordingExecutor({ screen: { width: 10, height: 10 }, failOn: new Set(['type']) });
  await assert.rejects(ex.perform({ id: 't', name: 'type', input: { text: 'x' } }), /simulated failure/);
});

test('cursor_position answers in toolset text form', async () => {
  const ex = createRecordingExecutor({ screen: { width: 10, height: 10 } });
  await ex.perform({ id: 'm', name: 'mouse_move', input: { coordinate: [3, 4] } });
  assert.equal((await ex.perform({ id: 'c', name: 'cursor_position', input: {} })).text, 'X=3, Y=4');
});
