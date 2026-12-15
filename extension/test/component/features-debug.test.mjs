// Run: node extension/test/component/features-debug.test.mjs
// features/debug/ (architecture.md §2.1 L3: debugCapture, readConsole, readNetwork) through dispatch on FakeChrome. A capture
// pins the tab's debugger session and folds CDP events into per-tab buffers (DEBUG_BUFFER_CAP each, the overflow
// counted as dropped). DB1 a one-shot capture's timer stops only its own capture, never a newer one (M14), and a tab
// that closed meanwhile is said so, not taken for a newer capture [R7-J-md10]; DB2 `clear`
// empties a buffer and resets its dropped count (M14); DB3 `limit` clamps into the contract's READ_LIMIT range: ≤ 0
// returns nothing, missing the default, huge the most a buffer holds.
import assert from 'node:assert';
import { DEBUG_BUFFER_CAP, IDLE_DETACH_MS, READ_LIMIT, READ_LIMIT_MAX } from '../../src/gen/contract.js';
import { startWorker, check, finish, sleep, text, someTabs, CLOCK_START } from './dispatch-kit.mjs';

const { fake, call } = await startWorker({ tabs: someTabs(5, 9) });

// CDP events as the debugger delivers them while a capture is on
const consoleEvent = (tabId, msg) => fake.cdpEvent(tabId, 'Runtime.consoleAPICalled', {
  type: 'log', timestamp: CLOCK_START, args: [{ type: 'string', value: msg }],
  stackTrace: { callFrames: [0, 1].map(n => ({ url: `https://site${tabId}.example/f${n}.js`, lineNumber: n })) },
});
const requestEvent = (tabId, id) => fake.cdpEvent(tabId, 'Network.requestWillBeSent', {
  requestId: id, request: { method: 'GET', url: `https://site${tabId}.example/${id}` }, type: 'Fetch', timestamp: 1,
  wallTime: CLOCK_START / 1000,
});
const status = tabId => call('debugCapture', { tabId, mode: 'status' });

await check('[DB1] a one-shot capture ends itself after durationMs and lets its debugger session go', async () => {
  const r = await call('debugCapture', { tabId: 5, mode: 'start', durationMs: 1500 });
  assert.strictEqual(r.stopped, true, text(r));
  assert.strictEqual(r.capturing, false, text(r));
  assert.strictEqual(r.durationMs, 1500);
  assert.strictEqual((await status(5)).capturing, false);
  await sleep(IDLE_DETACH_MS + 1000);
  assert.strictEqual(fake.state.attached.has(5), false, 'the session stayed pinned after the one-shot ended');
});

await check('[DB1] a one-shot\'s timer stops only its own capture: one started after it keeps running', async () => {
  const oneShot = call('debugCapture', { tabId: 6, mode: 'start', durationMs: 2000 });
  await sleep(200);
  assert.strictEqual((await call('debugCapture', { tabId: 6, mode: 'stop' })).stopped, true);
  const newer = await call('debugCapture', { tabId: 6, mode: 'start' });
  assert.strictEqual(newer.started, true, text(newer));
  assert.strictEqual(newer.capturing, true, text(newer));
  const old = await oneShot; // its timer fires now, with the newer capture on
  assert.strictEqual(old.stopped, false, `the old timer stopped a capture: ${text(old)}`);
  assert.strictEqual(old.superseded, true, text(old));
  assert.strictEqual((await status(6)).capturing, true, 'the newer capture was ended by the old timer');
  // Its pin survives the old timer too: past the idle detach the session is still there and still recording
  await sleep(IDLE_DETACH_MS + 1000);
  assert.strictEqual(fake.state.attached.has(6), true, 'the newer capture lost its debugger session');
  consoleEvent(6, 'after the old timer');
  const read = await call('readConsole', { tabId: 6 });
  assert.deepStrictEqual(read.messages.map(m => m.text), ['after the old timer'], text(read));
  await call('debugCapture', { tabId: 6, mode: 'stop' });
});

await check('[DB1] [R7-J-md10] a one-shot whose tab closed during the capture says the tab closed (not superseded)',
  async () => {
  fake.addTab({ id: 20, url: 'https://site20.example/', title: 'Tab 20', windowId: 1 });
  const oneShot = call('debugCapture', { tabId: 20, mode: 'start', durationMs: 2000 });
  await sleep(200);
  fake.removeTab(20);
  assert.deepStrictEqual(await oneShot,
    { error: 'tab 20 closed during the 2000ms capture: what it recorded went with it' });
});

