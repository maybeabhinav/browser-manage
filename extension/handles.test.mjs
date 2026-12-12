// Run: node extension/handles.test.mjs
// Named tab handles (handles.js) against a chrome stub: open, bind, find by match and group, a browser restart that
// renumbers the tabs, closed tabs, tab events, list/forget, getTabs' handle column, eviction past 100.
import assert from 'node:assert';

const local = {}, session = {};
const on = {};
const event = name => ({ addListener: fn => { on[name] = fn; }, removeListener() {} });
let tabs = [], groups = [], nextTab = 100, nextGroup = 1, clock = 0;
const calls = [];
// Real time, but never the same ms twice: every write is later than the one before, so eviction order is exact
const realNow = Date.now;
Date.now = () => (clock = Math.max(realNow(), clock + 1));
const tab = (id, url, extra = {}) => ({ id, url, title: `T${id}`, windowId: 1, groupId: -1, status: 'complete', lastAccessed: 0, ...extra });
globalThis.chrome = {
  storage: {
    local: {
      get: async keys => Object.fromEntries([].concat(keys).filter(k => k in local).map(k => [k, structuredClone(local[k])])),
      set: async items => { Object.assign(local, structuredClone(items)); },
    },
    session: {
      get: async keys => Object.fromEntries([].concat(keys).filter(k => k in session).map(k => [k, session[k]])),
      set: async items => { Object.assign(session, items); },
    },
  },
  tabs: {
    onReplaced: event('replaced'), onRemoved: event('removed'), onUpdated: event('updated'), onCreated: event('created'), onActivated: event('activated'),
    query: async () => tabs.map(t => ({ ...t })),
    get: async id => { const t = tabs.find(x => x.id === id); if (!t) throw new Error(`No tab with id: ${id}.`); return { ...t }; },
    // A url with "slow" in it never finishes loading
    create: async props => {
      calls.push(['create', props]);
      const t = tab(nextTab++, props.url, { windowId: props.windowId, status: /slow/.test(props.url) ? 'loading' : 'complete' });
      tabs.push(t);
      return { ...t };
    },
    group: async ({ groupId, tabIds, createProperties }) => {
      calls.push(['group', { groupId, tabIds, createProperties }]);
      const id = groupId ?? nextGroup++;
      if (groupId == null) groups.push({ id, title: '', windowId: createProperties?.windowId ?? 1 });
      for (const t of tabs) if (tabIds.includes(t.id)) t.groupId = id;
      return id;
    },
  },
  tabGroups: {
    query: async ({ title, windowId } = {}) => groups.filter(g => (title == null || g.title === title) && (windowId == null || g.windowId === windowId)),
    get: async id => { const g = groups.find(x => x.id === id); if (!g) throw new Error(`No group with id: ${id}.`); return { ...g }; },
    update: async (id, props) => { calls.push(['groupUpdate', id, props]); Object.assign(groups.find(g => g.id === id), props); },
  },
  windows: { getAll: async () => [{ id: 1, focused: true, type: 'normal' }], get: async id => ({ id, focused: true }) },
  // settle's probe: a page that doesn't change
  scripting: { executeScript: async () => [{ result: [10, 100] }] },
};
local.profileName = 'personal';

const { tabHandle, resolveTab, addHandles } = await import('./src/handles.js');
const get = p => tabHandle({ waitUntil: 'none', ...p });

// Names: case-folded; a letter first, then up to 39 of a-z 0-9 _ . -
for (const bad of ['1abc', '', ' ', 'ab cd', 'a'.repeat(41), 'x/y', null]) {
  assert.match((await get({ name: bad, url: 'https://a.example/' })).error, /^bad handle name/, String(bad));
  assert.match((await resolveTab({ name: bad })).error, /^bad handle name/, String(bad));
}
// A new handle needs a url or a match
assert.match((await get({ name: 'stmt' })).error, /no tab handle 'stmt' yet: give url .* or match/);
assert.match((await get({ name: 'stmt', url: 'not a url' })).error, /bad url/);
console.log('PASS names and arguments');

