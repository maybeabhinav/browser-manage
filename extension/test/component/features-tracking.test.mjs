// Run: node extension/test/component/features-tracking.test.mjs
// features/tracking/ (spec §2.1 L3, §3.3) through the worker on FakeChrome. MV3 delivers the event that woke the worker
// before any async start-up finishes, so: TK1 the tracking listeners are registered synchronously at import and each
// awaits the stored state (`ready`); TK2 nothing loaded from storage overwrites what those early events recorded; TK3
// entries stored in another browser session (another boot id: tab ids were renumbered) carry over only to a tab still
// on their domain, their running focus dropped (r5); TK4 the decision log keeps at most DECISION_LOG_CAP entries.
// The worker here starts with storage.local reads held (fake.hold), so events can arrive "before the load"; the
// other-session case starts a worker of its own in a child (features-tracking-child.mjs).
import assert from 'node:assert';
import process from 'node:process';
import { spawnSync } from 'node:child_process';
import { resolve } from 'node:path';
import { fileURLToPath, pathToFileURL, URL } from 'node:url';
import { DECISION_LOG_CAP } from '../../src/gen/contract.js';
import { start } from './platform-kit.mjs';
import { check, finish, flush, sleep, text, within, json, NATIVE, CLOCK_START } from './dispatch-kit.mjs';

const BOOT = 'boot-now';
const MIN = 60_000, HOUR = 60 * MIN;
// A stored entry in BASE's format (storage outlives the upgrade: the rewrite reads BASE's entries as they are)
const entry = (domain, over = {}) => ({
  createdAt: CLOCK_START - 3 * HOUR, lastVisitedAt: CLOCK_START - 2 * HOUR, totalFocusMs: 5, focusStartedAt: null,
  activationCount: 3, activationTimestamps: [CLOCK_START - 2 * HOUR], sessionCount: 1, openerTabId: null, openerDomain: '',
  domain, redirectCount: 0, redirectedFrom: '', ...over,
});
const tab = (id, url) => ({ id, url, title: `Tab ${id}`, windowId: 1 });
const OLD_LOG = Array.from({ length: DECISION_LOG_CAP }, (_, i) => ({
  features: { ageMinutes: 1 }, outcome: 'closed', source: 'manual', domain: `old${i}.example.com`,
  timestamp: CLOCK_START - (DECISION_LOG_CAP - i) * 1000,
}));
const STORED = {
  9001: entry('mail.example.com', { activationCount: 42 }),
  9003: entry('gone.example.com', { activationCount: 7 }),
  // Same session: its tab keeps it, even on another domain now
  9004: entry('old.example.com', { activationCount: 11 }),
};
const world = {
  tabs: [tab(9001, 'https://mail.example.com/inbox'), tab(9004, 'https://new.example.com/'), tab(9005, 'https://five.example.com/')],
  storage: {
    session: { bootId: BOOT },
    local: { tabTracking: STORED, activeTabId: null, trackingBoot: BOOT, decisionLog: OLD_LOG, domainStats: {} },
  },
};

// The worker, started with storage.local reads held: { fake, dispatch } once its modules are imported
const { fake } = start(world);
fake.hold('storage.local.get');
async function importWorker() {
  const entryPath = process.env.BM_DISPATCH_ENTRY;
  if (entryPath) return import(pathToFileURL(resolve(entryPath)).href);
  await import('../../src/worker.js');
  return import('../../src/dispatch.js');
}
const imported = await within(importWorker(), 10_000);
const call = async (action, payload = {}) => json(await imported.value.dispatch(action, payload, NATIVE));

await check('[TK1] the worker\'s import doesn\'t wait for storage: it finishes while the stored state is still loading', async () => {
  assert.ok(!imported.hung, 'importing the worker waited for storage.local (a top-level await on the stored state)');
  assert.ok(!imported.error, `import failed: ${imported.error?.message}`);
  assert.ok(fake.held('storage.local.get') >= 1, 'nothing read storage at start: the load this test holds never began');
});

await check('[TK1] the tab listeners are registered synchronously at import, before the stored state loaded', async () => {
  const { tabsCreated, tabsActivated, tabsRemoved, tabsUpdated } = fake.events;
  for (const [name, ev] of Object.entries({ tabsCreated, tabsActivated, tabsRemoved, tabsUpdated })) {
    assert.ok(ev.fns.length >= 1, `no ${name} listener while storage loads: an event that wakes the worker is lost`);
  }
});

// The events that woke the worker, before the stored state loaded (their listeners wait for it: not awaited here)
const activatedAt = Date.now();
fake.events.tabsActivated.fire({ tabId: 9001, windowId: 1 });
fake.events.tabsRemoved.fire(9003, { windowId: 1, isWindowClosing: false });
fake.events.tabsCreated.fire({ id: 42, windowId: 1, url: 'https://during-load.example.com/', active: false, groupId: -1 });
await sleep(50);
fake.release('storage.local.get');
await sleep(500);
await flush(20);
// (an import that waited for storage finishes now; its failure is check 1's)
if (imported.hung) imported.value = (await within(importWorker(), 10_000)).value;
const tracking = imported.value ? (await call('getTabTracking'))?.data ?? {} : {};

await check('[TK1] [TK2] an activation before the load counts, on top of the stored history (not a fresh entry)', async () => {
  const e = tracking[9001];
  assert.ok(e, text(tracking));
  assert.strictEqual(e.createdAt, STORED[9001].createdAt, 'the stored history was replaced by a fresh entry');
  assert.strictEqual(e.activationCount, STORED[9001].activationCount + 1, 'the early activation was lost (or counted twice)');
  assert.ok(e.lastVisitedAt >= activatedAt && e.lastVisitedAt < activatedAt + 1000, `lastVisitedAt ${e.lastVisitedAt}`);
});

