// Run: node extension/test/unit/core-async.test.mjs
// core/async.js (architecture.md §2.1 L0, §3.3): withTimeout bounds a promise and leaves no timer behind once it settled (frame pumps
// call it in hot loops); serialByKey/serialQueue run calls for one key one after another, a failure not stopping the
// next; mapLimit keeps at most n calls in flight and the results in the items' order. Invariants A1–A3.
// Timers are node's mock timers (moved by tick() only), so no check waits on the wall clock.
import assert from 'node:assert';
import process from 'node:process';
import { mock } from 'node:test';
import { setImmediate } from 'node:timers';
import { sleep, withTimeout, serialByKey, serialQueue, mapLimit } from '../../src/core/async.js';
import { TimeoutError } from '../../src/core/errors.js';
import { check, finish } from './core-kit.mjs';

mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'] });
// Every timer the code under test starts, until it fires or is cleared
const live = new Set();
const mockedSet = globalThis.setTimeout, mockedClear = globalThis.clearTimeout;
globalThis.setTimeout = (fn, ms, ...args) => {
  const id = mockedSet(() => { live.delete(id); fn(...args); }, ms);
  live.add(id);
  return id;
};
globalThis.clearTimeout = id => { live.delete(id); mockedClear(id); };

// Rejections nobody handled (a promise withTimeout gave up on must not become one)
const unhandled = [];
process.on('unhandledRejection', e => { unhandled.push(e); });

// Let promise chains run (setImmediate is not mocked)
const turns = async (n = 5) => { for (let i = 0; i < n; i++) await new Promise(r => setImmediate(r)); };
function deferred() {
  let resolve, reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}
// Whether a promise has settled yet, without waiting for it
function watch(p) {
  const state = { settled: false, value: undefined, error: undefined };
  p.then(v => { state.settled = true; state.value = v; }, e => { state.settled = true; state.error = e; });
  return state;
}

await check('[A1] the timer is cleared when the promise resolves or rejects before the timeout', async () => {
  live.clear();
  assert.strictEqual(await withTimeout(Promise.resolve('v'), 5000, 'probe'), 'v');
  assert.strictEqual(live.size, 0, 'a resolved call left its timer');
  await assert.rejects(withTimeout(Promise.reject(new Error('own failure')), 5000, 'probe'), /own failure/);
  assert.strictEqual(live.size, 0, 'a rejected call left its timer');
  const d = deferred();
  const w = watch(withTimeout(d.promise, 5000, 'probe'));
  mock.timers.tick(4000);
  await turns();
  assert.strictEqual(w.settled, false);
  d.resolve('late but in time');
  await turns();
  assert.strictEqual(w.value, 'late but in time');
  assert.strictEqual(live.size, 0, 'a call settled before its timeout left its timer');
});

await check('[A1] a hot loop of settled calls leaves no timer behind', async () => {
  live.clear();
  for (let i = 0; i < 1000; i++) assert.strictEqual(await withTimeout(Promise.resolve(i), 3000, 'pump'), i);
  assert.strictEqual(live.size, 0, `${live.size} timers left after 1000 settled calls`);
});

await check('[A1] a promise that never settles rejects with TimeoutError naming the label and the ms, at the ms', async () => {
  live.clear();
  const w = watch(withTimeout(new Promise(() => {}), 250, 'probe'));
  mock.timers.tick(249);
  await turns();
  assert.strictEqual(w.settled, false, 'rejected before its ms');
  mock.timers.tick(1);
  await turns();
  assert.ok(w.error instanceof TimeoutError, `not a TimeoutError: ${w.error}`);
  assert.match(w.error.message, /probe/);
  assert.match(w.error.message, /250/);
  assert.strictEqual(live.size, 0);
});

await check('[A1] the promise rejecting after its timeout is no unhandled rejection', async () => {
  unhandled.length = 0;
  const d = deferred();
  const w = watch(withTimeout(d.promise, 100, 'slow'));
  mock.timers.tick(100);
  await turns();
  assert.ok(w.error instanceof TimeoutError);
  d.reject(new Error('too late'));
  await turns(10);
  assert.deepStrictEqual(unhandled.map(e => e?.message), []);
});