// Open: nothing matches, so the url opens in the background, in the group (made, titled, colored); the match is
// host+path of the url
tabs = [tab(1, 'https://news.example/'), tab(2, 'https://bank.example.com/login')];
let r = await get({ name: 'Stmt', url: 'https://bank.example.com/statements?year=2026#top', group: 'agent' });
assert.deepStrictEqual(r, { tab_id: 100, name: 'stmt', how: 'opened', url: 'https://bank.example.com/statements?year=2026#top', title: 'T100', group: 'agent', ready: 'complete' });
assert.deepStrictEqual(calls.find(c => c[0] === 'create')[1], { url: 'https://bank.example.com/statements?year=2026#top', active: false, windowId: 1 });
assert.deepStrictEqual(calls.find(c => c[0] === 'groupUpdate'), ['groupUpdate', 1, { title: 'agent', color: 'blue' }]);
assert.strictEqual(local.tabHandles.stmt.match, 'bank.example.com/statements');
// Bound: the same tab, nothing opened
calls.length = 0;
r = await get({ name: 'stmt' });
assert.deepStrictEqual([r.tab_id, r.how, calls.length], [100, 'bound', 0]);
assert.deepStrictEqual(await resolveTab({ name: 'STMT' }), { tabId: 100, how: 'bound' });
// A second handle opened into "agent" joins the same group
r = await get({ name: 'cards', url: 'https://bank.example.com/cards', group: 'agent' });
assert.deepStrictEqual([r.how, r.group, groups.length, tabs.find(t => t.id === r.tab_id).groupId], ['opened', 'agent', 1, 1]);
// wait_until=load: loads, then settles
r = await tabHandle({ name: 'loads', url: 'https://bank.example.com/loads' });
assert(r.how === 'opened' && r.ready === 'complete' && typeof r.settled_ms === 'number' && r.painted === false, JSON.stringify(r));
// Still loading when timeout_ms ran out: the same loading flag and warning as navigate's
r = await tabHandle({ name: 'slowpoke', url: 'https://slow.example/', timeoutMs: 1000 });
assert.deepStrictEqual([r.how, r.ready, r.loading, r.warning], ['opened', 'loading', true,
  'the page was still loading after 1s; read it again before relying on it'], JSON.stringify(r));
await tabHandle({ op: 'forget', name: 'slowpoke' });
console.log('PASS open in the background with group; bound; group reused by title; load + settle; still loading');

// Find by match (a glob too): an open tab, nothing opened; several matches: the most recently used, and how many
tabs.push(tab(3, 'https://mail.example.com/inbox', { lastAccessed: 5 }), tab(4, 'https://mail.example.com/u/1', { lastAccessed: 9 }));
calls.length = 0;
r = await get({ name: 'mail', match: 'MAIL.example.com/*' });
assert.deepStrictEqual([r.tab_id, r.how, r.matches, calls.length], [4, 'found', 2, 0], JSON.stringify(r));
// ... preferring tabs in the handle's group over more recent ones
tabs.push(tab(5, 'https://docs.example.com/a', { lastAccessed: 1, groupId: 1 }), tab(6, 'https://docs.example.com/b', { lastAccessed: 50 }));
r = await get({ name: 'docs', match: 'docs.example.com', group: 'agent' });
assert.deepStrictEqual([r.tab_id, r.how, r.group, r.matches], [5, 'found', 'agent', 2]);
r = await get({ name: 'docs2', match: 'docs.example.com' });
assert.strictEqual(r.tab_id, 6);
// open=false, or no url: an error, nothing opened
assert.match((await get({ name: 'none', match: 'nowhere.example', url: 'https://nowhere.example/', open: false })).error, /no open tab matches handle 'none' \(match "nowhere.example"\); open=false/);
assert.match((await get({ name: 'none', match: 'nowhere.example' })).error, /give url to open one/);
assert.ok(!calls.some(c => c[0] === 'create'));
console.log('PASS find by match (glob), most recent, group preferred, open=false');

