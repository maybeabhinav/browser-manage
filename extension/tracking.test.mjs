// Run: node extension/tracking.test.mjs
// Decision log + domain stats under bulk tab closes: no lost writes, reads flush the queue first, log capped. Then the
// focus still running when a worker stopped is restored or ended once, never counted on forever.
import assert from 'node:assert';
import { useVirtualClock } from './virtual-clock.mjs';

const sleep = ms => new Promise(r => setTimeout(r, ms));
// Seeded jitter: a failure prints its seed, and BM_SEED=<seed> replays the same interleaving
const seed = Number(process.env.BM_SEED) || Date.now() % 2 ** 31;
let rnd = seed;
// mulberry32
const random = () => {
  rnd = (rnd + 0x6D2B79F5) | 0;
  let t = Math.imul(rnd ^ (rnd >>> 15), 1 | rnd);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
};
process.on('exit', code => { if (code) console.log(`tracking.test failed with BM_SEED=${seed}`); });
const jitter = () => sleep(random() * 4);
// Timers and Date on a virtual clock: the jitter (at most 4ms per storage call), the waits below and the 250ms flush
// debounce all run on it, so each wait outlasts what it waits for on every run, however busy the machine
useVirtualClock();
// Stored from an earlier run: 5000's tab is gone (ids are reused after a browser restart), 5001's is still open
const store = { tabTracking: { 5000: { createdAt: 1, domain: 'gone.com' }, 5001: { createdAt: 2, domain: 'kept.com', lastVisitedAt: 2 } } };
const liveTabs = [{ id: 5001, url: 'https://kept.com/' }, { id: 5002, url: 'https://new.com/' }];
const on = {};
const event = name => ({ addListener: fn => { on[name] = fn; } });
globalThis.chrome = {
  debugger: { onDetach: event('detach'), onEvent: event('event') },
  // In-memory async storage with random delays, so unserialized read-modify-writes would interleave and lose entries
  storage: { local: {
    get: async (keys, cb) => {
      await jitter();
      const r = {};
      for (const k of [].concat(keys)) if (k in store) r[k] = structuredClone(store[k]);
      cb?.(r);
      return r;
    },
    set: async items => { await jitter(); Object.assign(store, structuredClone(items)); },
  }, session: {
    // The browser session's id: the same across the worker restarts below
    get: async () => ({ bootId: 'boot-1' }), set: async () => {},
  } },
  tabs: {
    onCreated: event('created'), onActivated: event('activated'), onRemoved: event('removed'), onUpdated: event('updated'),
    query: async (q, cb) => { await jitter(); cb?.(liveTabs); return liveTabs; },
  },
};

const { markExtensionClosing, getDecisionLog, getDomainStats, recordCleanupResult, getTabTracking } = await import('./src/tracking.js');
on.created({ id: 5003, url: 'https://during-init.com/' }); // a tab opened while the stored entries still load
await sleep(20); // initial tabTracking load + backfill

// Startup: stored entries for open tabs come back, gone tabs' entries are dropped, new tabs are backfilled, and
// an entry made while storage loaded survives the load
const tracked = getTabTracking();
assert.deepStrictEqual(Object.keys(tracked).sort(), ['5001', '5002', '5003']);
assert.deepStrictEqual([tracked[5001].createdAt, tracked[5001].totalFocusMs], [2, 0], 'stored entry kept and migrated');
assert.strictEqual(tracked[5003].domain, 'during-init.com');
for (const id of [5001, 5002, 5003]) on.removed(id);
await getDecisionLog();
store.decisionLog = []; store.domainStats = {};

const domains = ['a.com', 'b.com', 'c.com'];
const open = (id, d = domains[id % 3]) => on.created({ id, url: `https://${d}/${id}` });

// 30 tabs closed at once, with a read (and its flush) in flight between two halves of the burst
for (let i = 0; i < 30; i++) open(i);
markExtensionClosing([0, 1, 2]);
for (let i = 0; i < 15; i++) on.removed(i);
const midRead = getDecisionLog();
await sleep(1);
for (let i = 15; i < 30; i++) on.removed(i);
const [mid, log, stats] = await Promise.all([midRead, getDecisionLog(), getDomainStats()]);
assert.ok(mid.length >= 15, 'a read sees everything queued before it');
assert.strictEqual(log.length, 30);
assert.strictEqual(log.filter(d => d.source === 'extension').length, 3);
for (const d of domains) {
  assert.strictEqual(log.filter(e => e.domain === d).length, 10);
  assert.deepStrictEqual([stats[d].totalClosed, stats[d].decisionCount], [10, 10]);
}
assert.deepStrictEqual(log.filter(e => e.domain === 'a.com').map(e => e.features.domainTabCount), [10, 9, 8, 7, 6, 5, 4, 3, 2, 1]);

// Our close of a tab that isn't logged (a new-tab page) still drops its mark: the mark doesn't outlive the tab, so a
// later close of that id (ids come back after a browser restart) is the user's own
on.created({ id: 300, url: 'chrome://newtab/' });
markExtensionClosing([300]);
on.removed(300);
on.created({ id: 300, url: 'https://reused.com/' });
on.removed(300);
assert.deepStrictEqual((await getDecisionLog()).filter(d => d.domain === 'reused.com').map(d => d.source), ['manual']);

