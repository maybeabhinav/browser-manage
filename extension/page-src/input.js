// In-page functions behind browser_action's input (actions.js) and download's text target (download.js)
import { CLICKABLE, DIALOG_SEL, deepActive, isEditable, normText, pick, shadowRoots } from './lib/dom.js';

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
  const dx = p.deltaX || 0, dy = p.deltaY ?? 600;
  const el = p.selector ? pick(p.selector) : (p.x != null ? document.elementFromPoint(p.x, p.y) : document.activeElement);
  if (p.action === 'scroll') {
    if (p.selector && el) { el.scrollBy(dx, dy); return 'ok'; }
    const se = document.scrollingElement, before = se.scrollTop;
    se.scrollBy(dx, dy);
    if (se.scrollTop !== before || !dy) return 'ok';
    // App-shell pages (Grafana, GCP console) scroll an inner container, not the window: use the largest scrollable box
    const box = [...document.querySelectorAll('*')]
      .filter(e => e.scrollHeight > e.clientHeight + 10 && /(auto|scroll)/.test(getComputedStyle(e).overflowY))
      .sort((a, b) => b.clientWidth * b.clientHeight - a.clientWidth * a.clientHeight)[0];
    // Page fits the viewport: a no-op, same as a wheel event would be
    if (box) box.scrollBy(dx, dy);
    return 'ok';
  }
  if (!el) return 'no element';
  // No target (activeElement is <body>) or a point over nothing: a click there does nothing, so say so instead of ok
  if (p.action === 'click' && (el === document.body || el === document.documentElement) && !/^\s*(body|html)\s*$/i.test(p.selector || '')) {
    return `nothing clickable there: the click would land on <${el.tagName.toLowerCase()}> `
      + '(pass a selector, ref, text or x/y on the element itself)';
  }
  if (p.action === 'focus') { el.focus?.(); return 'ok'; }
  if (p.action === 'click') {
    el.scrollIntoView({block:'center'});
    // The sequence a mouse sends, not a bare click(): widgets that act on press never see click() alone
    // (react-select opens its menu on mousedown). Untrusted, but React and most libraries don't check
    const r = el.getBoundingClientRect();
    const base = {
      bubbles: true, cancelable: true, composed: true, view: window, clientX: r.x + r.width / 2, clientY: r.y + r.height / 2, button: 0,
    };
    const fire = (type, buttons) => el.dispatchEvent(type.startsWith('pointer')
      ? new PointerEvent(type, { ...base, buttons, pointerType: 'mouse', isPrimary: true, pointerId: 1 })
      : new MouseEvent(type, { ...base, buttons }));
    fire('pointerover', 0); fire('mouseover', 0); fire('pointerdown', 1); fire('mousedown', 1);
    el.focus?.();
    fire('pointerup', 0); fire('mouseup', 0);
    el.click(); if (p.double) el.dispatchEvent(new MouseEvent('dblclick', {bubbles:true}));
    // Which element took the click, so a caller can tell when a selector matched something else
    const tid = el.getAttribute('data-testid');
    const inDialog = el.closest(DIALOG_SEL) ? ' (in dialog)' : '';
    return { ok: true, hit: el.tagName.toLowerCase() + (el.id ? '#' + el.id : '') + (tid ? `[data-testid="${tid}"]` : '') + inDialog };
  }
  if (p.action === 'type') {
    el.focus?.();
    // clear=true: what the field holds is selected first, so the text replaces it (the CDP path sends Cmd/Ctrl+A)
    if (p.clear) {
      if (el.isContentEditable) document.execCommand('selectAll');
      else el.select?.();
    }
    return document.execCommand('insertText', false, p.text) ? 'ok' : 'insertText failed';
  }
  if (p.action === 'key') {
    const o = { key: p.key, code: p.key, bubbles: true, cancelable: true };
    const go = el.dispatchEvent(new KeyboardEvent('keydown', o)); el.dispatchEvent(new KeyboardEvent('keyup', o));
    if (go && p.key === 'Enter' && el.form) el.form.requestSubmit();
    return 'ok';
  }
  return 'unsupported';
}

