// In-page functions behind browser_action's input (actions.js) and download's text target (download.js)
import { MAX_CLIMB, deepActive, isEditable, lineage, parentOf, pick, shadowRoots } from './lib/dom.js';
import { deepPoint, domClick, domKey, domScroll, domTarget, domType, missedClick, topName } from './lib/input.js';
import { normText, textClickTarget } from './lib/text.js';

// type's target: focus it and report whether it really holds focus and takes text (self-contained: runs in the page)
export function focusForTyping(sel) {
  const el = pick(sel);
  if (!el) return { found: false };
  el.focus?.();
  const a = deepActive();
  const editable = el.isContentEditable || (/^(INPUT|TEXTAREA)$/.test(el.tagName) && !el.readOnly && !el.disabled);
  const active = a ? a.tagName.toLowerCase() + (a.id ? '#' + a.id : '') : null;
  return { found: true, focused: a === el || el.contains(a), editable, active };
}

// DOM-level input (synthetic events), used where real CDP input can't run: click/scroll on hidden tabs (mouse input
// needs hit-testing on a frame, which background tabs never produce; keys and text go in as real CDP input there),
// every input action on tabs where the debugger is refused, and key's focus-by-selector step
export function domAction(p) {
  const el = domTarget(p);
  if (p.action === 'scroll') return domScroll(p, el);
  if (!el) return 'no element';
  const missed = missedClick(p, el);
  if (missed) return missed;
  if (p.action === 'focus') { el.focus?.(); return 'ok'; }
  if (p.action === 'click') return domClick(el, p.double);
  if (p.action === 'type') return domType(el, p);
  if (p.action === 'key') return domKey(el, p.key);
  return 'unsupported';
}

// click text=...: the element a user means by that visible text, i.e. the nearest clickable ancestor of the best
// match (Angular/React put the handler on a div around a <p>), marked with the calling click's own attribute `mark`
// (so concurrent text clicks never touch each other's marks, even on one element) for the normal selector path to
// click; unmarkText removes it afterwards. textContent, not innerText: a background tab that never painted can
// report empty innerText. The exact text wins over a longer one holding it, and a shown match over a hidden one
export function markByText(text, mark) {
  const want = normText(text);
  if (!want) return { error: 'text is empty' };
  const { target, matches } = textClickTarget(want);
  if (!target) return { error: `no element with text "${text}"` };
  target.setAttribute(mark, '');
  return { selector: `[${mark}]`, matches };
}

// Remove a text click's mark, wherever it sits (it can be inside a shadow root, where the click found it)
export function unmarkText(mark) {
  for (const root of shadowRoots()) for (const e of root.querySelectorAll(`[${mark}]`)) e.removeAttribute(mark);
}

// Center of the element matching sel (open shadow roots included) after scrolling it into view, or null if absent
export function selectorCenter(sel) {
  const e = pick(sel);
  if (!e) return null;
  // instant: under the page's scroll-behavior: smooth this would only start moving, and the point below would be where
  // e was before it
  e.scrollIntoView({block:'center', behavior: 'instant'});
  const r = e.getBoundingClientRect();
  const x = r.x + r.width / 2, y = r.y + r.height / 2;
  // What a real click at that point would hit (through open shadow roots): the caller refuses to click when it's
  // something else covering the target, or nothing because the target is off-screen
  const top = deepPoint(x, y);
  // Across open shadow roots (contains stops at one): a web component's own content on top is the component on top
  // (or slotted into it: a component's inner button shows its host's own children)
  const onTop = lineage(top).some(n => n === e || lineage(n.assignedSlot).includes(e));
  return {x, y, onTop, top: top ? topName(top) : 'nothing (off-screen)'};
}

// What a real click at x,y will hit in this tab's own layout (the hidden-tab click's `hit`): tag, data-testid and
// the start of its text
export function describePoint(x, y) {
  const e = document.elementFromPoint(x, y);
  if (!e) return null;
  const t = (e.innerText || e.getAttribute('aria-label') || '').trim().slice(0, 40);
  const tid = e.getAttribute('data-testid');
  return e.tagName.toLowerCase() + (tid ? '[data-testid="' + tid + '"]' : '') + (t ? ' "' + t + '"' : '');
}

// Whether the focused element (followed into open shadow roots) takes text: type's check before it types
export function activeEditable() {
  return isEditable(deepActive());
}

// Marks the editor that typing starts in (data-bm-typing on the outermost contenteditable holding the focus, else on
// the focused element); false when nothing has focus
export function markEditor() {
  document.querySelectorAll('[data-bm-typing]').forEach(e => e.removeAttribute('data-bm-typing'));
  const a = deepActive();
  if (!a) return false;
  let root = a;
  for (let e = a, up = 0; e && up < MAX_CLIMB; e = parentOf(e), up++) if (e.isContentEditable) root = e;
  root.setAttribute('data-bm-typing', '1');
  return true;
}

// Whether focus is still in the marked editor, or on any other editable field
export function inEditor() {
  const a = deepActive();
  const root = document.querySelector('[data-bm-typing]');
  if (root && a && (root === a || root.contains(a))) return true;
  return isEditable(a);
}

// Removes markEditor's mark
export function clearEditorMark() {
  document.querySelectorAll('[data-bm-typing]').forEach(e => e.removeAttribute('data-bm-typing'));
}

// Counts trusted input events reaching the page (the listener is installed once), so type can tell when its text went
// nowhere: resets the count to 0
export function resetInputCounter() {
  if (!window.__bmInputs) {
    window.__bmInputs = { n: 0 };
    addEventListener('input', e => { if (e.isTrusted) window.__bmInputs.n++; }, true);
  }
  window.__bmInputs.n = 0;
  return 0;
}

// The count since resetInputCounter, or -1 when it never ran in this page
export function inputCount() {
  return window.__bmInputs ? window.__bmInputs.n : -1;
}

// back/forward through the page's own history (chrome.tabs.goBack/goForward skip entries the user never interacted
// with): n = -1 or 1; false when there is nothing to go to
export function historyGo(n) {
  return (n < 0 ? navigation.canGoBack : navigation.canGoForward) ? (history.go(n), true) : false;
}
