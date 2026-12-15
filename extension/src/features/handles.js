// @ts-check
// Named tab handles (browser_tab): a name an agent gives a tab, which finds the tab again after the browser restarts
// and renumbers its tabs. Handles live in storage (per profile; at most MAX_HANDLES, the least recently updated
// evicted: HD4). A handle's tab id counts only in the browser session that bound it: the session's boot id
// (platform/store.js bootId) changes when the browser restarts (and when the extension reloads or updates), so an id
// from before a restart, which may now be another tab, is never trusted; the tab is found again by the handle's last
// URL, then its match (HD1). Resolving a name for another tool never opens a tab; browser_tab opens one, always in the
// background.
import { LIMITS, MAX_HANDLES, RULES } from '../gen/contract.js';
import { serialByKey } from '../core/async.js';
import { fail, isFailure, messageOf } from '../core/errors.js';
import { clampTo } from '../core/numbers.js';
import { STORAGE_KEYS } from '../core/storage-keys.js';
import { currentUrl } from '../core/urls.js';
import { bootId, key, keys } from '../platform/store.js';
import {
  createTab, getGroup, getTab, getWindows, groupTabs, queryGroups, queryTabs, onTabEvent, updateGroup,
} from '../platform/tabs.js';
import { stillLoading } from '../services/navigation.js';
import { waitLoaded } from '../services/paint.js';

/** @typedef {Record<string, any>} Handle */
/** @typedef {import('../gen/contract.js').TabHandlePayload} TabHandlePayload */
/** @typedef {import('../gen/contract.js').ResolveTabPayload} ResolveTabPayload */
/** @typedef {Record<string, Handle>} Handles */
/** @typedef {{ url: string | null, match: string | null, group: string | null, color: string }} Fields */
/** @typedef {{ id?: number, url?: string, pendingUrl?: string, title?: string, status?: string, groupId?: number,
 *   lastAccessed?: number, windowId?: number }} TabLike */

const NAME_RE = new RegExp(RULES.handleName.pattern);
// How much of a strayed tab's url its warning quotes
const URL_QUOTE = 120;

const store = key('tabHandles', { fallback: {} });
const profile = keys([STORAGE_KEYS.profileName, STORAGE_KEYS.profileId]);

/** @param {TabLike} t */
const urlOf = t => currentUrl(t);
/** @param {unknown} n */
const normName = n => String(n ?? '').trim().toLowerCase();
/** @param {unknown} n */
const badName = n => `bad handle name ${JSON.stringify(n ?? '')}: a letter first, then up to 39 of a-z 0-9 _ . - `
  + "(case doesn't matter)";

/**
 * The default match: host and path of the URL, no query or hash, no trailing slash (HD2:
 * "bank.example.com/statements").
 * @param {unknown} url
 */
function defaultMatch(url) {
  try {
    const u = new URL(String(url));
    return (u.host + u.pathname).replace(/\/$/, '') || null;
  } catch {
    // swallow: not a URL has no match
    return null;
  }
}

/**
 * match: a URL substring, case-insensitive, where * stands for any run of characters. Matched part by part, each found
 * after the one before (the leftmost find leaves the most room for the rest): linear in the URL's length, where the
 * regex `.*a.*a.*…` it replaces backtracked polynomially in the number of stars on a long URL.
 * @param {unknown} match
 */
function globMatcher(match) {
  const parts = String(match).toLowerCase().split('*');
  return (/** @type {unknown} */ url) => {
    const s = String(url || '').toLowerCase();
    let at = 0;
    for (const part of parts) {
      const i = s.indexOf(part, at);
      if (i < 0) return false;
      at = i + part.length;
    }
    return true;
  };
}

// Tab ids bound in this browser session, so the frequent onUpdated events skip storage for every other tab
/** @type {Set<number>} */
let bound = new Set();
const perName = serialByKey();
/**
 * @param {Handles} all
 * @param {string} boot
 */
const boundIn = (all, boot) => new Set(Object.values(all).filter(h => h.tabId != null && h.boot === boot)
  .map(h => h.tabId));

/**
 * Read-modify-write of every handle (the key's queue: concurrent binds and the tab events can't drop each other's
 * changes); fn changes `all` in place. Resolves fn's answer.
 * @template T
 * @param {(all: Handles) => T | Promise<T>} fn
 * @returns {Promise<T>}
 */