// Name a tab by id; a missing id is an error
r = await get({ name: 'pick', tabId: 2 });
assert.deepStrictEqual([r.tab_id, r.how, local.tabHandles.pick.match], [2, 'named', 'bank.example.com/login']);
assert.match((await get({ name: 'pick2', tabId: 999 })).error, /tab 999 not found/);
// The user navigated a bound tab away: returned as it is, with a warning, not navigated back
tabs.find(t => t.id === 2).url = 'https://elsewhere.example/';
r = await get({ name: 'pick' });
assert.deepStrictEqual([r.tab_id, r.how], [2, 'bound']);
assert.match(r.warning, /no longer matches "bank.example.com\/login" \(it is at https:\/\/elsewhere.example\/\); returned as it is/);
console.log('PASS name by tab id; a bound tab navigated away warns');


// Tab events: navigations of a bound tab update its last URL; a replaced tab takes its handles along. The listeners
// await only the stubs' promises: they have all settled once the event loop gets to an immediate
const drained = () => new Promise(res => setImmediate(res));
on.updated(100, { url: 'https://bank.example.com/statements?year=2025' });
await drained();
assert.strictEqual(local.tabHandles.stmt.lastUrl, 'https://bank.example.com/statements?year=2025');
on.updated(1, { url: 'https://news.example/2' }); // not bound: storage untouched
tabs.find(t => t.id === 100).url = 'https://bank.example.com/statements?year=2025';
tabs.find(t => t.id === 2).id = 900;
on.replaced(900, 2);
await drained();
assert.deepStrictEqual(await resolveTab({ name: 'pick' }), { tabId: 900, how: 'bound' });
// getTabs rows get the handle bound to each tab
const rows = await addHandles([{ id: 100 }, { id: 900 }, { id: 1 }]);
assert.deepStrictEqual(rows.map(x => x.handle), ['stmt', 'pick', null]);
console.log('PASS tab events (url, replaced) and the getTabs handle column');

// Browser restart: a new session (storage.session cleared), every tab renumbered, same URLs. Tab 100 is now another
// page: the old binding is not trusted; the tab is found again at its last URL
delete session.bootId;
const old = new Map(tabs.map(t => [t.id, t.url]));
tabs = tabs.map(t => ({ ...t, id: t.id + 1000 }));
tabs.push(tab(100, 'https://unrelated.example/'));
r = await resolveTab({ name: 'stmt' });
assert.deepStrictEqual(r, { tabId: 1100, how: 'found' });
assert.strictEqual(old.get(100), tabs.find(t => t.id === 1100).url);
assert.deepStrictEqual(await resolveTab({ name: 'stmt' }), { tabId: 1100, how: 'bound' }, 'a find re-binds');
r = await get({ name: 'mail' });
assert.deepStrictEqual([r.tab_id, r.how], [1004, 'found']);
assert.deepStrictEqual((await addHandles([{ id: 100 }])).map(x => x.handle), [null], 'the reused id carries no handle');
console.log('PASS restart: renumbered tabs found again by last URL, a reused id not trusted');

// A closed tab: resolving says so, with how to reopen it; resolving never opens a tab; browser_tab reopens it
tabs = tabs.filter(t => t.id !== 1100);
on.removed(1100);
await drained();
calls.length = 0;
r = await resolveTab({ name: 'stmt' });
assert.strictEqual(r.error, "tab handle 'stmt' has no open tab (last at https://bank.example.com/statements?year=2025). Reopen it: browser_tab name=stmt");
assert.deepStrictEqual([r.handle.name, r.handle.match], ['stmt', 'bank.example.com/statements']);
assert.strictEqual(calls.length, 0);
r = await resolveTab({ name: 'nope' });
assert.match(r.error, /^no tab handle 'nope' in profile personal\. Handles: cards, docs, docs2, loads, mail, pick, stmt\. Create it: browser_tab name=nope url=<URL>$/);
assert.strictEqual(r.handle, null);
r = await get({ name: 'stmt' });
assert.deepStrictEqual([r.how, r.url], ['opened', 'https://bank.example.com/statements?year=2026#top']);
console.log('PASS closed tab: hint, never opened by resolving; unknown name lists the handles; browser_tab reopens');

