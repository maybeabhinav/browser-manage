// Run: node extension/test/component/features-handles-match.test.mjs
// features/handles.js (architecture.md §2.1 L3) through dispatch on FakeChrome: how browser_tab finds and keeps a handle's tab.
// Names are case-folded; a match is a case-insensitive glob over the URL; several matching tabs: the one in the handle's
// group, then the most recently used, with how many matched; a second handle opened into a group joins it (by title);
// a bound tab the user navigated away is returned as it is, with a warning; tab events keep handles right (a navigation
// updates the last URL, a replaced tab takes its handles along); a url that only changes the query string keeps the
// tab; a page still loading at timeout_ms is a warning; a closed tab's handle is reopened by browser_tab (never by
// resolving it); forgetting a handle twice says so the second time; a match with many stars over a long URL is matched
// in linear time [R6-JS-8]. Ported from BASE's handles.test.mjs.
import assert from 'node:assert';
import { performance } from 'node:perf_hooks';
import { startWorker, check, finish, sleep, text } from './dispatch-kit.mjs';

const BOOT = 'boot-now';
const tab = (id, url, over = {}) => ({ id, url, title: `T${id}`, windowId: 1, ...over });
const world = {
  tabs: [
    tab(1, 'https://news.example/'), tab(2, 'https://bank.example.com/login'),
    tab(3, 'https://mail.example.com/inbox', { lastAccessed: 5 }), tab(4, 'https://mail.example.com/u/1', { lastAccessed: 9 }),
    tab(5, 'https://docs.example.com/a', { lastAccessed: 1, groupId: 2 }), tab(6, 'https://docs.example.com/b', { lastAccessed: 50 }),
  ],
  groups: [{ id: 2, title: 'research', color: 'red', windowId: 1 }],
  storage: { session: { bootId: BOOT }, local: { profileName: 'personal' } },
};
const { fake, call } = await startWorker(world);

const get = p => call('tabHandle', { op: 'get', waitUntil: 'none', ...p });
const stored = name => fake.state.storage.local.tabHandles?.[name];
const since = (i, api) => fake.log.slice(i).filter(e => e.api === api);
// The browser swaps a tab for another (prerender, discard): same page, a new id, and no onRemoved for the old one
function replaceTab(oldId, newId) {
  const t = fake.state.tabs.get(oldId);
  fake.state.tabs.delete(oldId);
  fake.state.tabs.set(newId, { ...t, id: newId });
  fake.events.tabsReplaced.fire(newId, oldId);
}

await check('names are case-folded: Stmt opens as stmt, and STMT resolves to its tab', async () => {
  const r = await get({ name: 'Stmt', url: 'https://bank.example.com/statements?year=2026#top', group: 'agent' });
  assert.deepStrictEqual([r.tab_id, r.name, r.how, r.url, r.group], [1000, 'stmt', 'opened',
    'https://bank.example.com/statements?year=2026#top', 'agent'], text(r));
  assert.ok(stored('stmt') && !stored('Stmt'), Object.keys(fake.state.storage.local.tabHandles).join(' '));
  assert.strictEqual(text(await call('resolveTab', { name: 'STMT' })), text({ tabId: 1000, how: 'bound' }));
  assert.strictEqual((await get({ name: 'sTmT' })).how, 'bound');
});

await check('[HD2] the default match is the url\'s host + path: no query string, no hash', async () => {
  assert.strictEqual(stored('stmt').match, 'bank.example.com/statements');
});

await check('a bad name is refused by browser_tab and resolveTab alike: a letter first, then up to 39 of a-z 0-9 _ . -', async () => {
  for (const bad of ['1abc', '', ' ', 'ab cd', 'a'.repeat(41), 'x/y', null]) {
    const want = `bad handle name ${JSON.stringify(bad ?? '')}: a letter first, then up to 39 of a-z 0-9 _ . - (case doesn't matter)`;
    assert.strictEqual((await get({ name: bad, url: 'https://a.example/' })).error, want, String(bad));
    assert.strictEqual((await call('resolveTab', { name: bad })).error, want, String(bad));
  }
});

