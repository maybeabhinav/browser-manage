// Run: node extension/test/component/services-observe.test.mjs
// services/observe.js (architecture.md §2.1 L2) on FakeChrome: watching a tab around an action. observeAround(tabId, { report,
// target }, run(watch)) takes the page snapshot before, listens for the tabs the action opens, its navigation and a JS
// dialog, and watch.changes() takes the second snapshot and diffs the two. Snapshots run in the isolated world (no
// debugger). Invariants O1 (listeners removed on every path) and O2 (a failed snapshot never fails the action).
import assert from 'node:assert';
import { start, someTabs, check, finish, outcome, flush } from './platform-kit.mjs';

const world = { tabs: someTabs(1, 12), page: {} };
const { fake } = start(world);
const { observeAround, watchTab } = await import('../../src/services/observe.js');
const { SNAPSHOT_MS } = await import('../../src/gen/contract.js');
await flush(40);

// Listeners on the events a watch uses, per event
const listening = () => Object.fromEntries(Object.entries(fake.events).map(([name, l]) => [name, l.fns.length]));
// A page answer for one tab only (the others keep the default)
const forTab = (name, tabId, answer) => { world.page[name] = { $byTab: { [tabId]: answer } }; };

await check('[O1] the watch\'s listeners are gone when the action returns', async () => {
  const before = listening();
  let during;
  const r = await observeAround(1, { report: true }, async watch => {
    during = listening();
    return { ok: true, changed: (await watch.changes()).changed };
  });
  assert.ok(r.ok);
  assert.notDeepStrictEqual(during, before, 'nothing was listened to during the action');
  assert.deepStrictEqual(listening(), before);
});

await check('[O1] ... when the action throws (its error comes through)', async () => {
  const before = listening();
  const r = await outcome(observeAround(2, { report: true }, async () => { throw new Error('the click failed'); }));
  assert.strictEqual(r.error?.message, 'the click failed');
  assert.deepStrictEqual(listening(), before);
});

await check('[O1] ... when the tab closes during the action', async () => {
  const before = listening();
  const r = await observeAround(3, { report: true }, async watch => {
    fake.removeTab(3);
    return watch.changes();
  });
  assert.strictEqual(r.tab, null);
  assert.strictEqual(r.changed.unknown, 'the tab closed during the action');
  assert.deepStrictEqual(listening(), before);
});

await check('[O1] ... when the before-snapshot fails, and with report=false', async () => {
  forTab('pageState', 4, { $throw: 'Frame with ID 0 was removed.' });
  const before = listening();
  const failed = await observeAround(4, { report: true }, async watch => watch.changes());
  const unreported = await observeAround(5, { report: false }, async watch => watch.changes());
  assert.deepStrictEqual(listening(), before);
  assert.strictEqual(typeof failed?.changed?.unknown, 'string');
  assert.strictEqual(unreported?.tab?.id, 5);
});

await check('[O1] watchTab\'s stop() removes what it added', async () => {
  const before = listening();
  const watch = await watchTab(6, { report: false });
  assert.notDeepStrictEqual(listening(), before);
  watch.stop();
  assert.deepStrictEqual(listening(), before);
});

await check('[O2] a snapshot that never answers does not fail the action: the report says unknown, within the bound', async () => {
  forTab('pageState', 7, { $hang: true });
  const t0 = Date.now();
  const r = await observeAround(7, { report: true }, async watch => ({ ran: true, ...(await watch.changes()) }));
  const took = Date.now() - t0;
  assert.strictEqual(r.ran, true);
  assert.strictEqual(typeof r.changed.unknown, 'string');
  assert.ok(r.changed.unknown.includes(`${SNAPSHOT_MS}ms`), r.changed.unknown);
  assert.ok(took < 2 * SNAPSHOT_MS + 500, `two snapshots took ${took}ms`);
});

await check('[O2] a snapshot the page throws in, or answers with an error, is unknown with that reason', async () => {
  forTab('pageState', 8, { $throw: 'Frame with ID 0 was removed.' });
  const thrown = await observeAround(8, { report: true }, async watch => watch.changes());
  assert.ok(String(thrown.changed.unknown).includes('Frame with ID 0 was removed.'), JSON.stringify(thrown.changed));
  forTab('pageState', 9, { error: 'no document' });
  const answered = await observeAround(9, { report: true }, async watch => watch.changes());
  assert.strictEqual(answered.changed.unknown, 'no document');
});

await check('[O2] a snapshot the page answers with nothing is unknown, not an error', async () => {
  // (null for every tab: a $byTab null would read as "no answer for this tab")
  world.page.pageState = null;
  let r;
  try {
    r = await outcome(observeAround(10, { report: true }, async watch => watch.changes()));
  } finally {
    delete world.page.pageState;
  }
  assert.ok(!r.error, `the action failed: ${r.error}`);
  assert.strictEqual(typeof r.value.changed.unknown, 'string');
});

await check('observe: what the page shows after the action is diffed against before; new tabs are reported', async () => {
  const base = { url: 'https://site11.example/page', title: 'Tab 11', dialogs: [], target: null, focus: null, elements: 10, text: 100 };
  forTab('pageState', 11, { $seq: [{ ...base, notes: [] }, { ...base, notes: ['Saved'] }] });
  const r = await observeAround(11, { report: true }, async watch => {
    await fake.chrome.tabs.create({ url: 'https://opened.example/', openerTabId: 11 });
    await fake.chrome.tabs.create({ url: 'https://unrelated.example/' });
    return watch.changes();
  });
  assert.deepStrictEqual(r.changed.appeared, ['Saved']);
  assert.deepStrictEqual(r.changed.new_tabs.map(t => t.url), ['https://opened.example/']);
  assert.strictEqual(r.tab?.id, 11);
});

await check('observe: report=false takes no snapshot at all', async () => {
  const i = fake.log.length;
  const r = await observeAround(12, { report: false }, async watch => watch.changes());
  assert.strictEqual(r.changed, undefined);
  assert.deepStrictEqual(fake.log.slice(i).filter(e => e.fn === 'pageState'), []);
});

finish('services-observe');