await check('[A1] sleep resolves after its ms and leaves no timer', async () => {
  live.clear();
  const w = watch(sleep(300));
  mock.timers.tick(299);
  await turns();
  assert.strictEqual(w.settled, false);
  mock.timers.tick(1);
  await turns();
  assert.strictEqual(w.settled, true);
  assert.strictEqual(live.size, 0);
});

await check('[A2] calls for one key run one after another, in call order; other keys run meanwhile', async () => {
  const serial = serialByKey();
  const events = [];
  const gates = [deferred(), deferred(), deferred(), deferred()];
  const step = (name, gate) => async () => { events.push(`${name}+`); await gate.promise; events.push(`${name}-`); return name; };
  const a1 = serial('a', step('a1', gates[0]));
  const a2 = serial('a', step('a2', gates[1]));
  const b1 = serial('b', step('b1', gates[2]));
  const a3 = serial('a', step('a3', gates[3]));
  await turns();
  assert.deepStrictEqual(events, ['a1+', 'b1+'], 'only the first call of each key starts');
  gates[1].resolve(); gates[3].resolve();
  await turns();
  assert.deepStrictEqual(events, ['a1+', 'b1+'], 'later calls of a key wait for the first even when ready');
  gates[2].resolve();
  gates[0].resolve();
  assert.deepStrictEqual(await Promise.all([a1, a2, b1, a3]), ['a1', 'a2', 'b1', 'a3']);
  const aOnly = events.filter(e => e.startsWith('a'));
  assert.deepStrictEqual(aOnly, ['a1+', 'a1-', 'a2+', 'a2-', 'a3+', 'a3-']);
});

await check('[A2] a call that rejects or throws does not stop the next one for its key', async () => {
  const serial = serialByKey();
  const ran = [];
  const r1 = serial('k', async () => { ran.push(1); throw new Error('first failed'); });
  const r2 = serial('k', () => { ran.push(2); throw new Error('second threw at once'); });
  const r3 = serial('k', async () => { ran.push(3); return 'third'; });
  await assert.rejects(r1, /first failed/);
  await assert.rejects(r2, /second threw at once/);
  assert.strictEqual(await r3, 'third');
  assert.deepStrictEqual(ran, [1, 2, 3]);
  // The key still works afterwards
  assert.strictEqual(await serial('k', async () => 'again'), 'again');
});

await check('[A2] serialQueue: one FIFO for everything, a failure not stopping the next', async () => {
  const queue = serialQueue();
  const events = [];
  const g = deferred();
  const q1 = queue(async () => { events.push('1+'); await g.promise; events.push('1-'); throw new Error('one'); });
  const q2 = queue(async () => { events.push('2'); return 2; });
  await turns();
  assert.deepStrictEqual(events, ['1+']);
  g.resolve();
  await assert.rejects(q1, /one/);
  assert.strictEqual(await q2, 2);
  assert.deepStrictEqual(events, ['1+', '1-', '2']);
});

await check('[A3] mapLimit never has more than n calls in flight and keeps the items\' order', async () => {
  for (const n of [1, 2, 4]) {
    const items = Array.from({ length: 9 }, (_, i) => i);
    const gates = items.map(() => deferred());
    let inFlight = 0, most = 0;
    const out = watch(mapLimit(items, n, async item => {
      inFlight += 1; most = Math.max(most, inFlight);
      try { return `r${await gates[item].promise}`; } finally { inFlight -= 1; }
    }));
    await turns();
    assert.strictEqual(inFlight, n, `n=${n}: should start n calls at once`);
    // Finish them out of order: last started first
    for (let i = items.length - 1; i >= 0; i--) { gates[i].resolve(i); await turns(2); }
    await turns();
    assert.strictEqual(most, n, `n=${n}: ${most} in flight at once`);
    assert.deepStrictEqual(out.value, items.map(i => `r${i}`), `n=${n}: results out of order`);
  }
});

await check('[A3] mapLimit with fewer items than n, and with none', async () => {
  let most = 0, inFlight = 0;
  const r = await mapLimit(['a', 'b'], 4, async x => { inFlight++; most = Math.max(most, inFlight); await turns(); inFlight--; return x.toUpperCase(); });
  assert.deepStrictEqual(r, ['A', 'B']);
  assert.strictEqual(most, 2);
  assert.deepStrictEqual(await mapLimit([], 4, async () => { throw new Error('never called'); }), []);
});

mock.timers.reset();
finish('core-async');