// click text=...: the element a user means by that visible text, i.e. the nearest clickable ancestor of the best
// match (Angular/React put the handler on a div around a <p>), marked with the calling click's own attribute `mark`
// (so concurrent text clicks never touch each other's marks, even on one element) for the normal selector path to
// click; unmarkText removes it afterwards. textContent, not innerText: a background tab that never painted can
// report empty innerText
export function markByText(text, mark) {
  const want = normText(text);
  if (!want) return { error: 'text is empty' };
  const shown = e => !e.closest('[hidden],[aria-hidden=true]') && (!e.checkVisibility || e.checkVisibility({ visibilityProperty: true }));
  const label = e => normText([e.getAttribute('aria-label'), e.getAttribute('title'), e.tagName === 'INPUT' ? e.value : '']
    .filter(Boolean).join(' '));
  // An element's cleaned text, or null once it passes 200 chars. Read node by node so it stops there: this runs for
  // every text node holding the first word, and a big ancestor's whole textContent costs its whole subtree
  const MAX_TEXT = 200;
  const shortText = e => {
    const w = document.createTreeWalker(e, NodeFilter.SHOW_TEXT);
    let s = '';
    for (let n; (n = w.nextNode());) {
      s += n.data.replace(/\s+/g, ' ');
      if (s.length > MAX_TEXT && normText(s).length > MAX_TEXT) return null;
    }
    return normText(s);
  };
  // Text nodes holding the first word, climbed (a few levels, short texts only) to the element whose whole text
  // has the wanted text: "View <b>Statement</b>" splits across nodes. Labels (aria-label, title, button value) too.
  // Depth-first through shadow roots (not shadowRoots()'s breadth-first order): the order decides which match is clicked
  const first = want.split(' ')[0];
  const exact = [], partial = [];
  const add = (e, t) => { if (t === want) exact.push(e); else if (t.includes(want)) partial.push(e); };
  const scan = root => {
    const w = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    for (let n; (n = w.nextNode());) {
      if (!n.textContent.toLowerCase().includes(first)) continue;
      let e = n.parentElement;
      for (let up = 0; e && up < 4 && !/^(SCRIPT|STYLE|NOSCRIPT|TEMPLATE|BODY|HTML)$/.test(e.tagName); up++, e = e.parentElement) {
        const t = shortText(e);
        if (t === null) break;
        if (t.includes(want)) { add(e, t); break; }
      }
    }
    for (const e of root.querySelectorAll('[aria-label],[title],input[value]')) add(e, label(e));
    for (const e of root.querySelectorAll('*')) if (e.shadowRoot) scan(e.shadowRoot);
  };
  scan(document);
  const found = exact.length ? exact : partial;
  if (!found.length) return { error: `no element with text "${text}"` };
  const clickableOf = e => {
    const c = e.closest(CLICKABLE);
    if (c) return c;
    // div/span "buttons": the outermost ancestor with a pointer cursor (the handler sits on it)
    let best = null;
    for (let x = e; x && x !== document.body; x = x.parentElement) if (getComputedStyle(x).cursor === 'pointer') best = x;
    return best || e;
  };
  const targets = [...new Set(found.map(clickableOf))];
  const target = targets.find(shown) || targets[0];
  target.setAttribute(mark, '');
  return { selector: `[${mark}]`, matches: targets.length };
}

// Remove a text click's mark, wherever it sits (it can be inside a shadow root, where the click found it)
export function unmarkText(mark) {
  for (const root of shadowRoots()) for (const e of root.querySelectorAll(`[${mark}]`)) e.removeAttribute(mark);
}

// Center of the element matching sel (open shadow roots included) after scrolling it into view, or null if absent
export function selectorCenter(sel) {
  const e = pick(sel);
  if (!e) return null;
  e.scrollIntoView({block:'center'});
  const r = e.getBoundingClientRect();
  const x = r.x + r.width / 2, y = r.y + r.height / 2;
  // What a real click at that point would hit (through open shadow roots): the caller refuses to click when it's
  // something else covering the target, or nothing because the target is off-screen
  let top = document.elementFromPoint(x, y);
  while (top && top.shadowRoot) { const inner = top.shadowRoot.elementFromPoint(x, y); if (!inner || inner === top) break; top = inner; }
  const name = n => n.tagName.toLowerCase() + (n.getAttribute('data-testid') ? `[data-testid="${n.getAttribute('data-testid')}"]` : '')
    + ((n.innerText || '').trim() ? ` "${n.innerText.trim().slice(0, 30)}"` : '');
  return {x, y, onTop: !!top && (top === e || e.contains(top)), top: top ? name(top) : 'nothing (off-screen)'};
}

// What a real click at x,y will hit in this tab's own layout (the hidden-tab click's `hit`): tag, data-testid and
// the start of its text
export function describePoint(x, y) {
  const e = document.elementFromPoint(x, y);
  if (!e) return null;
  const t = (e.innerText || e.getAttribute('aria-label') || '').trim().slice(0, 40), tid = e.getAttribute('data-testid');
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
  for (let e = a; e; e = e.parentElement) if (e.isContentEditable) root = e;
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
