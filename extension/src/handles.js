// --- Named tab handles (browser_tab): a name an agent gives a tab, which finds the tab again after the browser
// restarts and renumbers its tabs ---
// Handles live in chrome.storage.local (per profile; at most 100, the least recently updated evicted). A handle's tab id
// counts only in the browser session that bound it: the session's boot id (util.js sessionBootId) changes when the
// browser restarts (and when the extension reloads or updates), so an id from before a restart, which may now be
// another tab, is never trusted; the tab is found again by the handle's last URL, then its match. Resolving a name
// for another tool never opens a tab; browser_tab opens one, always in the background
import { clampNumber, stillLoading, serialQueue, sessionBootId as bootId } from './util.js';
import { openTabs, joinGroupByTitle } from './tabs.js';
import { waitLoaded } from './observe.js';

const KEY = 'tabHandles';
const MAX_HANDLES = 100;
// A letter first, so mcp-call can't turn the name into a number (a tab id)
const NAME_RE = /^[a-z][a-z0-9_.-]{0,39}$/;
// A newly opened tab's load and settle (wait_until=load), like navigate's
const OPEN_TIMEOUT_MS = 15000;
const OPEN_TIMEOUT_MAX_MS = 60000;

const urlOf = t => t.url || t.pendingUrl || '';
const normName = n => String(n ?? '').trim().toLowerCase();
const badName = n => `bad handle name ${JSON.stringify(n ?? '')}: a letter first, then up to 39 of a-z 0-9 _ . - (case doesn't matter)`;

// The default match: host and path of the URL, no query or hash ("bank.example.com/statements")
function defaultMatch(url) {
  try {
    const u = new URL(url);
    return (u.host + u.pathname).replace(/\/$/, '') || null;
  } catch {
    return null;
  }
}

