// Run: node extension/test/component/features-tracking-marks.test.mjs
// features/tracking/ (spec §2.1 L3, §3.3) through the worker on FakeChrome: the marks closeTabs leaves so its closes are
// logged as the extension's, and the decision queue under a burst of closes. A close of ours that isn't logged (a
// new-tab page) still drops its mark, so a later tab with that id (ids come back after a browser restart) closed by the
// user is 'manual'; a burst of closes is written as it comes (an eager flush), not after the debounce, with every close
// counted in the domain stats and the log capped (TK4); a read while closes are still queued flushes them first, so it
// sees every close made before it and none is lost. Ported from BASE's tracking.test.mjs.
import assert from 'node:assert';
import { DECISION_LOG_CAP } from '../../src/gen/contract.js';
import { startWorker, check, finish, sleep, text } from './dispatch-kit.mjs';

// Decision writes wait this long after the last close (state.js FLUSH_DELAY_MS), unless many are queued
const FLUSH_DELAY_MS = 250;
const BURST = DECISION_LOG_CAP + 100;
const { fake, call } = await startWorker({
  tabs: [{ id: 5, url: 'https://site5.example.com/', title: 'Tab 5', windowId: 1 }],
  storage: { session: { bootId: 'boot-now' } },
});

// A tab the browser opens (a created event), and one the user closes (a removed event); both await the listeners
async function opened(id, url) {
  await Promise.allSettled(fake.events.tabsCreated.fire(fake.addTab({ id, url, title: `T${id}`, windowId: 1 })));
}
const userCloses = id => fake.removeTab(id);
const decisions = async () => (await call('getDecisionLog')).data;

await check('a close of ours that isn\'t logged (a new-tab page) drops its mark: that id reused and closed by the user is manual', async () => {
  await opened(300, 'chrome://newtab/');
  assert.strictEqual(text(await call('closeTabs', { tabIds: [300] })), text({ closed: 1, alreadyClosed: [] }));
  await sleep(10);
  await opened(300, 'https://reused.com/');
  userCloses(300);
  await sleep(10);
  const log = await decisions();
  assert.deepStrictEqual(log.filter(d => d.domain === 'reused.com').map(d => d.source), ['manual'], text(log));
  assert.deepStrictEqual(log.filter(d => d.domain === 'newtab'), [], 'the new-tab page\'s close was logged');
});

await check(`a burst of ${BURST} closes is written as it comes, well before the ${FLUSH_DELAY_MS} ms debounce`, async () => {
  for (let i = 0; i < BURST; i++) await opened(5000 + i, `https://big.com/${i}`);
  const before = fake.state.storage.local.decisionLog.length;
  assert.strictEqual(before, 1, 'the log as the first check left it');
  for (let i = 0; i < BURST; i++) userCloses(5000 + i);
  await sleep(FLUSH_DELAY_MS * 0.4);
  const stored = fake.state.storage.local.decisionLog;
  assert.strictEqual(stored.length, DECISION_LOG_CAP, 'the eager flush wrote without waiting for the debounce');
  assert.deepStrictEqual([stored.at(-1).domain, stored.at(-1).features.domainTabCount], ['big.com', 1]);
});

await check(`[TK4] ... the stats count all ${BURST} closes; the log keeps the newest DECISION_LOG_CAP (${DECISION_LOG_CAP})`, async () => {
  const log = await decisions();
  assert.strictEqual(log.length, DECISION_LOG_CAP);
  // Each close counted the big.com tabs still open: the oldest kept close saw DECISION_LOG_CAP, the last one 1
  assert.deepStrictEqual([log[0].features.domainTabCount, log.at(-1).features.domainTabCount], [DECISION_LOG_CAP, 1]);
  assert.strictEqual((await call('getDomainStats')).data['big.com'].totalClosed, BURST);
});

await check('30 tabs closed at once, a read in flight between two halves: the read sees everything queued before it, none lost', async () => {
  const domains = ['a.com', 'b.com', 'c.com'];
  const ids = Array.from({ length: 30 }, (_, i) => 7000 + i);
  for (const id of ids) await opened(id, `https://${domains[id % 3]}/${id}`);
  const ours = log => log.filter(d => domains.includes(d.domain));
  // Three of them ours (closeTabs), the rest the user's; then a read between the two halves of the burst
  assert.strictEqual(text(await call('closeTabs', { tabIds: ids.slice(0, 3) })), text({ closed: 3, alreadyClosed: [] }));
  ids.slice(3, 15).forEach(userCloses);
  const midRead = decisions();
  await sleep(1);
  ids.slice(15).forEach(userCloses);
  const [mid, log, stats] = await Promise.all([midRead.then(ours), decisions().then(ours), call('getDomainStats')]);
  assert.ok(mid.length >= 15, `the read in flight saw ${mid.length} of the 15 closes queued before it`);
  assert.strictEqual(log.length, 30);
  assert.strictEqual(log.filter(d => d.source === 'extension').length, 3);
  for (const d of domains) {
    assert.strictEqual(log.filter(e => e.domain === d).length, 10, d);
    assert.deepStrictEqual([stats.data[d].totalClosed, stats.data[d].decisionCount], [10, 10], d);
  }
  // Each close counted its domain's tabs still open
  assert.deepStrictEqual(log.filter(e => e.domain === 'a.com').map(e => e.features.domainTabCount), [10, 9, 8, 7, 6, 5, 4, 3, 2, 1]);
});

finish('features-tracking-marks.test');