async function update(fn) {
  /** @type {T | undefined} */
  let out;
  const all = await store.update(async (/** @type {Handles} */ draft) => { out = await fn(draft); });
  bound = boundIn(all, await bootId());
  return /** @type {T} */ (out);
}

/** @returns {Promise<Handles>} */
const readAll = () => store.get();

/**
 * The handle named name, or undefined: an own key only (a valid name like `constructor` is no Object.prototype member)
 * @param {Handles} all
 * @param {string} name
 * @returns {Handle | undefined}
 */
const handleOf = (all, name) => (Object.hasOwn(all, name) ? all[name] : undefined);

/**
 * Point name at tab (fields: url, match, group, color), dropping the least recently updated past MAX_HANDLES.
 * @param {string} name
 * @param {TabLike} tab
 * @param {string} boot
 * @param {Partial<Fields>} fields
 */
function bind(name, tab, boot, fields) {
  return update(all => {
    const h = handleOf(all, name);
    const lastUrl = urlOf(tab) || h?.lastUrl || fields.url || null;
    all[name] = { ...h, ...fields, name, tabId: tab.id, boot, lastUrl, updated: Date.now() };
    const names = Object.keys(all);
    if (names.length > MAX_HANDLES) {
      names.sort((a, b) => all[a].updated - all[b].updated);
      for (const n of names.slice(0, names.length - MAX_HANDLES)) delete all[n];
    }
  });
}

/**
 * The tab a handle points at among tabs, without opening one: its bound tab when that still exists and was bound in
 * this browser session (how 'bound'); else an open tab at its last URL, then any tab its match finds, preferring tabs
 * in its group, then the most recently used (how 'found', matches: how many matched). null when none. strict (a new
 * url re-pointed the handle): the bound tab and the last URL count only while they still fit the match.
 * @param {Handle} h
 * @param {string} boot
 * @param {TabLike[]} tabs
 * @param {{ strict?: boolean }} [opts]
 */
async function locate(h, boot, tabs, { strict = false } = {}) {
  const test = h.match ? globMatcher(h.match) : null;
  const fits = (/** @type {string} */ url) => !strict || !test || test(url);
  const t = h.tabId != null && h.boot === boot ? tabs.find(x => x.id === h.tabId) : undefined;
  if (t && fits(urlOf(t))) return { tab: t, how: 'bound', matches: 1 };
  const found = candidates(h, tabs, fits, test);
  if (!found.length) return null;
  return { tab: await preferred(h, found), how: 'found', matches: found.length };
}

/**
 * The tabs a handle could mean: those at its last URL (when it still fits), else those its match finds.
 * @param {Handle} h
 * @param {TabLike[]} tabs
 * @param {(url: string) => boolean} fits
 * @param {((url: unknown) => boolean) | null} test
 */
function candidates(h, tabs, fits, test) {
  const exact = h.lastUrl && fits(h.lastUrl) ? tabs.filter(x => urlOf(x) === h.lastUrl) : [];
  if (exact.length) return exact;
  return test ? tabs.filter(x => test(urlOf(x))) : [];
}

/**
 * The tab to take among several that fit a handle: one in its group first, then the most recently used.
 * @param {Handle} h
 * @param {TabLike[]} found
 */
async function preferred(h, found) {
  const inGroup = h.group ? new Set((await queryGroups({ title: h.group })).map(g => g.id)) : new Set();
  const rank = (/** @type {TabLike} */ t) => (inGroup.has(t.groupId) ? 1 : 0);
  return [...found].sort((a, b) => rank(b) - rank(a) || (b.lastAccessed || 0) - (a.lastAccessed || 0))[0];
}

/** @param {TabLike} t */
const groupTitle = async t => (t.groupId != null && t.groupId !== -1
  ? (await getGroup(t.groupId))?.title ?? null : null);

/**
 * browser_tab's answer for a tab.
 * @param {string} name
 * @param {TabLike} tab
 * @param {string} how
 * @param {Record<string, unknown>} [extra]
 */
async function answer(name, tab, how, extra = {}) {
  return {
    tab_id: tab.id, name, how, url: urlOf(tab), title: tab.title || '', group: await groupTitle(tab),
    ready: tab.status === 'complete' ? 'complete' : 'loading', ...extra,
  };
}

