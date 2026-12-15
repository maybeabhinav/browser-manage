// Run: node extension/test/component/features-handles.test.mjs
// features/handles.js (architecture.md §2.1 L3) through dispatch on FakeChrome: tabHandle (browser_tab), resolveTab (a handle name
// in another tool's tab_id) and the getTabs rows' `handle`. A handle's tab id counts only in the browser session that
// bound it (HD1: the boot id in storage.session; a restart renumbers tabs, so an older id is found again by URL); the
// default match is the URL's host + path without a trailing slash (HD2); a new url re-points a handle, keeping a match
// of its own that still covers it (HD3); at most MAX_HANDLES are kept, the least recently updated go first (HD4).
// Stored handles are seeded in BASE's storage format (tabHandles: {name: entry}): an upgrade must read them as they are.
import assert from 'node:assert';
import { MAX_HANDLES } from '../../src/gen/contract.js';
import { startWorker, check, finish, flush, calls, text, CLOCK_START } from './dispatch-kit.mjs';

const BOOT = 'boot-now';
const HOUR = 3_600_000;
const tab = (id, url) => ({ id, url, title: `Tab ${id}`, windowId: 1 });
const handle = (name, over) => ({
  name, tabId: null, boot: BOOT, lastUrl: null, url: null, match: null, group: null, color: 'blue', updated: CLOCK_START - HOUR,
  ...over,
});
const SITE5 = 'https://site5.example.com/page', SITE7 = 'https://site7.example.com/page', SITE8 = 'https://site8.example.com/page';
const world = {
  tabs: [
    tab(5, SITE5), tab(6, 'https://docs.example.com/guide'), tab(7, SITE7), tab(8, SITE8),
    tab(9, 'https://wiki.example.com/guide'), tab(11, 'https://github.com/org/repo/issues'),
    tab(12, 'https://github.com/org/proj'), tab(13, 'https://site13.example.com/'),
  ],
  storage: {
    session: { bootId: BOOT },
    local: {
      tabHandles: {
        // Bound to tab 6 in an earlier browser session: id 6 is another page now
        old: handle('old', { tabId: 6, boot: 'boot-old', lastUrl: SITE5, url: SITE5, match: 'site5.example.com/page' }),
        // Bound to tab 7 in this session, though its last URL is tab 8's: the id wins
        cur: handle('cur', { tabId: 7, lastUrl: SITE8, url: SITE8, match: 'site8.example.com/page' }),
        // The same, bound in an earlier session: the id is not trusted, the last URL finds tab 8
        stale: handle('stale', { tabId: 7, boot: 'boot-old', lastUrl: SITE8, url: SITE8, match: 'site8.example.com/page' }),
        prev: handle('prev', { tabId: 6, boot: 'boot-old', lastUrl: SITE7, url: SITE7, match: 'site7.example.com/page' }),
        // A match of its own (not its url's default), bound to tab 11, which the user moved to /issues
        repo: handle('repo', { tabId: 11, url: 'https://github.com/org/repo/pulls', lastUrl: 'https://github.com/org/repo/pulls',
          match: 'github.com/org/repo*' }),
        proj: handle('proj', { tabId: 12, url: 'https://github.com/org/proj', lastUrl: 'https://github.com/org/proj',
          match: 'github.com/org/proj*' }),
        // A default match (its url's host + path)
        site: handle('site', { tabId: 13, url: 'https://site13.example.com/', lastUrl: 'https://site13.example.com/',
          match: 'site13.example.com' }),
      },
    },
  },
};
const { fake, call } = await startWorker(world);

const list = async () => (await call('tabHandle', { op: 'list' })).handles;
const matchOf = async name => (await list()).find(h => h.name === name)?.match;
const opens = since => fake.log.slice(since).filter(e => e.api === 'tabs.create');