await check('a second handle opened into the same group joins it (reused by title), not a group of its own', async () => {
  const i = fake.log.length;
  const r = await get({ name: 'cards', url: 'https://bank.example.com/cards', group: 'agent' });
  assert.deepStrictEqual([r.how, r.group], ['opened', 'agent'], text(r));
  const agent = [...fake.state.groups.values()].filter(g => g.title === 'agent');
  assert.strictEqual(agent.length, 1, text(agent));
  assert.strictEqual(fake.tab(r.tab_id).groupId, agent[0].id);
  assert.strictEqual(fake.tab(1000).groupId, agent[0].id, 'the first handle\'s tab is in it too');
  assert.deepStrictEqual(since(i, 'tabs.group').map(e => e.args[0]), [{ tabIds: [r.tab_id], groupId: agent[0].id }]);
  assert.deepStrictEqual(since(i, 'tabGroups.update'), [], 'the group was made (or recoloured) again');
});

await check('a match is a case-insensitive glob; several tabs match: the most recently used, and how many matched', async () => {
  const i = fake.log.length;
  const r = await get({ name: 'mail', match: 'MAIL.example.com/*' });
  assert.deepStrictEqual([r.tab_id, r.how, r.matches], [4, 'found', 2], text(r));
  assert.deepStrictEqual(since(i, 'tabs.create'), [], 'a tab was opened');
});

await check('... a tab in the handle\'s group is preferred over a more recently used one', async () => {
  const r = await get({ name: 'docs', match: 'docs.example.com', group: 'research' });
  assert.deepStrictEqual([r.tab_id, r.how, r.group, r.matches], [5, 'found', 'research', 2], text(r));
  assert.strictEqual((await get({ name: 'docs2', match: 'docs.example.com' })).tab_id, 6, 'no group: the most recent');
});

await check('no open tab matches and no url to open: an error naming the match, nothing opened; a missing tab id too', async () => {
  const i = fake.log.length;
  assert.strictEqual((await get({ name: 'none', match: 'nowhere.example' })).error,
    'no open tab matches handle \'none\' (match "nowhere.example"); give url to open one');
  assert.strictEqual((await get({ name: 'pick2', tabId: 999 })).error,
    'tab 999 not found (closed?); find it with browser_get_tabs_ext');
  assert.deepStrictEqual(since(i, 'tabs.create'), []);
  assert.ok(!stored('none') && !stored('pick2'), 'a failed get stored a handle');
});

await check('a bound tab\'s navigation updates its handle\'s last URL (what finds the tab after a restart)', async () => {
  const named = await get({ name: 'pick', tabId: 2 });
  assert.deepStrictEqual([named.tab_id, named.how, stored('pick').match], [2, 'named', 'bank.example.com/login'], text(named));
  fake.navigate(2, 'https://elsewhere.example/');
  await sleep(20);
  assert.strictEqual(stored('pick').lastUrl, 'https://elsewhere.example/');
});

await check('... an unbound tab\'s navigation writes nothing', async () => {
  const i = fake.log.length;
  fake.navigate(1, 'https://news.example/2');
  await sleep(20);
  const writes = since(i, 'storage.local.set').filter(e => e.args[0].includes('tabHandles'));
  assert.deepStrictEqual(writes, [], 'handles written for a tab no handle is bound to');
});

await check('a bound tab the user navigated away is returned as it is, with a warning, not navigated back', async () => {
  const i = fake.log.length;
  const r = await get({ name: 'pick' });
  assert.deepStrictEqual([r.tab_id, r.how], [2, 'bound'], text(r));
  assert.strictEqual(r.warning, 'the tab no longer matches "bank.example.com/login" (it is at https://elsewhere.example/); '
    + 'returned as it is, not navigated back');
  assert.deepStrictEqual(since(i, 'tabs.update'), []);
});

await check('a tab the browser replaced takes its handles along: bound under the new id, the getTabs row too', async () => {
  replaceTab(2, 900);
  await sleep(20);
  assert.strictEqual(text(await call('resolveTab', { name: 'pick' })), text({ tabId: 900, how: 'bound' }));
  const rows = await call('getTabs');
  assert.deepStrictEqual([rows.find(row => row.id === 900)?.handle, rows.some(row => row.id === 2)], ['pick', false]);
});