/** The profile as browser_list_profiles names it: the popup's name for it, else its id. */
async function profileLabel() {
  const { profileName, profileId } = await profile.get();
  return profileName || profileId || 'this profile';
}

/**
 * tabHandle (browser_tab). op: 'get' (default: find or open, see getHandle), 'list', 'forget' (the tab stays open).
 * @param {TabHandlePayload} p
 */
export async function tabHandle(p) {
  const op = p.op || 'get';
  if (op === 'list') return listHandles();
  const name = normName(p.name);
  if (!NAME_RE.test(name)) return fail(badName(p.name));
  if (op === 'forget') {
    const forgotten = await update(all => {
      const had = Object.hasOwn(all, name);
      delete all[name];
      return had;
    });
    return { name, forgotten };
  }
  if (op !== 'get') return fail(`unknown op ${JSON.stringify(op)} (get, list, forget)`);
  // Two gets for a new name at once would both open a tab: one name's gets run one after another
  return perName(name, () => getHandle(name, p));
}

/**
 * Whether a get re-points the handle: a new url does (the old match would keep finding the old tab), unless the handle
 * has a match of its own (not its url's default) that already covers the new url: that one is kept (HD3).
 * @param {Handle | undefined} h
 * @param {TabHandlePayload} p
 */
function isRepointed(h, p) {
  if (!h || p.url == null || p.url === h.url) return false;
  const custom = !!h.match && h.match !== defaultMatch(h.url);
  return !(custom && globMatcher(h.match)(p.url));
}

/**
 * The fields a get keeps for next time: what it gave, else the handle's; a re-pointed handle's match from the new url.
 * @param {Handle} h the handle ({} for a new one)
 * @param {TabHandlePayload} p
 * @param {boolean} repointed
 * @returns {Fields}
 */
function fieldsFor(h, p, repointed) {
  const url = p.url ?? h.url ?? null;
  const match = p.match || (repointed ? defaultMatch(p.url) : h.match) || defaultMatch(url);
  return { url, match, group: p.group ?? h.group ?? null, color: p.color ?? h.color ?? 'blue' };
}

/**
 * Find the handle's tab (locate) or open its url in the background (unless open=false), and bind the name to it; with
 * tabId, name that tab instead.
 * @param {string} name
 * @param {TabHandlePayload} p
 */
async function getHandle(name, p) {
  if (p.url != null && !defaultMatch(p.url)) return fail(`bad url ${JSON.stringify(p.url)}: give an absolute URL`);
  const [boot, all] = await Promise.all([bootId(), readAll()]);
  const h = handleOf(all, name);
  const repointed = isRepointed(h, p);
  const fields = fieldsFor(h ?? {}, p, repointed);
  if (p.tabId != null) return nameTab(name, p.tabId, p, h, boot, fields);
  if (!h && !fields.match) {
    return fail(`no tab handle '${name}' yet: give url (opened when no tab matches it) or match`);
  }
  const found = await locate({ ...h, ...fields }, boot, await queryTabs({}), { strict: repointed });
  if (found) return foundAnswer(name, found, boot, fields);
  if (!fields.url || p.open === false) return noTab(name, h, fields);
  return openHandle(name, p, boot, fields);
}

/**
 * No open tab matches the handle, and none is opened: no url to open, or open=false.
 * @param {string} name
 * @param {Handle | undefined} h
 * @param {Fields} fields
 */
function noTab(name, h, fields) {
  const why = !fields.url ? 'give url to open one' : 'open=false, so none was opened';
  const last = h?.lastUrl ? `, last at ${h.lastUrl}` : '';
  return fail(`no open tab matches handle '${name}' (match "${fields.match}"${last}); ${why}`);
}

/**
 * browser_tab tabId=N: the name goes to that tab.
 * @param {string} name
 * @param {number} tabId p.tabId
 * @param {TabHandlePayload} p
 * @param {Handle | undefined} h
 * @param {string} boot
 * @param {Fields} fields
 */
async function nameTab(name, tabId, p, h, boot, fields) {
  const tab = await getTab(tabId);
  if (!tab) return fail(`tab ${tabId} not found (closed?); find it with browser_get_tabs_ext`);
  await bind(name, tab, boot, { ...fields, match: p.match || h?.match || defaultMatch(urlOf(tab)) });
  return answer(name, tab, 'named');
}