await check('[HD1] getTabs rows carry the handle bound in this browser session; an id bound before a restart carries none', async () => {
  const rows = await call('getTabs');
  assert.ok(Array.isArray(rows), text(rows));
  const byId = Object.fromEntries(rows.map(r => [r.id, r.handle]));
  assert.deepStrictEqual([byId[5], byId[6], byId[7], byId[8]], [null, null, 'cur', null], text(byId));
  assert.deepStrictEqual(Object.keys(rows[0]).at(-1), 'handle', 'handle is the rows\' last key, as BASE');
});

await check('[HD1] a handle bound in this session resolves to its tab by id (how: bound), whatever its last URL', async () => {
  assert.strictEqual(text(await call('resolveTab', { name: 'cur' })), text({ tabId: 7, how: 'bound' }));
});

await check('[HD1] an id from another browser session is not trusted: the tab is found again by the last URL', async () => {
  assert.strictEqual(text(await call('resolveTab', { name: 'stale' })), text({ tabId: 8, how: 'found' }));
  assert.strictEqual(text(await call('resolveTab', { name: 'old' })), text({ tabId: 5, how: 'found' }));
});

await check('[HD1] ... and a find re-binds it under this session: next time it is bound', async () => {
  assert.strictEqual(text(await call('resolveTab', { name: 'old' })), text({ tabId: 5, how: 'bound' }));
  const rows = await call('getTabs');
  assert.strictEqual(rows.find(r => r.id === 5).handle, 'old');
  assert.strictEqual(rows.find(r => r.id === 6).handle, null);
});

await check('[HD1] browser_tab get on an earlier session\'s handle finds the tab by URL too, opening nothing', async () => {
  const i = fake.log.length;
  const r = await call('tabHandle', { op: 'get', name: 'prev', waitUntil: 'none' });
  assert.deepStrictEqual([r.tab_id, r.how], [7, 'found'], text(r));
  assert.deepStrictEqual(opens(i), []);
});

await check('[HD2] the default match drops a trailing slash: a url ending in / finds the open page without it', async () => {
  const i = fake.log.length;
  const r = await call('tabHandle', { op: 'get', name: 'guide', url: 'https://wiki.example.com/guide/', waitUntil: 'none' });
  assert.deepStrictEqual([r.tab_id, r.how], [9, 'found'], text(r));
  assert.deepStrictEqual(opens(i), [], 'a tab was opened');
  assert.strictEqual(await matchOf('guide'), 'wiki.example.com/guide');
});

await check('[HD2] ... a site root\'s default match is the bare host', async () => {
  const r = await call('tabHandle', { op: 'get', name: 'root', url: 'https://site5.example.com/', waitUntil: 'none' });
  assert.strictEqual(r.tab_id, 5, text(r));
  assert.strictEqual(await matchOf('root'), 'site5.example.com');
});

await check('[HD3] re-pointing keeps a custom match that covers the new url, and its tab (how: bound)', async () => {
  const i = fake.log.length;
  const r = await call('tabHandle', { op: 'get', name: 'repo', url: 'https://github.com/org/repo/issues?q=bug', waitUntil: 'none' });
  assert.deepStrictEqual([r.tab_id, r.how], [11, 'bound'], text(r));
  assert.deepStrictEqual(opens(i), []);
  assert.strictEqual(await matchOf('repo'), 'github.com/org/repo*');
});

await check('[HD3] a custom match that doesn\'t cover the new url is dropped: the url\'s default match, a new tab', async () => {
  const i = fake.log.length;
  const r = await call('tabHandle', { op: 'get', name: 'proj', url: 'https://gitlab.example.com/proj', waitUntil: 'none' });
  assert.strictEqual(r.how, 'opened', text(r));
  assert.notStrictEqual(r.tab_id, 12);
  assert.strictEqual(opens(i).length, 1);
  assert.strictEqual(opens(i)[0].args[0].active, false, 'opened in the background');
  assert.strictEqual(await matchOf('proj'), 'gitlab.example.com/proj');
});