await check('[HD3] a new url re-points the handle (the old tab stays open); the same url with another query string keeps its tab', async () => {
  const a = await get({ name: 'work', url: 'https://a.example/dashboard' });
  const b = await get({ name: 'work', url: 'https://b.example/inbox' });
  assert.deepStrictEqual([b.how, b.url, b.tab_id !== a.tab_id, b.warning], ['opened', 'https://b.example/inbox', true, undefined],
    text(b));
  assert.deepStrictEqual([stored('work').match, stored('work').lastUrl], ['b.example/inbox', 'https://b.example/inbox']);
  assert.ok(fake.tab(a.tab_id), 'the old tab was closed');
  const i = fake.log.length;
  const q = await get({ name: 'work', url: 'https://b.example/inbox?folder=2' });
  assert.deepStrictEqual([q.how, q.tab_id], ['bound', b.tab_id], text(q));
  assert.deepStrictEqual(since(i, 'tabs.create'), []);
});

await check('a page still loading when timeout_ms ran out: ready loading, with the same loading flag and warning as navigate\'s', async () => {
  world.loadMs = 60_000;
  try {
    const r = await call('tabHandle', { op: 'get', name: 'slowpoke', url: 'https://slow.example/', timeoutMs: 1000 });
    assert.deepStrictEqual([r.how, r.ready, r.loading, r.warning], ['opened', 'loading', true,
      'the page was still loading after 1s; read it again before relying on it'], text(r));
  } finally {
    delete world.loadMs;
  }
});

await check('a handle whose tab closed: resolving it says where it was and opens nothing; browser_tab reopens its url', async () => {
  const url = 'https://bank.example.com/statements?year=2026#top';
  fake.removeTab(1000);
  await sleep(20);
  assert.strictEqual(stored('stmt').tabId, null, 'the closed tab stayed bound');
  const i = fake.log.length;
  const r = await call('resolveTab', { name: 'stmt' });
  assert.strictEqual(r.error, `tab handle 'stmt' has no open tab (last at ${url}). Reopen it: browser_tab name=stmt`);
  assert.deepStrictEqual([r.handle.name, r.handle.match], ['stmt', 'bank.example.com/statements'], text(r));
  assert.deepStrictEqual(since(i, 'tabs.create'), [], 'resolving opened a tab');
  const reopened = await get({ name: 'stmt' });
  assert.deepStrictEqual([reopened.how, reopened.url], ['opened', url], text(reopened));
  assert.deepStrictEqual(since(i, 'tabs.create').map(e => e.args[0].url), [url]);
});

await check('forget drops the handle and leaves its tab open; forgetting it again says forgotten: false', async () => {
  assert.strictEqual(text(await call('tabHandle', { op: 'forget', name: 'docs2' })), text({ name: 'docs2', forgotten: true }));
  assert.strictEqual(text(await call('tabHandle', { op: 'forget', name: 'docs2' })), text({ name: 'docs2', forgotten: false }));
  assert.ok(fake.tab(6), 'the tab was closed');
  assert.match((await call('resolveTab', { name: 'docs2' })).error, /^no tab handle 'docs2' in profile personal\. Handles: /);
});

await check('[R6-JS-8] a match is a glob in order, * any run (empty too); many stars over a long URL answer at once', async () => {
  fake.addTab(tab(70, `https://slow.example/${'a'.repeat(300)}`, { lastAccessed: 1 }));
  const cases = [['SLOW.example/*a*', 70], ['slow*example*aaa', 70], ['**slow**', 70], ['example*slow', null],
    ['a*a*a*z', null]];
  for (const [i, [match, want]] of cases.entries()) {
    const t0 = performance.now();
    const r = await get({ name: `glob${i}`, match });
    const took = performance.now() - t0;
    assert.ok(took < 250, `${match}: ${Math.round(took)}ms (a backtracking match)`);
    assert.strictEqual(r.tab_id ?? null, want, `${match}: ${text(r)}`);
  }
});

finish('features-handles-match.test');