// Cleanup 'kept' results are written before recordCleanupResult returns
open(100, 'keep.com');
await recordCleanupResult([{ tabId: 100, domain: 'keep.com' }]);
assert.strictEqual(store.domainStats['keep.com'].totalKept, 1);

// 600 closes: flushed eagerly (well before the 250ms debounce), stats count all, log keeps the newest 500
for (let i = 1000; i < 1600; i++) open(i, 'big.com');
for (let i = 1000; i < 1600; i++) on.removed(i);
await sleep(100);
assert.strictEqual(store.decisionLog.length, 500, 'eager flush wrote without waiting for the debounce');
const capped = await getDecisionLog();
assert.deepStrictEqual([capped[0].features.domainTabCount, capped[499].features.domainTabCount], [500, 1]);
assert.strictEqual((await getDomainStats())['big.com'].totalClosed, 600);

// Worker restart (a fresh module instance per scenario, over the same storage). The stored active tab's running
// focus comes back with activeTabId, so the next activation ends it once; a running focus on any other stored entry
// has no known end and is dropped instead of counting until the tab closes
const t0 = Date.now() - 60000;
const restart = async (n, tracking, activeTabId, tabs, during = () => {}, trackingBoot = 'boot-1') => {
  Object.assign(store, { tabTracking: tracking, activeTabId, trackingBoot });
  liveTabs.splice(0, liveTabs.length, ...tabs.map(id => ({ id, url: `https://t${id}.com/` })));
  const mod = await import(`./src/tracking.js?restart=${n}`);
  during(); // events that reach the new worker before its stored entries have loaded
  await sleep(20);
  return mod.getTabTracking();
};
let tr = await restart(1, { 7001: { createdAt: 1, lastVisitedAt: t0, domain: 'a.com', totalFocusMs: 1000, focusStartedAt: t0 },
  7002: { createdAt: 1, lastVisitedAt: 1, domain: 'b.com', totalFocusMs: 0, focusStartedAt: t0 } }, 7001, [7001, 7002, 7003]);
assert.deepStrictEqual([tr[7001].focusStartedAt, tr[7002].focusStartedAt, tr[7002].totalFocusMs], [t0, null, 0], 'active focus restored, stray one dropped');
await on.activated({ tabId: 7003 });
assert.strictEqual(tr[7001].focusStartedAt, null);
assert.ok(Math.abs(tr[7001].totalFocusMs - (1000 + Date.now() - t0)) < 1000, `focus ended by the next activation: ${tr[7001].totalFocusMs}`);
// The activation that woke the worker came in before storage loaded: the stored focus ended at that activation
let switchedAt;
tr = await restart(2, { 8001: { createdAt: 1, lastVisitedAt: t0, domain: 'a.com', totalFocusMs: 0, focusStartedAt: t0 } }, 8001, [8001, 8002],
  () => { on.activated({ tabId: 8002 }); switchedAt = Date.now(); });
assert.strictEqual(tr[8001].focusStartedAt, null);
assert.ok(Math.abs(tr[8001].totalFocusMs - (switchedAt - t0)) < 1000, `focus ended at the switch: ${tr[8001].totalFocusMs}`);
assert.strictEqual(tr[8002].activationCount, 1);
// An activation and a close that wake the worker: the stored history survives, and the close is logged
store.decisionLog = [];
tr = await restart(3, { 9001: { createdAt: 1, lastVisitedAt: 1, domain: 'mail.example.com', activationCount: 42, activationTimestamps: [], totalFocusMs: 5 },
  9002: { createdAt: 1, lastVisitedAt: 1, domain: 'gone.example.com', activationCount: 3, activationTimestamps: [], totalFocusMs: 0 } }, null, [9001],
  () => { on.activated({ tabId: 9001 }); on.removed(9002); });
assert.deepStrictEqual([tr[9001].createdAt, tr[9001].domain, tr[9001].activationCount], [1, 'mail.example.com', 43], JSON.stringify(tr[9001]));
await sleep(300); // the decision flush
assert.deepStrictEqual(store.decisionLog.map(d => [d.domain, d.outcome]), [['gone.example.com', 'closed']], JSON.stringify(store.decisionLog));
// Entries stored in another browser session (a restart renumbered the tabs; an extension reload changes the boot id too):
// a live tab inherits one only while it is still on that entry's domain, and the focus that was running is dropped
tr = await restart(4, { 9101: { createdAt: 1, lastVisitedAt: 1, domain: 'stranger.example.com', activationCount: 7, activationTimestamps: [], totalFocusMs: 9 },
  9102: { createdAt: 1, lastVisitedAt: 1, domain: 't9102.com', activationCount: 5, activationTimestamps: [], totalFocusMs: 3, focusStartedAt: t0 } },
9102, [9101, 9102], () => {}, 'boot-0');
assert.deepStrictEqual([tr[9101].domain, tr[9101].activationCount, tr[9101].totalFocusMs], ['t9101.com', 0, 0], JSON.stringify(tr[9101]));
assert.deepStrictEqual([tr[9102].activationCount, tr[9102].totalFocusMs, tr[9102].focusStartedAt], [5, 3, null], JSON.stringify(tr[9102]));
await sleep(5100); // the tracking persist
assert.strictEqual(store.trackingBoot, 'boot-1', 'stored with the boot id of this browser session');

console.log('tracking decision queue + focus restore after a worker restart OK');
process.exit(0); // the 5s tabTracking persist debounce would otherwise keep node alive
