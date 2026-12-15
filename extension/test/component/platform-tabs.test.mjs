// Run: node extension/test/component/platform-tabs.test.mjs
// platform/tabs.js (architecture.md §2.1 L1, §3.6) on FakeChrome: the one owner of chrome.tabs, chrome.windows and chrome.tabGroups.
// getTab (null when gone), editTabs (retries while the user drags a tab), isPainting, waitForComplete, focusTab (the only
// call that makes a tab active or a window focused). Invariants T1–T4 (T4's other half, that only gated paths call
// focusTab, is in test/unit/layers.test.mjs and the dispatch sweep).
import assert from 'node:assert';
import { start, check, finish, outcome, flush, sleep, calls } from './platform-kit.mjs';

const world = {
  windows: [{ id: 1, focused: true }, { id: 2, focused: false }],
  tabs: [
    { id: 1, windowId: 1, active: true, url: 'https://front.example/' },
    { id: 2, windowId: 1, active: false, url: 'https://behind.example/' },
    { id: 3, windowId: 2, active: true, url: 'https://other-window.example/' },
    { id: 4, windowId: 1, active: false, url: 'https://slow.example/', status: 'loading' },
    { id: 5, windowId: 2, active: false, url: 'https://five.example/' },
    { id: 6, windowId: 1, active: false, url: 'https://six.example/' },
  ],
  loadMs: 500,
};
const { fake } = start(world);
const tabs = await import('../../src/platform/tabs.js');
await flush(40);

const DRAG = 'Tabs cannot be edited right now (user may be dragging a tab).';
// Calls that change focus: a tab made active, a window focused, a tab created in front
const focusCalls = () => fake.log.filter(e => (e.api === 'tabs.update' && e.args?.[1]?.active)
  || (e.api === 'windows.update' && e.args?.[1]?.focused) || (e.api === 'tabs.create' && e.args?.[0]?.active));

await check('[T1] a drag refusal is retried until the edit goes through', async () => {
  let n = 0;
  const v = await tabs.editTabs(async () => { n += 1; if (n < 4) throw new Error(DRAG); return 'moved'; });
  assert.strictEqual(v, 'moved');
  assert.strictEqual(n, 4);
});

await check('[T1] a drag that never ends is given up after about 5 s with Chrome\'s error', async () => {
  let n = 0;
  const t0 = Date.now();
  const r = await outcome(tabs.editTabs(async () => { n += 1; throw new Error(DRAG); }));
  const took = Date.now() - t0;
  assert.strictEqual(r.error?.message, DRAG);
  assert.ok(took >= 3000 && took <= 6500, `gave up after ${took}ms`);
  assert.ok(n > 1, 'never retried');
});

await check('[T1] any other error is thrown at once, not retried', async () => {
  let n = 0;
  const t0 = Date.now();
  const r = await outcome(tabs.editTabs(async () => { n += 1; throw new Error('No tab with id: 77.'); }));
  assert.strictEqual(r.error?.message, 'No tab with id: 77.');
  assert.strictEqual(n, 1);
  assert.ok(Date.now() - t0 < 50);
});

await check('[T2] painting = the active tab of the focused window', async () => {
  assert.strictEqual(await tabs.isPainting(fake.tab(1)), true);
  assert.strictEqual(await tabs.isPainting(fake.tab(2)), false, 'a tab behind the active one');
  assert.strictEqual(await tabs.isPainting(fake.tab(3)), false, 'the active tab of a window that is not focused');
  assert.strictEqual(await tabs.isPainting(fake.tab(5)), false);
});

await check('[T3] waitForComplete is false at once for a gone tab', async () => {
  const t0 = Date.now();
  assert.strictEqual(await tabs.waitForComplete(99, 5000), false);
  assert.ok(Date.now() - t0 < 100);
});

await check('[T3] waitForComplete is true once the load ends, false when ms runs out first', async () => {
  const t0 = Date.now();
  assert.strictEqual(await tabs.waitForComplete(4, 5000), true);
  assert.ok(Date.now() - t0 <= 900, 'waited well past the load');
  world.loadMs = 60000;
  fake.navigate(6, 'https://six.example/next');
  world.loadMs = 500;
  const t1 = Date.now();
  assert.strictEqual(await tabs.waitForComplete(6, 1000), false);
  const took = Date.now() - t1;
  assert.ok(took >= 1000 && took < 1400, `gave up after ${took}ms`);
});

await check('[T3] waitForComplete is false soon after its tab closes mid-wait', async () => {
  world.loadMs = 60000;
  fake.navigate(2, 'https://behind.example/next');
  world.loadMs = 500;
  const waiting = tabs.waitForComplete(2, 20000);
  await sleep(300);
  const t0 = Date.now();
  fake.removeTab(2);
  assert.strictEqual(await waiting, false);
  assert.ok(Date.now() - t0 < 1000, 'kept polling a closed tab');
});

await check('[T4] focusTab makes the tab active and its window focused', async () => {
  const before = focusCalls().length;
  await tabs.focusTab(5);
  assert.strictEqual(fake.tab(5).active, true);
  assert.strictEqual(fake.state.windows.get(2).focused, true);
  assert.strictEqual(fake.state.windows.get(1).focused, false);
  assert.strictEqual(focusCalls().length - before, 2);
});

await check('[T4] nothing else in platform/tabs.js changes focus', async () => {
  fake.state.windows.get(1).focused = true;
  fake.state.windows.get(2).focused = false;
  const before = focusCalls().length;
  const logged = fake.log.length;
  const others = Object.entries(tabs).filter(([name, f]) => typeof f === 'function' && name !== 'focusTab');
  assert.ok(others.length >= 4, `only ${others.map(([n]) => n)}`);
  const shapes = [[6], [6, {}], [[6]], [{}], [6, 1000], [async () => 'x']];
  for (const [, fn] of others) {
    for (const args of shapes) await Promise.race([outcome(Promise.resolve().then(() => fn(...args))), sleep(3000)]);
  }
  await flush();
  assert.ok(fake.log.length - logged > others.length, 'the sweep reached no chrome call at all');
  assert.deepStrictEqual(focusCalls().slice(before).map(e => `${e.api} ${JSON.stringify(e.args)}`), []);
});

await check('tabs: getTab answers the tab, or null once it is gone', async () => {
  assert.strictEqual((await tabs.getTab(1))?.url, 'https://front.example/');
  assert.strictEqual(await tabs.getTab(99), null);
  assert.ok(calls(fake, 'tabs.get').length > 0);
});

finish('platform-tabs');