await check('[HD3] a default match follows the new url: the old tab no longer counts', async () => {
  const i = fake.log.length;
  const r = await call('tabHandle', { op: 'get', name: 'site', url: 'https://site13.example.com/settings', waitUntil: 'none' });
  assert.strictEqual(r.how, 'opened', text(r));
  assert.notStrictEqual(r.tab_id, 13);
  assert.strictEqual(opens(i).length, 1);
  assert.strictEqual(await matchOf('site'), 'site13.example.com/settings');
});

await check(`[HD4] at most MAX_HANDLES (${MAX_HANDLES}) handles: the least recently updated goes, not the oldest made`, async () => {
  // Another context's write (as the popup's would be): MAX_HANDLES handles, h0 the least recently updated
  const seeded = Object.fromEntries(Array.from({ length: MAX_HANDLES }, (_, i) => [`h${i}`,
    handle(`h${i}`, { tabId: 5, url: SITE5, lastUrl: SITE5, match: 'site5.example.com/page', updated: CLOCK_START - (MAX_HANDLES - i) * 1000 })]));
  const oldValue = fake.state.storage.local.tabHandles;
  fake.state.storage.local.tabHandles = seeded;
  fake.events.storageChanged.fire({ tabHandles: { oldValue, newValue: seeded } }, 'local');
  await flush(5);
  assert.strictEqual((await list()).length, MAX_HANDLES);
  // h0 used now (a get re-binds it), so h1 is the least recently updated
  assert.strictEqual((await call('tabHandle', { op: 'get', name: 'h0', waitUntil: 'none' })).how, 'bound');
  const r = await call('tabHandle', { op: 'get', name: 'fresh', tabId: 7 });
  assert.deepStrictEqual([r.tab_id, r.how], [7, 'named'], text(r));
  let names = (await list()).map(h => h.name);
  assert.strictEqual(names.length, MAX_HANDLES);
  assert.ok(names.includes('h0') && names.includes('fresh') && names.includes('h2'), names.join(' '));
  assert.ok(!names.includes('h1'), 'h1 (least recently updated) was kept');
  await call('tabHandle', { op: 'get', name: 'fresh2', tabId: 8 });
  names = (await list()).map(h => h.name);
  assert.strictEqual(names.length, MAX_HANDLES);
  assert.ok(!names.includes('h2') && names.includes('h3') && names.includes('fresh2'), names.join(' '));
  assert.strictEqual(Object.keys(fake.state.storage.local.tabHandles).length, MAX_HANDLES, 'storage holds the cap too');
});

await check('[HD4] ... the handles are written to storage (one tabHandles write per change)', async () => {
  const i = fake.log.length;
  await call('tabHandle', { op: 'forget', name: 'fresh2' });
  const writes = calls(fake, 'storage.local.set').filter(e => fake.log.indexOf(e) >= i);
  assert.deepStrictEqual(writes.map(e => e.args), [[['tabHandles']]]);
  assert.ok(!('fresh2' in fake.state.storage.local.tabHandles));
});

await check('[R7-J-5] a handle named like an Object.prototype key (`constructor`, a valid name) is no handle until made',
  async () => {
  const resolved = await call('resolveTab', { name: 'constructor' });
  assert.match(String(resolved.error), /^no tab handle 'constructor' in profile /, text(resolved));
  assert.strictEqual(resolved.handle, null, text(resolved));
  assert.deepStrictEqual(await call('tabHandle', { op: 'forget', name: 'constructor' }),
    { name: 'constructor', forgotten: false });
  const got = await call('tabHandle', { op: 'get', name: 'constructor' });
  assert.match(String(got.error), /^no tab handle 'constructor' yet: give url/, text(got));
  const named = await call('tabHandle', { op: 'get', name: 'constructor', tabId: 9 });
  assert.deepStrictEqual([named.tab_id, named.how], [9, 'named'], text(named));
  assert.deepStrictEqual(await call('resolveTab', { name: 'constructor' }), { tabId: 9, how: 'bound' });
  assert.deepStrictEqual(await call('tabHandle', { op: 'forget', name: 'constructor' }),
    { name: 'constructor', forgotten: true });
});

finish('features-handles.test');
