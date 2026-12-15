// Run: node extension/test/unit/page_coverage.test.mjs
// The page-coverage helper's take queue (extension/test/harness/page-coverage.mjs, report-only page-src coverage): a
// take asked for before a navigation waits its turn behind the one in flight, and the timer's take is skipped while one
// is in flight or queued, so a page that blocks takePreciseCoverage never piles takes up behind it (R6-R1).
import assert from 'node:assert';
import { takeQueue } from '../harness/page-coverage.mjs';
import { check, finish } from './core-kit.mjs';

// A run whose every call waits until the test releases it: { run, calls, release() }
function gated() {
  const waiting = [];
  const out = { calls: 0, run: () => { out.calls++; return new Promise(res => waiting.push(res)); }, release: () => waiting.shift()?.() };
  return out;
}
const turn = () => new Promise(res => setImmediate(res));

await check('[R6-R1] the timer\'s take is skipped while a take is in flight or queued; asked-for takes queue', async () => {
  const g = gated();
  const q = takeQueue(g.run);
  const first = q.tick();
  await turn();
  assert.strictEqual(g.calls, 1);
  for (let i = 0; i < 5; i++) assert.strictEqual(q.tick(), null, 'a tick while one is in flight starts nothing');
  const asked = q.take();
  assert.strictEqual(q.tick(), null, 'a tick while one is queued starts nothing');
  g.release();
  await first;
  await turn();
  assert.strictEqual(g.calls, 2, 'the asked-for take ran after the first');
  g.release();
  await asked;
  assert.notStrictEqual(q.tick(), null, 'idle again: the timer takes');
  await turn();
  assert.strictEqual(g.calls, 3);
  g.release();
});

await check('[R6-R1] a take that throws doesn\'t stop the ones after it', async () => {
  let calls = 0;
  const q = takeQueue(async () => { calls++; if (calls === 1) throw new Error('page gone'); });
  await q.take();
  await q.take();
  assert.strictEqual(calls, 2);
});

finish('page_coverage');