/**
 * A handle found its tab: bound again, and the answer (a bound tab that strayed from the match says so).
 * @param {string} name
 * @param {{ tab: TabLike, how: string, matches: number }} found
 * @param {string} boot
 * @param {Fields} fields
 */
async function foundAnswer(name, found, boot, fields) {
  await bind(name, found.tab, boot, fields);
  const strayed = found.how === 'bound' && fields.match && !globMatcher(fields.match)(urlOf(found.tab));
  return answer(name, found.tab, found.how, {
    ...(found.matches > 1 ? { matches: found.matches } : {}),
    ...(strayed ? {
      warning: `the tab no longer matches "${fields.match}" (it is at ${urlOf(found.tab).slice(0, URL_QUOTE)}); `
        + 'returned as it is, not navigated back',
    } : {}),
  });
}

/**
 * Open url in the background in the focused normal window (else any normal one): { tabId, windowId }, or a Failure.
 * @param {string} url
 */
async function openBackground(url) {
  const windows = await getWindows({ windowTypes: ['normal'] });
  const win = windows.find(w => w.focused) || windows[0];
  try {
    const tab = await createTab({ url, windowId: win?.id });
    return { tabId: /** @type {number} */ (tab.id), windowId: tab.windowId };
  } catch (e) {
    return fail(`no tab opened: ${url}: ${messageOf(e) || String(e)}`);
  }
}

/**
 * Put a tab in the group titled `title` in its window, made (with color) when there is none: reused by title, so the
 * tabs browser_tab opens into "agent" share one group.
 * @param {number} tabId
 * @param {number} windowId
 * @param {string} title
 * @param {string} color
 */
async function joinGroupByTitle(tabId, windowId, title, color) {
  const [g] = await queryGroups({ title, windowId });
  if (g) {
    await groupTabs({ groupId: g.id, tabIds: [tabId] });
    return;
  }
  const groupId = await groupTabs({ tabIds: [tabId], createProperties: { windowId } });
  await updateGroup(groupId, { title, color: /** @type {any} */ (color) });
}

/**
 * No tab for the handle: open its url (grouped when it has a group), bind it, wait for its load unless
 * wait_until=none, and keep the URL it ended up at (after redirects: what finds it again after a restart).
 * @param {string} name
 * @param {TabHandlePayload} p
 * @param {string} boot
 * @param {Fields} fields
 */
async function openHandle(name, p, boot, fields) {
  const url = /** @type {string} */ (fields.url);
  const opened = await openBackground(url);
  if (isFailure(opened)) return opened;
  const { tabId } = opened;
  // A nicety: the tab is open and named whether or not it could be grouped
  if (fields.group) {
    await joinGroupByTitle(tabId, opened.windowId, fields.group, fields.color)
      .catch(e => console.warn('handle group failed:', messageOf(e)));
  }
  await bind(name, { id: tabId, url }, boot, fields);
  const extra = p.waitUntil !== 'none' ? await loadOpened(tabId, p) : {};
  const tab = await getTab(tabId);
  if (!tab) return fail(`the tab opened for handle '${name}' closed right away`);
  await update(all => {
    const h = handleOf(all, name);
    if (h?.tabId === tabId && urlOf(tab)) h.lastUrl = urlOf(tab);
  });
  return answer(name, tab, 'opened', extra);
}

/**
 * A newly opened tab's load and settle (wait_until=load), like navigate's: its settle keys, or the still-loading ones.
 * @param {number} tabId
 * @param {TabHandlePayload} p
 */
async function loadOpened(tabId, p) {
  const timeoutMs = clampTo(p.timeoutMs, LIMITS.HANDLE_TIMEOUT_MS);
  /** @type {Record<string, any>} */
  const w = await waitLoaded(tabId, { timeoutMs, paint: p.paint });
  return w.loaded ? { settled_ms: w.settled_ms, painted: w.painted } : stillLoading(timeoutMs);
}

async function listHandles() {
  const [boot, all, tabs] = await Promise.all([bootId(), readAll(), queryTabs({})]);
  const handles = [];
  for (const h of Object.values(all).sort((a, b) => a.name.localeCompare(b.name))) {
    const found = await locate(h, boot, tabs);
    handles.push({
      name: h.name, tab_id: found ? found.tab.id : null, open: !!found,
      url: found ? urlOf(found.tab) : h.lastUrl || h.url || null,
      match: h.match || null, group: h.group || null, updated: new Date(h.updated).toISOString(),
    });
  }
  return { handles };
}