await check('[DB2] the buffers keep DEBUG_BUFFER_CAP entries and count the overflow as dropped', async () => {
  assert.strictEqual((await call('debugCapture', { tabId: 7, mode: 'start' })).capturing, true);
  for (let i = 0; i < DEBUG_BUFFER_CAP + 7; i++) consoleEvent(7, `m${i}`);
  for (let i = 0; i < DEBUG_BUFFER_CAP + 5; i++) requestEvent(7, `r${i}`);
  for (let read = 1; read <= 2; read++) {
    const c = await call('readConsole', { tabId: 7, limit: 0 });
    assert.deepStrictEqual([c.total, c.dropped, c.messages], [DEBUG_BUFFER_CAP, 7, []], text(c));
    const n = await call('readNetwork', { tabId: 7, limit: 0 });
    assert.deepStrictEqual([n.total, n.dropped, n.requests], [DEBUG_BUFFER_CAP, 5, []], text(n));
  }
  assert.deepStrictEqual((await status(7)).dropped, { console: 7, network: 5 });
});

await check('[DB2] readConsole clear empties the console buffer and zeroes its dropped count only', async () => {
  const c = await call('readConsole', { tabId: 7, limit: 1, clear: true });
  const newest = `m${DEBUG_BUFFER_CAP + 6}`;
  assert.deepStrictEqual([c.total, c.dropped, c.messages.map(m => m.text)], [DEBUG_BUFFER_CAP, 7, [newest]], text(c));
  const after = await call('readConsole', { tabId: 7 });
  assert.deepStrictEqual([after.total, after.matched, after.dropped, after.messages], [0, 0, 0, []], text(after));
  assert.deepStrictEqual((await status(7)).dropped, { console: 0, network: 5 });
  consoleEvent(7, 'fresh');
  const fresh = await call('readConsole', { tabId: 7 });
  assert.deepStrictEqual([fresh.total, fresh.dropped, fresh.messages.map(m => m.text)], [1, 0, ['fresh']], text(fresh));
});

await check('[DB2] readNetwork clear empties the request buffer and resets its dropped count', async () => {
  const n = await call('readNetwork', { tabId: 7, limit: 0, clear: true });
  assert.deepStrictEqual([n.total, n.dropped], [DEBUG_BUFFER_CAP, 5], text(n));
  const after = await call('readNetwork', { tabId: 7 });
  assert.deepStrictEqual([after.total, after.dropped, after.requests], [0, 0, []], text(after));
  assert.deepStrictEqual((await status(7)).dropped, { console: 0, network: 0 });
  await call('debugCapture', { tabId: 7, mode: 'stop' });
});

await check('[DB3] limit ≤ 0 returns no entries, whatever the buffer holds', async () => {
  assert.strictEqual((await call('debugCapture', { tabId: 8, mode: 'start' })).capturing, true);
  for (let i = 0; i < 5; i++) { consoleEvent(8, `m${i}`); requestEvent(8, `r${i}`); }
  for (const limit of [0, -1, -1000]) {
    const c = await call('readConsole', { tabId: 8, limit });
    assert.deepStrictEqual([c.matched, c.messages], [5, []], `limit ${limit}: ${text(c)}`);
    const n = await call('readNetwork', { tabId: 8, limit });
    assert.deepStrictEqual([n.matched, n.requests], [5, []], `limit ${limit}: ${text(n)}`);
  }
});

await check('[DB3] a positive limit returns that many of the newest entries, oldest first', async () => {
  const c = await call('readConsole', { tabId: 8, limit: 2 });
  assert.deepStrictEqual(c.messages.map(m => m.text), ['m3', 'm4'], text(c));
  const n = await call('readNetwork', { tabId: 8, limit: 1 });
  assert.deepStrictEqual(n.requests.map(r => r.requestId), ['r4'], text(n));
});

await check('[DB3] a missing limit reads READ_LIMIT entries; a huge one is clamped to a full buffer', async () => {
  assert.strictEqual(READ_LIMIT_MAX, DEBUG_BUFFER_CAP, 'the contract caps a read at the buffer size');
  assert.strictEqual((await call('debugCapture', { tabId: 9, mode: 'start' })).capturing, true);
  for (let i = 0; i < DEBUG_BUFFER_CAP + 3; i++) { consoleEvent(9, `m${i}`); requestEvent(9, `r${i}`); }
  const dflt = await call('readConsole', { tabId: 9 });
  assert.strictEqual(dflt.messages.length, READ_LIMIT, text(dflt.messages.length));
  assert.strictEqual(dflt.messages.at(-1).text, `m${DEBUG_BUFFER_CAP + 2}`);
  assert.strictEqual(dflt.messages[0].text, `m${DEBUG_BUFFER_CAP + 3 - READ_LIMIT}`);
  assert.strictEqual((await call('readNetwork', { tabId: 9 })).requests.length, READ_LIMIT);
  for (const limit of [READ_LIMIT_MAX + 1, 1e9]) {
    const c = await call('readConsole', { tabId: 9, limit });
    assert.strictEqual(c.messages.length, READ_LIMIT_MAX, `limit ${limit}`);
    assert.strictEqual(c.messages[0].text, 'm3', `limit ${limit}: the oldest kept entry first`);
    const n = await call('readNetwork', { tabId: 9, limit });
    assert.strictEqual(n.requests.length, READ_LIMIT_MAX, `limit ${limit}`);
  }
  await call('debugCapture', { tabId: 9, mode: 'stop' });
});

finish('features-debug.test');