// list and forget (the tab stays open)
let list = (await tabHandle({ op: 'list' })).handles;
const stmt = list.find(h => h.name === 'stmt');
assert.deepStrictEqual([stmt.open, stmt.tab_id, stmt.match, stmt.group], [true, r.tab_id, 'bank.example.com/statements', 'agent']);
assert.match(stmt.updated, /^\d{4}-\d\d-\d\dT/);
assert.deepStrictEqual(await tabHandle({ op: 'forget', name: 'stmt' }), { name: 'stmt', forgotten: true });
assert.deepStrictEqual(await tabHandle({ op: 'forget', name: 'stmt' }), { name: 'stmt', forgotten: false });
assert.ok(tabs.some(t => t.id === r.tab_id));
assert.match((await resolveTab({ name: 'stmt' })).error, /no tab handle 'stmt'/);
console.log('PASS list and forget');

// At most 100 handles: the least recently updated go first
const before = Object.keys(local.tabHandles).length;
for (let i = 0; i < 105; i++) await get({ name: `h${i}`, tabId: 1001 });
const names = Object.keys(local.tabHandles);
assert.strictEqual(names.length, 100);
assert.strictEqual(before, 6);
assert.ok(names.includes('h104') && names.includes('h5') && !names.includes('h4') && !names.includes('docs'), names.join(' '));
console.log('PASS 100-handle cap evicts the least recently updated');

// A new url re-points the handle: its old tab (still open) no longer counts unless it matches the new url; the same
// url with another query string keeps the bound tab
r = await get({ name: 'work', url: 'https://a.example/dashboard' });
const workA = r.tab_id;
r = await get({ name: 'work', url: 'https://b.example/inbox' });
assert.deepStrictEqual([r.how, r.url, r.tab_id !== workA, r.warning], ['opened', 'https://b.example/inbox', true, undefined], JSON.stringify(r));
assert.deepStrictEqual([local.tabHandles.work.match, local.tabHandles.work.lastUrl], ['b.example/inbox', 'https://b.example/inbox']);
assert.ok(tabs.some(t => t.id === workA), 'the old tab stays open');
const workB = r.tab_id;
r = await get({ name: 'work', url: 'https://b.example/inbox?folder=2' });
assert.deepStrictEqual([r.how, r.tab_id], ['bound', workB], JSON.stringify(r));
console.log('PASS a new url re-points the handle; another query string keeps its tab');

// A match of the handle's own (not its url's default) that already covers the new url is kept, with its tab; a
// default match follows the new url, also from a site's root to one of its pages
r = await get({ name: 'repo', url: 'https://github.com/org/repo/pulls', match: 'github.com/org/repo*' });
const repoTab = r.tab_id;
tabs.find(t => t.id === repoTab).url = 'https://github.com/org/repo/issues';
r = await get({ name: 'repo', url: 'https://github.com/org/repo/issues?q=bug' });
assert.deepStrictEqual([r.how, r.tab_id, local.tabHandles.repo.match], ['bound', repoTab, 'github.com/org/repo*'], JSON.stringify(r));
r = await get({ name: 'site', url: 'https://site.example/' });
const home = r.tab_id;
r = await get({ name: 'site', url: 'https://site.example/settings' });
assert.deepStrictEqual([r.how, r.tab_id !== home, local.tabHandles.site.match], ['opened', true, 'site.example/settings'], JSON.stringify(r));
console.log('PASS a custom match that covers the new url is kept; a default one is re-pointed');

// The default match drops a trailing slash: a url ending in "/" finds the open page without it
tabs.push(tab(7, 'https://wiki.example/guide'));
calls.length = 0;
r = await get({ name: 'guide', url: 'https://wiki.example/guide/' });
assert.deepStrictEqual([r.how, r.tab_id, local.tabHandles.guide.match, calls.length], ['found', 7, 'wiki.example/guide', 0], JSON.stringify(r));
console.log('PASS a default match without its trailing slash');

console.log('handles OK');
process.exit(0); // tracking.js (imported through tabs.js) keeps a persist timer