// match: a URL substring, case-insensitive, where * stands for any run of characters
function globMatcher(match) {
  const re = new RegExp(String(match).toLowerCase().split('*').map(s => s.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('.*'));
  return url => re.test(String(url || '').toLowerCase());
}

// Tab ids bound in this browser session, so the frequent onUpdated events skip storage for every other tab
let bound = new Set();
const boundIn = (all, boot) => new Set(Object.values(all).filter(h => h.tabId != null && h.boot === boot).map(h => h.tabId));

// Read-modify-writes one at a time: concurrent binds and the tab events would drop each other's changes. A read waits
// in the same queue, so it sees every write queued before it
const queue = serialQueue();
function update(fn) {
  return queue(async () => {
    const { [KEY]: all = {} } = await chrome.storage.local.get(KEY);
    const out = await fn(all);
    await chrome.storage.local.set({ [KEY]: all });
    bound = boundIn(all, await bootId());
    return out;
  });
}
function readAll() {
  return queue(async () => {
    const { [KEY]: all = {} } = await chrome.storage.local.get(KEY);
    return all;
  });
}

// Point name at tab (fields: url, match, group, color), dropping the least recently updated past MAX_HANDLES
function bind(name, tab, boot, fields) {
  return update(all => {
    const lastUrl = urlOf(tab) || all[name]?.lastUrl || fields.url || null;
    all[name] = { ...all[name], ...fields, name, tabId: tab.id, boot, lastUrl, updated: Date.now() };
    const names = Object.keys(all);
    if (names.length > MAX_HANDLES) {
      names.sort((a, b) => all[a].updated - all[b].updated);
      for (const n of names.slice(0, names.length - MAX_HANDLES)) delete all[n];
    }
  });
}

// The tab a handle points at among tabs, without opening one: its bound tab when that still exists and was bound in
// this browser session (how 'bound'); else an open tab at its last URL, then any tab its match finds, preferring tabs
// in its group, then the most recently used (how 'found', matches: how many matched). null when none. strict (a new
// url re-pointed the handle): the bound tab and the last URL count only while they still fit the match
async function locate(h, boot, tabs, { strict = false } = {}) {
  const test = h.match ? globMatcher(h.match) : null;
  const fits = url => !strict || !test || test(url);
  if (h.tabId != null && h.boot === boot) {
    const t = tabs.find(x => x.id === h.tabId);
    if (t && fits(urlOf(t))) return { tab: t, how: 'bound', matches: 1 };
  }
  const exact = h.lastUrl && fits(h.lastUrl) ? tabs.filter(t => urlOf(t) === h.lastUrl) : [];
  const found = exact.length ? exact : test ? tabs.filter(t => test(urlOf(t))) : [];
  if (!found.length) return null;
  const inGroup = h.group ? new Set((await chrome.tabGroups.query({ title: h.group })).map(g => g.id)) : new Set();
  const rank = t => (inGroup.has(t.groupId) ? 1 : 0);
  const [tab] = [...found].sort((a, b) => rank(b) - rank(a) || (b.lastAccessed || 0) - (a.lastAccessed || 0));
  return { tab, how: 'found', matches: found.length };
}

const groupTitle = async t => (t.groupId != null && t.groupId !== -1
  ? (await chrome.tabGroups.get(t.groupId).catch(() => null))?.title ?? null : null);

async function answer(name, tab, how, extra = {}) {
  return {
    tab_id: tab.id, name, how, url: urlOf(tab), title: tab.title || '', group: await groupTitle(tab),
    ready: tab.status === 'complete' ? 'complete' : 'loading', ...extra,
  };
}

// The profile as browser_list_profiles names it: the popup's name for it, else its id
async function profileLabel() {
  const { profileName, profileId } = await chrome.storage.local.get(['profileName', 'profileId']);
  return profileName || profileId || 'this profile';
}

// browser_tab. p.op: 'get' (default: find or open, see getHandle), 'list', 'forget' (the tab stays open)
export async function tabHandle(p = {}) {
  const op = p.op || 'get';
  if (op === 'list') return listHandles();
  const name = normName(p.name);
  if (!NAME_RE.test(name)) return { error: badName(p.name) };
  if (op === 'forget') return { name, forgotten: await update(all => { const had = name in all; delete all[name]; return had; }) };
  if (op !== 'get') return { error: `unknown op ${JSON.stringify(op)} (get, list, forget)` };
  return getHandle(name, p);
}

// Find the handle's tab (locate) or open p.url in the background (unless open=false), and bind the name to it; with
// tabId, name that tab instead. url, match, group and color given now are kept for next time
async function getHandle(name, p) {
  if (p.url != null && !defaultMatch(p.url)) return { error: `bad url ${JSON.stringify(p.url)}: give an absolute URL` };
  const [boot, all] = await Promise.all([bootId(), readAll()]);
  const h = all[name];
  const url = p.url ?? h?.url ?? null;
  // A new url re-points the handle: the match comes from it (the old match would keep finding the old tab). Not when the
  // handle has a match of its own (not its url's default) that already covers the new url: that one is kept
  const custom = !!h?.match && h.match !== defaultMatch(h.url);
  const repointed = !!h && p.url != null && p.url !== h.url && !(custom && globMatcher(h.match)(p.url));
  const match = p.match || (repointed ? defaultMatch(p.url) : h?.match) || defaultMatch(url);
  const fields = { url, match, group: p.group ?? h?.group ?? null, color: p.color ?? h?.color ?? 'blue' };
  if (p.tabId != null) {
    const tab = await chrome.tabs.get(p.tabId).catch(() => null);
    if (!tab) return { error: `tab ${p.tabId} not found (closed?); find it with browser_get_tabs_ext` };
    await bind(name, tab, boot, { ...fields, match: p.match || h?.match || defaultMatch(urlOf(tab)) });
    return answer(name, tab, 'named');
  }
  if (!h && !fields.match) return { error: `no tab handle '${name}' yet: give url (opened when no tab matches it) or match` };
  const found = await locate({ ...h, ...fields }, boot, await chrome.tabs.query({}), { strict: repointed });
  if (found) {
    await bind(name, found.tab, boot, fields);
    const strayed = found.how === 'bound' && fields.match && !globMatcher(fields.match)(urlOf(found.tab));
    return answer(name, found.tab, found.how, {
      ...(found.matches > 1 ? { matches: found.matches } : {}),
      ...(strayed ? {
        warning: `the tab no longer matches "${fields.match}" (it is at ${urlOf(found.tab).slice(0, 120)}); `
          + 'returned as it is, not navigated back',
      } : {}),
    });
  }
  if (!url || p.open === false) {
    const why = !url ? 'give url to open one' : 'open=false, so none was opened';
    return { error: `no open tab matches handle '${name}' (match "${fields.match}"${h?.lastUrl ? `, last at ${h.lastUrl}` : ''}); ${why}` };
  }
  return openHandle(name, p, boot, fields);
}

async function openHandle(name, p, boot, fields) {
  const opened = await openTabs([fields.url], false, { waitUntil: 'none' });
  if (opened.error) return { error: opened.error };
  const tabId = opened.tabIds[0];
  // A nicety: the tab is open and named whether or not it could be grouped
  if (fields.group) {
    await joinGroupByTitle(tabId, opened.tabs[0].windowId, fields.group, fields.color)
      .catch(e => console.warn('handle group failed:', e?.message));
  }
  await bind(name, { id: tabId, url: fields.url }, boot, fields);
  let extra = {};
  if (p.waitUntil !== 'none') {
    const timeoutMs = clampNumber(p.timeoutMs, 1000, OPEN_TIMEOUT_MAX_MS, OPEN_TIMEOUT_MS);
    const w = await waitLoaded(tabId, { timeoutMs, paint: p.paint });
    extra = w.loaded ? { settled_ms: w.settled_ms, painted: w.painted } : stillLoading(timeoutMs);
  }
  const tab = await chrome.tabs.get(tabId).catch(() => null);
  if (!tab) return { error: `the tab opened for handle '${name}' closed right away` };
  // The URL it ended up at (after redirects) is what finds it again after a restart
  await update(all => { if (all[name]?.tabId === tabId && urlOf(tab)) all[name].lastUrl = urlOf(tab); });
  return answer(name, tab, 'opened', extra);
}

async function listHandles() {
  const [boot, all, tabs] = await Promise.all([bootId(), readAll(), chrome.tabs.query({})]);
  const handles = [];
  for (const h of Object.values(all).sort((a, b) => a.name.localeCompare(b.name))) {
    const found = await locate(h, boot, tabs);
    handles.push({
      name: h.name, tab_id: found ? found.tab.id : null, open: !!found, url: found ? urlOf(found.tab) : h.lastUrl || h.url || null,
      match: h.match || null, group: h.group || null, updated: new Date(h.updated).toISOString(),
    });
  }
  return { handles };
}

// A handle name from another tool's tab_id, to the tab's id: { tabId, how } (bound or found, a find re-binds), or
// { error, handle } when there is no such handle (handle: null) or no open tab for it. Never opens a tab
export async function resolveTab(p = {}) {
  const name = normName(p.name);
  if (!NAME_RE.test(name)) return { error: badName(p.name), handle: null };
  const [boot, all] = await Promise.all([bootId(), readAll()]);
  const h = all[name];
  if (!h) {
    const names = Object.keys(all).sort();
    return {
      error: `no tab handle '${name}' in profile ${await profileLabel()}. Handles: ${names.join(', ') || 'none'}. `
        + `Create it: browser_tab name=${name} url=<URL>`,
      handle: null,
    };
  }
  const found = await locate(h, boot, await chrome.tabs.query({}));
  if (!found) {
    return {
      error: `tab handle '${name}' has no open tab (last at ${h.lastUrl || h.url || h.match}). Reopen it: browser_tab name=${name}`,
      handle: { name, lastUrl: h.lastUrl || null, url: h.url || null, match: h.match || null, group: h.group || null },
    };
  }
  if (found.how === 'found') await bind(name, found.tab, boot, {});
  return { tabId: found.tab.id, how: found.how };
}

// getTabs rows with the handle bound to each tab (handle: its name, or null). Handles that can't be read leave the
// rows as they are, with handle null: listing tabs must not fail on them
export async function addHandles(rows) {
  let byTab = new Map();
  try {
    const [boot, all] = await Promise.all([bootId(), readAll()]);
    byTab = new Map(Object.values(all).filter(h => h.tabId != null && h.boot === boot).map(h => [h.tabId, h.name]));
  } catch (e) {
    console.warn('tab handles unreadable:', e?.message);
  }
  return rows.map(r => ({ ...r, handle: byTab.get(r.id) ?? null }));
}

// Tab events keep bound handles right: a tab the browser replaced (prerender, discard) takes its handles along; a
// closed tab leaves them with only their last URL; a bound tab's navigations update that last URL (what finds the
// tab after a restart). Only handles bound in this browser session: an older id may be another tab now
function onBoundTab(tabId, fn) {
  if (!bound.has(tabId)) return;
  update(async all => {
    const boot = await bootId();
    for (const h of Object.values(all)) if (h.tabId === tabId && h.boot === boot) fn(h);
  }).catch(e => console.warn('tab handle update failed:', e?.message));
}
chrome.tabs.onReplaced.addListener((added, removed) => onBoundTab(removed, h => { h.tabId = added; }));
chrome.tabs.onRemoved.addListener(tabId => onBoundTab(tabId, h => { h.tabId = null; }));
chrome.tabs.onUpdated.addListener((tabId, info) => { if (info.url) onBoundTab(tabId, h => { h.lastUrl = info.url; }); });
// Worker start: the bound set from storage (every write keeps it current after that)
Promise.all([bootId(), readAll()])
  .then(([boot, all]) => { bound = boundIn(all, boot); }, e => console.warn('tab handles unreadable:', e?.message));