await check('[TK1] a tab created before the load is tracked after it', async () => {
  assert.strictEqual(tracking[42]?.domain, 'during-load.example.com', text(tracking[42]));
});

await check('[TK1] [TK2] a close before the load is logged from the stored entry, and the entry is gone', async () => {
  assert.ok(!(9003 in tracking), text(tracking[9003]));
  const log = (await call('getDecisionLog')).data;
  const d = log.filter(x => x.domain === 'gone.example.com');
  assert.strictEqual(d.length, 1, text(log.slice(-3)));
  assert.deepStrictEqual([d[0].outcome, d[0].source, d[0].features.activationCount], ['closed', 'manual', 7]);
});

await check('[TK3] entries stored in this browser session keep their tab, on whatever domain it is now', async () => {
  assert.strictEqual(tracking[9004]?.createdAt, STORED[9004].createdAt, text(tracking[9004]));
  assert.strictEqual(tracking[9004].activationCount, STORED[9004].activationCount);
  assert.ok(tracking[9005], 'a tab with no stored entry gets a fresh one');
});

const CHILD = fileURLToPath(new URL('./features-tracking-child.mjs', import.meta.url));
function trackingAfterStart(w) {
  const out = spawnSync(process.execPath, [CHILD, JSON.stringify(w)], { encoding: 'utf8', timeout: 60_000 });
  const last = (out.stdout || '').trim().split('\n').pop();
  try { return JSON.parse(last).tracking.data; } catch { throw new Error(`child failed: ${(out.stderr || '').trim().split('\n').slice(-3).join(' | ')}`); }
}

await check('[TK3] entries from another browser session carry over only to a tab still on their domain; running focus dropped', async () => {
  const t0 = CLOCK_START - 10 * MIN;
  const stored = {
    9101: entry('stranger.example.com', { activationCount: 7, totalFocusMs: 9 }),
    9102: entry('t9102.example.com', { activationCount: 5, totalFocusMs: 3, focusStartedAt: t0 }),
    9103: entry('closed.example.com', { activationCount: 2 }),
  };
  const data = trackingAfterStart({
    tabs: [tab(9101, 'https://t9101.example.com/'), tab(9102, 'https://t9102.example.com/x')],
    storage: { session: { bootId: BOOT }, local: { tabTracking: stored, activeTabId: 9102, trackingBoot: 'boot-old' } },
  });
  assert.deepStrictEqual(Object.keys(data).sort(), ['9101', '9102'], text(data));
  // Tab 9101 is another page now (ids renumbered): a fresh entry, not the stranger's history
  assert.deepStrictEqual([data[9101].domain, data[9101].activationCount, data[9101].totalFocusMs],
    ['t9101.example.com', 0, 0], text(data[9101]));
  assert.ok(data[9101].createdAt >= CLOCK_START, 'the stored createdAt carried over');
  // Tab 9102 is still on its entry's domain: its history carries over, the focus running then has no known end
  assert.deepStrictEqual([data[9102].createdAt, data[9102].activationCount, data[9102].totalFocusMs, data[9102].focusStartedAt],
    [stored[9102].createdAt, 5, 3, null], text(data[9102]));
});

await check('[TK3] ... the same stored state in the same session keeps every live tab\'s entry and the running focus', async () => {
  const t0 = CLOCK_START - 10 * MIN;
  const stored = {
    9101: entry('stranger.example.com', { activationCount: 7, totalFocusMs: 9 }),
    9102: entry('t9102.example.com', { activationCount: 5, totalFocusMs: 3, focusStartedAt: t0 }),
  };
  const data = trackingAfterStart({
    tabs: [tab(9101, 'https://t9101.example.com/'), tab(9102, 'https://t9102.example.com/x')],
    storage: { session: { bootId: BOOT }, local: { tabTracking: stored, activeTabId: 9102, trackingBoot: BOOT } },
  });
  assert.deepStrictEqual([data[9101].domain, data[9101].activationCount], ['stranger.example.com', 7], text(data[9101]));
  assert.strictEqual(data[9102].focusStartedAt, t0, 'the stored active tab\'s focus is restored');
});

await check(`[TK4] the decision log keeps the newest DECISION_LOG_CAP (${DECISION_LOG_CAP}) decisions`, async () => {
  let log = (await call('getDecisionLog')).data;
  assert.strictEqual(log.length, DECISION_LOG_CAP, `${log.length} decisions kept`);
  assert.deepStrictEqual([log[0].domain, log.at(-1).domain], ['old1.example.com', 'gone.example.com']);
  // Two more closes (one ours, one the user's): still the cap, the oldest two gone
  assert.strictEqual(text(await call('closeTabs', { tabIds: [9005] })), text({ closed: 1, alreadyClosed: [] }));
  await Promise.allSettled(fake.events.tabsCreated.fire({ id: 77, windowId: 1, url: 'https://user.example.com/' }));
  await sleep(10);
  await Promise.allSettled(fake.events.tabsRemoved.fire(77, { windowId: 1, isWindowClosing: false }));
  await sleep(10);
  log = (await call('getDecisionLog')).data;
  assert.strictEqual(log.length, DECISION_LOG_CAP);
  assert.deepStrictEqual(log.slice(-2).map(d => [d.domain, d.source]),
    [['five.example.com', 'extension'], ['user.example.com', 'manual']]);
  assert.strictEqual(log[0].domain, 'old3.example.com');
  assert.strictEqual(fake.state.storage.local.decisionLog.length, DECISION_LOG_CAP, 'storage holds more than the cap');
});

finish('features-tracking.test');
