// Run: node extension/test/component/features-tabs-open.test.mjs
// features/tabs.js and the tracking checkpoint (architecture.md §2.1 L3) through the worker on FakeChrome. A close that fails
// leaves its tabs unmarked, so the user's later close of one is theirs ('manual'); createGroup colours a group blue
// unless told otherwise; the checkpoint alarm counts every tracked open tab as survived for its domain, in one write;
// openTabs waits for its tabs in parallel within timeout_ms in all (each row says ready and its title), and a timeout
// of 0 still waits the contract's minimum (a second). Ported from BASE's tabs.test.mjs.
import assert from 'node:assert';
import { OPEN_TIMEOUT_MS_MIN } from '../../src/gen/contract.js';
import { startWorker, check, finish, sleep, text } from './dispatch-kit.mjs';

const tab = (id, url) => ({ id, url, title: `T${id}`, windowId: 1 });
const world = {
  tabs: [
    tab(1, 'https://site1.example/page'), tab(2, 'https://site2.example/page'), tab(13, 'https://site13.example/page'),
    tab(12, 'https://site0.com/12'), tab(40, 'https://site1.com/40'), tab(41, 'https://site2.com/41'),
    tab(42, 'https://site1.com/again'),
  ],
  storage: { session: { bootId: 'boot-now' } },
  errors: {},
};
const { fake, call } = await startWorker(world);
const decisions = async () => (await call('getDecisionLog')).data;
const domainStats = async () => (await call('getDomainStats')).data;
const mutatingSince = i => fake.log.slice(i).filter(e => e.mutating).map(e => [e.api, ...e.args]);

await check('a failed close unmarks its tabs: the user\'s later close of one is logged as manual, not as ours', async () => {
  world.errors['tabs.remove'] = 'Tabs cannot be closed by policy';
  try {
    assert.strictEqual(text(await call('closeTabs', { tabIds: [13, 99] })), text({ error: 'Tabs cannot be closed by policy' }));
  } finally {
    delete world.errors['tabs.remove'];
  }
  fake.removeTab(13);
  await sleep(10);
  const log = await decisions();
  assert.deepStrictEqual(log.filter(d => d.domain === 'site13.example').map(d => d.source), ['manual'], text(log));
});

await check('createGroup without a colour makes a blue group', async () => {
  const i = fake.log.length;
  const r = await call('createGroup', { name: 'Research', tabIds: [1, 2] });
  assert.strictEqual(text(r), text({ groupId: 500, name: 'Research', tabIds: [1, 2], success: true }));
  assert.deepStrictEqual(mutatingSince(i), [['tabs.group', { tabIds: [1, 2] }], ['tabGroups.update', 500, { title: 'Research', color: 'blue' }]]);
  assert.strictEqual(fake.state.groups.get(500).color, 'blue');
});

await check('the checkpoint counts each tracked open tab as survived for its domain (closed and untracked tabs don\'t), in one write', async () => {
  fake.removeTab(12); // the user closed site0.com's tab
  fake.addTab(tab(43, 'https://site1.com/43')); // open, but never tracked (no created event)
  await sleep(10);
  const before = await domainStats();
  const i = fake.log.length;
  await Promise.all(fake.events.alarms.fire({ name: 'checkpoint' }));
  const writes = fake.log.slice(i).filter(e => e.api === 'storage.local.set' && e.args[0].includes('domainStats'));
  const after = await domainStats();
  const opened = d => (after[d]?.totalOpened || 0) - (before[d]?.totalOpened || 0);
  assert.deepStrictEqual([opened('site1.com'), opened('site2.com'), opened('site0.com')], [2, 1, 0], text(after));
  assert.strictEqual(writes.length, 1, `${writes.length} writes`);
});

// Pages that load in loadMs (Infinity: never), with their title: the browser's side of openTabs' waits
const PAGES = { 'https://fast.example/': { loadMs: 300, title: 'Fast page' }, 'https://slow.example/': { loadMs: Infinity, title: '' } };
fake.events.tabsCreated.addListener(t => {
  const page = PAGES[t.url];
  if (page) Object.assign(fake.state.tabs.get(t.id), { loadingUntil: Date.now() + page.loadMs, title: page.title });
});

await check('openTabs waits for its tabs in parallel, within timeout_ms in all; each row says ready and its title', async () => {
  const i = fake.log.length;
  const t0 = Date.now();
  const r = await call('openTabs', { urls: ['https://fast.example/', 'https://slow.example/'], timeoutMs: 1000 });
  const took = Date.now() - t0;
  assert.deepStrictEqual(r.tabs.map(t => [t.url, t.ready, t.title, t.windowId]),
    [['https://fast.example/', 'complete', 'Fast page', 1], ['https://slow.example/', 'loading', '', 1]], text(r));
  // Virtual ms, the same on every run: the cap plus at most one 150 ms poll (one tab after the other would be 1300+)
  assert.ok(took >= 1000 && took < 1200, `waited ${took}ms for a 1000ms cap`);
  const creates = fake.log.slice(i).filter(e => e.api === 'tabs.create');
  assert.deepStrictEqual(creates.map(e => e.args[0].active), [false, false], 'opened in the background');
});

await check(`openTabs timeout_ms 0 still waits the minimum (${OPEN_TIMEOUT_MS_MIN} ms), not forever or not at all`, async () => {
  const t0 = Date.now();
  const r = await call('openTabs', { urls: ['https://slow.example/'], timeoutMs: 0 });
  const took = Date.now() - t0;
  assert.ok(took >= OPEN_TIMEOUT_MS_MIN && took < OPEN_TIMEOUT_MS_MIN + 200, `${took}ms`);
  assert.strictEqual(OPEN_TIMEOUT_MS_MIN, 1000, 'BASE waited at least a second');
  assert.deepStrictEqual(r.tabs.map(t => t.ready), ['loading'], text(r));
});

finish('features-tabs-open.test');
