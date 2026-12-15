// Run: node extension/test/component/services-navigation.test.mjs
// services/navigation.js (architecture.md §2.1 L2) on FakeChrome: the wait after a navigation. afterNavigation(tabId, p) waits for
// the load, then for the DOM to settle, all within p.timeoutMs (clamped as browser_action's timeout_ms); a page still
// loading at the end is a warning, not an error. followNavigation(tabId, p, out, deadline) adds that wait to an input's
// result, its warning joined to the input's with "; ", within what is left before the deadline, never more [R6-JS-6].
// Invariant NV1.
import assert from 'node:assert';
import { start, someTabs, check, finish, flush, wire } from './platform-kit.mjs';

const world = { tabs: someTabs(1, 12, { active: true }), windows: [{ id: 1, focused: true }], loadMs: 500 };
const { fake } = start(world);
const { afterNavigation, followNavigation } = await import('../../src/services/navigation.js');
await flush(40);

const stillLoading = s => `the page was still loading after ${s}s; read it again before relying on it`;
// Navigate a tab whose next page takes ms to load
function slowNavigate(tabId, url, ms) {
  world.loadMs = ms;
  try { fake.navigate(tabId, url); } finally { world.loadMs = 500; }
}

await check('[NV1] waits for the load, then the settle, and says where the tab ended up', async () => {
  fake.navigate(1, 'https://site1.example/next');
  const t0 = Date.now();
  const r = wire(await afterNavigation(1, { timeoutMs: 15000, paint: false }));
  const took = Date.now() - t0;
  assert.strictEqual(r.ok, true, JSON.stringify(r));
  assert.strictEqual(r.url, 'https://site1.example/next');
  assert.strictEqual(r.ready, 'complete');
  assert.strictEqual(typeof r.settled_ms, 'number');
  assert.ok(!('error' in r) && !('warning' in r), JSON.stringify(r));
  assert.ok(took >= 500, `answered after ${took}ms, before the load ended`);
  assert.ok(took < 500 + 3000, `answered after ${took}ms`);
});

await check('[NV1] a page still loading when the budget ends is a warning, not an error, within the budget', async () => {
  slowNavigate(2, 'https://site2.example/slow', 60000);
  const t0 = Date.now();
  const r = wire(await afterNavigation(2, { timeoutMs: 2000, paint: false }));
  const took = Date.now() - t0;
  assert.ok(!('error' in r), JSON.stringify(r));
  assert.strictEqual(r.ok, true);
  assert.strictEqual(r.ready, 'loading');
  assert.strictEqual(r.loading, true);
  assert.strictEqual(r.warning, stillLoading(2));
  assert.ok(took >= 2000 - 100 && took <= 2000 + 500, `took ${took}ms of a 2000ms budget`);
});

await check('[NV1] the load and the settle share one budget: a late load gets only what is left to settle', async () => {
  slowNavigate(3, 'https://site3.example/late', 1800);
  world.page = { domSize: { $byTab: { 3: { $seq: Array.from({ length: 5000 }, (_, n) => [n, n]) } } } };
  const t0 = Date.now();
  let r;
  try {
    r = wire(await afterNavigation(3, { timeoutMs: 2000, paint: false }));
  } finally {
    delete world.page;
  }
  const took = Date.now() - t0;
  assert.strictEqual(r.ready, 'complete', JSON.stringify(r));
  assert.ok(took <= 2000 + 500, `load + settle took ${took}ms of a 2000ms budget`);
});

await check('[NV1] followNavigation joins its warning to the input\'s with "; " and keeps the input\'s keys', async () => {
  slowNavigate(4, 'https://site4.example/slow', 60000);
  const deadline = Date.now() + 1500;
  const r = wire(await followNavigation(4, { paint: false }, { ok: true, mode: 'cdp', warning: 'first warning' }, deadline));
  assert.strictEqual(r.ok, true);
  assert.strictEqual(r.mode, 'cdp');
  assert.strictEqual(r.ready, 'loading');
  assert.match(r.warning, /^first warning; the page was still loading after [\d.]+s; read it again before relying on it$/);
  assert.ok(Date.now() <= deadline + 500, 'waited past the deadline');
});

await check('[NV1] followNavigation without a warning of its own adds the load\'s alone', async () => {
  slowNavigate(5, 'https://site5.example/slow', 60000);
  const r = wire(await followNavigation(5, { paint: false }, { ok: true, mode: 'cdp' }, Date.now() + 1000));
  assert.match(r.warning, /^the page was still loading after [\d.]+s; read it again before relying on it$/);
  fake.navigate(6, 'https://site6.example/next');
  const done = wire(await followNavigation(6, { paint: false }, { ok: true, mode: 'cdp', warning: 'only mine' }, Date.now() + 5000));
  assert.strictEqual(done.warning, 'only mine');
  assert.strictEqual(done.ready, 'complete');
});

await check('[R6-JS-6] [NV1] followNavigation waits only what is left before the deadline, and nothing once it passed', async () => {
  slowNavigate(9, 'https://site9.example/slow', 60000);
  let t0 = Date.now();
  const r = wire(await followNavigation(9, { paint: false }, { ok: true, mode: 'cdp' }, t0 + 200));
  assert.ok(Date.now() - t0 <= 200 + 100, `waited ${Date.now() - t0}ms of the 200ms left`);
  assert.strictEqual(r.ready, 'loading', JSON.stringify(r));
  slowNavigate(10, 'https://site10.example/slow', 60000);
  t0 = Date.now();
  const late = wire(await followNavigation(10, { paint: false }, { ok: true, mode: 'cdp', warning: 'mine' }, t0 - 1));
  assert.ok(Date.now() - t0 <= 50, `waited ${Date.now() - t0}ms past the deadline`);
  assert.deepStrictEqual(late, { ok: true, mode: 'cdp', warning: 'mine' });
});

await check('[NV1] wait_until=none answers at once', async () => {
  slowNavigate(7, 'https://site7.example/slow', 60000);
  const t0 = Date.now();
  const r = wire(await afterNavigation(7, { waitUntil: 'none', timeoutMs: 15000 }));
  assert.ok(Date.now() - t0 < 100);
  assert.strictEqual(r.ok, true);
  assert.strictEqual(r.ready, 'loading');
});

await check('[NV1] a tab that closed during the wait is reported, not an error', async () => {
  slowNavigate(8, 'https://site8.example/slow', 60000);
  const pending = afterNavigation(8, { timeoutMs: 5000, paint: false });
  await flush(20);
  fake.removeTab(8);
  const r = wire(await pending);
  assert.ok(!('error' in r), JSON.stringify(r));
  assert.strictEqual(r.tabClosed, true);
});

finish('services-navigation');