/**
 * resolveTab: a handle name from another tool's tab_id, to the tab's id: { tabId, how } (bound or found; a find
 * re-binds), or a failure with `handle` (null when there is no such handle). Never opens a tab.
 * @param {ResolveTabPayload} p
 */
export async function resolveTab(p) {
  const name = normName(p.name);
  if (!NAME_RE.test(name)) return fail(badName(p.name), { handle: null });
  const [boot, all] = await Promise.all([bootId(), readAll()]);
  const h = handleOf(all, name);
  if (!h) return unknownHandle(name, all);
  const found = await locate(h, boot, await queryTabs({}));
  if (!found) return closedHandle(name, h);
  if (found.how === 'found') await bind(name, found.tab, boot, {});
  return { tabId: found.tab.id, how: found.how };
}

/**
 * resolveTab's failure for a name no handle has: the handles there are, and how to make this one.
 * @param {string} name
 * @param {Handles} all
 */
async function unknownHandle(name, all) {
  const names = Object.keys(all).sort();
  return fail(`no tab handle '${name}' in profile ${await profileLabel()}. Handles: ${names.join(', ') || 'none'}. `
    + `Create it: browser_tab name=${name} url=<URL>`, { handle: null });
}

/**
 * resolveTab's failure for a handle with no open tab: where it was, and how to reopen it.
 * @param {string} name
 * @param {Handle} h
 */
function closedHandle(name, h) {
  const handle = {
    name, lastUrl: h.lastUrl || null, url: h.url || null, match: h.match || null, group: h.group || null,
  };
  return fail(`tab handle '${name}' has no open tab (last at ${h.lastUrl || h.url || h.match}). `
    + `Reopen it: browser_tab name=${name}`, { handle });
}

/**
 * getTabs' rows with the handle bound to each tab (handle: its name, or null). Handles that can't be read leave the
 * rows as they are, with handle null: listing tabs must not fail on them.
 * @param {Record<string, any>[]} rows
 */
export async function addHandles(rows) {
  /** @type {Map<number, string>} */
  let byTab = new Map();
  try {
    const [boot, all] = await Promise.all([bootId(), readAll()]);
    byTab = new Map(Object.values(all).filter(h => h.tabId != null && h.boot === boot).map(h => [h.tabId, h.name]));
  } catch (e) {
    // swallow: logged; the rows go out with handle null
    console.warn('tab handles unreadable:', messageOf(e));
  }
  return rows.map(r => ({ ...r, handle: byTab.get(r.id) ?? null }));
}

/**
 * Tab events keep bound handles right: fn changes each handle bound to tabId in this browser session (an older id may
 * be another tab now).
 * @param {number} tabId
 * @param {(h: Handle) => void} fn
 */
function onBoundTab(tabId, fn) {
  // After the startup read: the event that wakes the worker arrives before it
  boundReady.then(() => {
    if (!bound.has(tabId)) return;
    update(async all => {
      const boot = await bootId();
      for (const h of Object.values(all)) if (h.tabId === tabId && h.boot === boot) fn(h);
    }).catch(e => console.warn('tab handle update failed:', messageOf(e)));
  });
}
// A tab the browser replaced (prerender, discard) takes its handles along; a closed tab leaves them with only their
// last URL; a bound tab's navigations update that last URL (what finds the tab after a restart)
onTabEvent('replaced', (/** @type {number} */ added, /** @type {number} */ removed) =>
  onBoundTab(removed, h => { h.tabId = added; }));
onTabEvent('removed', (/** @type {number} */ tabId) => onBoundTab(tabId, h => { h.tabId = null; }));
onTabEvent('updated', (/** @type {number} */ tabId, /** @type {{ url?: string }} */ info) => {
  if (info.url) onBoundTab(tabId, h => { h.lastUrl = info.url; });
});
// Worker start: the bound set from storage (every write keeps it current after that)
const boundReady = Promise.all([bootId(), readAll()])
  .then(([boot, all]) => { bound = boundIn(all, boot); }, e => console.warn('tab handles unreadable:', messageOf(e)));
