// Run: node extension/test/unit/page_coverage.test.mjs
// The page-coverage helper's take queue (extension/test/harness/page-coverage.mjs, report-only page-src coverage): a
// take asked for before a navigation waits its turn behind the one in flight, and the timer's take is skipped while one
// is in flight or queued, so a page that blocks takePreciseCoverage never piles takes up behind it (R6-R1). A take asks
// every page at once, and an answer that comes after the take stopped waiting still folds in, also at the end (R7-T-5).
import assert from 'node:assert';
import { drain, takeAll, takeQueue } from '../harness/page-coverage.mjs';
import { check, finish } from './core-kit.mjs';

// A run whose every call waits until the test releases it: { run, calls, release() }
function gated() {
  const waiting = [];
  const out = { calls: 0, run: () => { out.calls++; return new Promise(res => waiting.push(res)); }, release: () => waiting.shift()?.() };
  return out;
}
const turn = () => new Promise(res => setImmediate(res));
// A turn of the event loop's timers phase too: a timer a broken wait set (0 or 1 ms) has fired by then
const timersTurn = () => new Promise(res => setTimeout(res, 1)).then(turn);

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

// Pages whose answers the test releases one by one: { ask(session), asked, answer(session) }
function pages() {
  const pending = new Map();
  return {
    asked: [],
    ask(s) { this.asked.push(s); return new Promise(res => pending.set(s, res)); },
    answer(s) { pending.get(s)?.({ result: s }); },
  };
}

await check('[R7-T-5] a take asks every page at once, and an answer after it stopped waiting still folds in', async () => {
  const p = pages(), folded = [], late = new Set();
  await takeAll(['a', 'b', 'c'], s => p.ask(s), r => folded.push(r.result), 0, late);
  assert.deepStrictEqual(p.asked, ['a', 'b', 'c'], 'every page asked before any answered');
  assert.deepStrictEqual(folded, [], 'nothing answered within the take');
  assert.strictEqual(late.size, 3);
  p.answer('b');
  p.answer('a');
  await turn();
  assert.deepStrictEqual(folded, ['b', 'a'], 'the late answers fold in as they come');
  assert.strictEqual(late.size, 1, 'only the page still to answer is out');
});

await check('[R7-T-5] the end waits for the answers still out before the counts are written', async () => {
  const p = pages(), folded = [], late = new Set();
  await takeAll(['a', 'b'], s => p.ask(s), r => folded.push(r.result), 0, late);
  let drained = false;
  const end = drain(late, 60000).then(() => { drained = true; });
  p.answer('a');
  await timersTurn();
  assert.strictEqual(drained, false, 'not written while a page is still to answer');
  p.answer('b');
  await end;
  assert.deepStrictEqual(folded, ['a', 'b']);
  assert.strictEqual(late.size, 0);
});

await check('[R7-T-5] a page that fails to answer is skipped; the others still fold', async () => {
  const folded = [], late = new Set();
  const ask = s => (s === 'gone' ? Promise.reject(new Error('target closed')) : Promise.resolve({ result: s }));
  await takeAll(['gone', 'a'], ask, r => folded.push(r.result), 60000, late);
  assert.deepStrictEqual(folded, ['a']);
  assert.strictEqual(late.size, 0);
});

finish('page_coverage');
