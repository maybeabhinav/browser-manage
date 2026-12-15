// Run: node extension/test/component/features-tracking-focus.test.mjs
// features/tracking/ (architecture.md §2.1 L3, §3.3) across a worker restart: a focus that was running when the worker stopped
// ends exactly once. The stored active tab's focus comes back with activeTabId, so the next activation ends it, also
// one that arrived before the stored state loaded (often the event that woke the worker): ended at that activation; a
// running focus on any other stored entry has no known end and is dropped. The entries are written with this browser
// session's boot id. Each stored state starts a worker of its own, in a child (features-tracking-focus-child.mjs).
// Ported from BASE's tracking.test.mjs.
import assert from 'node:assert';
import process from 'node:process';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, URL } from 'node:url';
import { check, finish, text, CLOCK_START } from './dispatch-kit.mjs';

const BOOT = 'boot-now';
const MIN = 60_000;
// The tracking entries' write is batched: at most this long after a change (state.js PERSIST_MS)
const PERSIST_MS = 5000;
const t0 = CLOCK_START - MIN;
const entry = (domain, over = {}) => ({
  createdAt: 1, lastVisitedAt: 1, totalFocusMs: 0, focusStartedAt: null, activationCount: 0, activationTimestamps: [],
  sessionCount: 1, openerTabId: null, openerDomain: '', domain, redirectCount: 0, redirectedFrom: '', ...over,
});
const tab = id => ({ id, url: `https://t${id}.com/`, title: `T${id}`, windowId: 1 });
// A worker started on this stored tracking state (same browser session unless trackingBoot says otherwise)
const world = (ids, tabTracking, activeTabId, trackingBoot = BOOT) => ({
  tabs: ids.map(tab), storage: { session: { bootId: BOOT }, local: { tabTracking, activeTabId, trackingBoot } },
});

const CHILD = fileURLToPath(new URL('./features-tracking-focus-child.mjs', import.meta.url));
function afterStart(scenario) {
  const out = spawnSync(process.execPath, [CHILD, JSON.stringify(scenario)], { encoding: 'utf8', timeout: 60_000 });
  const last = (out.stdout || '').trim().split('\n').pop();
  try { return JSON.parse(last); } catch { throw new Error(`child failed: ${(out.stderr || '').trim().split('\n').slice(-3).join(' | ')}`); }
}

const restored = afterStart({
  world: world([7001, 7002, 7003], {
    7001: entry('a.com', { lastVisitedAt: t0, totalFocusMs: 1000, focusStartedAt: t0 }),
    7002: entry('b.com', { focusStartedAt: t0 }),
  }, 7001),
  late: [7003],
});

await check('after a worker restart the stored active tab\'s running focus is restored; a running focus on any other entry is dropped', async () => {
  const tr = restored.loaded;
  assert.deepStrictEqual([tr[7001].focusStartedAt, tr[7002].focusStartedAt, tr[7002].totalFocusMs], [t0, null, 0], text(tr));
});

await check('... the next activation ends the restored focus: its time added to the stored total', async () => {
  const e = restored.tracking[7001];
  assert.deepStrictEqual([e.focusStartedAt, e.totalFocusMs], [null, 1000 + restored.lateAt - t0], text(e));
  assert.strictEqual(restored.tracking[7003].focusStartedAt, restored.lateAt);
});

await check('[TK1] [TK2] an activation before the stored state loaded ends the restored focus at that activation', async () => {
  const r = afterStart({
    world: world([8001, 8002], { 8001: entry('a.com', { lastVisitedAt: t0, focusStartedAt: t0 }) }, 8001),
    early: [8002],
  });
  const tr = r.loaded;
  assert.deepStrictEqual([tr[8001].focusStartedAt, tr[8001].totalFocusMs], [null, r.switchedAt - t0], text(tr[8001]));
  assert.deepStrictEqual([tr[8002].activationCount, tr[8002].focusStartedAt], [1, r.switchedAt], text(tr[8002]));
});

await check('[TK3] the entries are written with this browser session\'s boot id (stored from another session before)', async () => {
  const r = afterStart({
    world: world([9101], { 9101: entry('t9101.com', { activationCount: 5 }) }, null, 'boot-old'),
    persistMs: PERSIST_MS + 100,
  });
  assert.strictEqual(r.trackingBoot, BOOT);
  assert.strictEqual(r.tracking[9101].activationCount, 5, 'the entry still on its domain carried over');
});

finish('features-tracking-focus.test');
