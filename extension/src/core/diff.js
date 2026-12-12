// @ts-check
// What changed between two page snapshots (browser_action's change report). Pure.

/**
 * @typedef {{
 *   url?: string, title?: string, failed?: string, dialogBlocked?: boolean, dialogs?: string[], notes?: string[],
 *   target?: Record<string, unknown> | null, focus?: string | null, elements?: number, text?: number,
 * }} Snapshot
 * @typedef {{ jsDialog?: { type: string, message?: string } | null, newTabs?: { tab_id: number, url?: string }[],
 *   closed?: boolean }} Extras
 */

// Report lists: at most 5 items of at most 80 chars; a text change is mentioned past 20 chars
const LIST_MAX = 5;
const ITEM_MAX = 80;
const TEXT_MIN = 20;

/** @param {string} s */
const cut = s => (s.length > ITEM_MAX ? s.slice(0, ITEM_MAX - 1) + '…' : s);
/** @param {string[]} xs */
const list = xs => xs.slice(0, LIST_MAX).map(cut);

/**
 * Items of a not in b, counted (a multiset difference): a heading shown twice and once gone is one gone.
 * @param {string[]} [a]
 * @param {string[]} [b]
 */
export function minus(a = [], b = []) {
  const left = new Map();
  for (const x of b) left.set(x, (left.get(x) || 0) + 1);
  return a.filter(x => {
    const n = left.get(x);
    if (!n) return true;
    left.set(x, n - 1);
    return false;
  });
}

/**
 * One property's change in the target phrase.
 * @param {string} k
 * @param {unknown} from
 * @param {unknown} to
 */
const phrase = (k, from, to) => (k === 'value_length' ? `value ${from ?? 0}→${to ?? 0} chars`
  : `${k} ${from ?? 'unset'}→${to ?? 'unset'}`);

/**
 * The target element's state change as one phrase ("aria-expanded false→true, value 0→6 chars"), or null.
 * @param {Record<string, unknown> | null | undefined} b
 * @param {Record<string, unknown> | null | undefined} a
 */
export function targetChange(b, a) {
  if (!b) return null;
  if (!a) return 'removed from the page';
  const parts = [];
  for (const k of new Set([...Object.keys(b), ...Object.keys(a)])) if (b[k] !== a[k]) parts.push(phrase(k, b[k], a[k]));
  return parts.length ? parts.join(', ') : null;
}

// What an earlier page counts as once the tab is on a new document: nothing was shown (and no target)
const FRESH = Object.freeze({ dialogs: [], notes: [] });

/**
 * What changed between two snapshots (pageState results, or { url, title, failed } where one failed), plus what was
 * heard during the action: extras.jsDialog { type, message }, extras.newTabs [{ tab_id, url }], extras.closed (the
 * tab is gone). After a navigation the old page's items went as a matter of course, so only what the new page shows
 * counts (and an old snapshot that failed doesn't matter). A change of the #fragment alone (an in-page anchor) is the
 * same document: its url change is reported, and the page is diffed as usual. Keys in this order: url, title,
 * dialog_opened, dialog_closed, js_dialog, appeared, disappeared, target, new_tabs, focus, elements, text, then
 * unknown (why the page couldn't be compared) or nothing.
 * @param {Snapshot | null | undefined} before
 * @param {Snapshot | null | undefined} after
 * @param {Extras} [extras]
 * @returns {Record<string, unknown>}
 */
export function diffState(before, after, extras = {}) {
  const b = before || {}, a = after || {};
  const newDoc = isNewDocument(b, a);
  const failed = extras.closed ? 'the tab closed during the action' : a.failed || (!newDoc && b.failed) || null;
  /** @type {Record<string, unknown>} */
  const ch = Object.assign({}, ...sections(b, a, extras, newDoc, !failed));
  if (failed) ch.unknown = failed;
  else if (!Object.keys(ch).length) ch.nothing = true;
  return ch;
}

/**
 * Whether the page after is another document: the url changed beyond its #fragment, or a JS dialog blocked the page
 * before (answering it: action=dialog), so what it shows after is reported as a new document's would be.
 * @param {Snapshot} b
 * @param {Snapshot} a
 */
function isNewDocument(b, a) {
  /** @param {string | undefined} url */
  const doc = url => String(url).split('#')[0];
  const moved = !!(b.url && a.url && b.url !== a.url);
  return (moved && doc(b.url) !== doc(a.url)) || !!b.dialogBlocked;
}

/**
 * The report's parts in key order; page parts only when both pages could be compared (page).
 * @param {Snapshot} b
 * @param {Snapshot} a
 * @param {Extras} extras
 * @param {boolean} newDoc
 * @param {boolean} page
 * @returns {(Record<string, unknown> | false)[]}
 */
function sections(b, a, extras, newDoc, page) {
  const prev = newDoc ? FRESH : b;
  return [
    urlTitle(b, a),
    page && minusPair(prev.dialogs, a.dialogs, 'dialog_opened', 'dialog_closed'),
    jsDialogPart(extras.jsDialog),
    page && minusPair(prev.notes, a.notes, 'appeared', 'disappeared'),
    page && targetPart(/** @type {Snapshot} */ (prev).target, a.target),
    newTabsPart(extras.newTabs),
    page && !newDoc && counts(b, a),
  ];
}

/**
 * @param {Snapshot} b
 * @param {Snapshot} a
 */
function urlTitle(b, a) {
  /** @type {Record<string, unknown>} */
  const out = {};
  if (b.url && a.url && b.url !== a.url) out.url = { from: b.url, to: a.url };
  if (b.title != null && a.title != null && b.title !== a.title) out.title = { from: b.title, to: a.title };
  return out;
}

/**
 * Items that came (in after, not before) and went, under these keys (multiset difference, lists cut).
 * @param {string[] | undefined} before
 * @param {string[] | undefined} after
 * @param {string} came
 * @param {string} went
 */
function minusPair(before, after, came, went) {
  const plus = minus(after, before), gone = minus(before, after);
  return { ...(plus.length ? { [came]: list(plus) } : {}), ...(gone.length ? { [went]: list(gone) } : {}) };
}

/**
 * @param {Record<string, unknown> | null | undefined} b
 * @param {Record<string, unknown> | null | undefined} a
 */
function targetPart(b, a) {
  const t = targetChange(b, a);
  return t ? { target: cut(t) } : {};
}

/** @param {Extras['jsDialog']} d */
const jsDialogPart = d => (d ? { js_dialog: { type: d.type, message: cut(String(d.message || '')) } } : {});

/** @param {Extras['newTabs']} tabs */
const newTabsPart = tabs => (tabs?.length
  ? { new_tabs: tabs.slice(0, LIST_MAX).map(t => ({ tab_id: t.tab_id, url: cut(t.url || '') })) } : {});

/** @param {number | undefined} v */
const n = v => v ?? 0;

/**
 * Focus, element count and text length, on the same document.
 * @param {Snapshot} b
 * @param {Snapshot} a
 */
function counts(b, a) {
  /** @type {Record<string, unknown>} */
  const out = {};
  if (a.focus && a.focus !== b.focus) out.focus = cut(a.focus);
  const de = n(a.elements) - n(b.elements), dt = n(a.text) - n(b.text);
  if (de) out.elements = de;
  if (Math.abs(dt) > TEXT_MIN) out.text = dt;
  return out;
}
