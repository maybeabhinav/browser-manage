// domAction's units: the DOM-level (synthetic event) form of each input sub-action, one helper each
import { DIALOG_SEL, pick } from './dom.js';

// domAction's element: the selector's best match, else the element at x,y, else the focused one
export const domTarget = p => {
  if (p.selector) return pick(p.selector);
  return p.x != null ? document.elementFromPoint(p.x, p.y) : document.activeElement;
};

// scroll: the element (selector), else the window, else the page's largest scrollable box
export const domScroll = (p, el) => {
  const dx = p.deltaX || 0, dy = p.deltaY ?? 600;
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
};

// No target (activeElement is <body>) or a point over nothing: a click there does nothing, so say so instead of ok
// (null: the click has a target, or the caller aimed at body/html on purpose)
export const missedClick = (p, el) => {
  if (p.action !== 'click' || (el !== document.body && el !== document.documentElement)) return null;
  if (/^\s*(body|html)\s*$/i.test(p.selector || '')) return null;
  return `nothing clickable there: the click would land on <${el.tagName.toLowerCase()}> `
    + '(pass a selector, ref, text or x/y on the element itself)';
};

// Which element took a click, so a caller can tell when a selector matched something else
export const clickedName = el => {
  const tid = el.getAttribute('data-testid');
  const inDialog = el.closest(DIALOG_SEL) ? ' (in dialog)' : '';
  return el.tagName.toLowerCase() + (el.id ? '#' + el.id : '') + (tid ? `[data-testid="${tid}"]` : '') + inDialog;
};

// click: the sequence a mouse sends, not a bare click(): widgets that act on press never see click() alone
// (react-select opens its menu on mousedown). Untrusted, but React and most libraries don't check
export const domClick = (el, double) => {
  el.scrollIntoView({block:'center'});
  const r = el.getBoundingClientRect();
  const base = {
    bubbles: true, cancelable: true, composed: true, view: window, clientX: r.x + r.width / 2,
    clientY: r.y + r.height / 2, button: 0,
  };
  const fire = (type, buttons) => el.dispatchEvent(type.startsWith('pointer')
    ? new PointerEvent(type, { ...base, buttons, pointerType: 'mouse', isPrimary: true, pointerId: 1 })
    : new MouseEvent(type, { ...base, buttons }));
  fire('pointerover', 0); fire('mouseover', 0); fire('pointerdown', 1); fire('mousedown', 1);
  el.focus?.();
  fire('pointerup', 0); fire('mouseup', 0);
  el.click(); if (double) el.dispatchEvent(new MouseEvent('dblclick', {bubbles:true}));
  return { ok: true, hit: clickedName(el) };
};

// type: insertText into the focused element
export const domType = (el, p) => {
  el.focus?.();
  // clear=true: what the field holds is selected first, so the text replaces it (the CDP path sends Cmd/Ctrl+A)
  if (p.clear) {
    if (el.isContentEditable) document.execCommand('selectAll');
    else el.select?.();
  }
  return document.execCommand('insertText', false, p.text) ? 'ok' : 'insertText failed';
};

// A key chord's modifier names (core/keys.js MODIFIER_BITS), as the KeyboardEvent flag each sets
export const KEY_MODIFIERS = {
  alt: 'altKey', option: 'altKey', control: 'ctrlKey', ctrl: 'ctrlKey', meta: 'metaKey', cmd: 'metaKey',
  command: 'metaKey', shift: 'shiftKey',
};
// A bare modifier pressed on its own ("Shift"): the key and code of its left key, by its flag
export const MODIFIER_KEYS = {
  altKey: ['Alt', 'AltLeft'], ctrlKey: ['Control', 'ControlLeft'], metaKey: ['Meta', 'MetaLeft'],
  shiftKey: ['Shift', 'ShiftLeft'],
};
// Common short names for keys, as the DOM key values events need
export const KEY_ALIASES = { Esc: 'Escape', Space: ' ', Spacebar: ' ', Del: 'Delete', Return: 'Enter' };
// US-layout punctuation: character -> [code, the character Shift gives on that key]
export const PUNCT_KEYS = {
  '-': ['Minus', '_'], '=': ['Equal', '+'], '[': ['BracketLeft', '{'], ']': ['BracketRight', '}'],
  '\\': ['Backslash', '|'], ';': ['Semicolon', ':'], "'": ['Quote', '"'], ',': ['Comma', '<'], '.': ['Period', '>'],
  '/': ['Slash', '?'], '`': ['Backquote', '~'],
};

// A printable character's US-layout code and whether it takes Shift ([code, shift]), as core/keys.js charKey; null for
// one no key types
export const charKeyCode = ch => {
  if (/^[a-z]$/i.test(ch)) return [`Key${ch.toUpperCase()}`, ch !== ch.toLowerCase()];
  if (/^[0-9]$/.test(ch)) return [`Digit${ch}`, false];
  const shiftedDigit = ')!@#$%^&*('.indexOf(ch);
  if (shiftedDigit >= 0) return [`Digit${shiftedDigit}`, true];
  if (ch === ' ') return ['Space', false];
  for (const [base, [code, shifted]] of Object.entries(PUNCT_KEYS)) {
    if (ch === base || ch === shifted) return [code, ch === shifted];
  }
  return null;
};

// The modifier flags a chord's modifier names set ({ shiftKey: true, ... }), or { error } naming unknown ones in the
// CDP path's words (core/keys.js keyEvent); empty names are the "+" key itself
export const chordFlags = (parts, spec) => {
  const flagOf = x => (Object.hasOwn(KEY_MODIFIERS, x.toLowerCase()) ? KEY_MODIFIERS[x.toLowerCase()] : null);
  const bad = parts.filter(x => x && !flagOf(x));
  if (bad.length) {
    return { error: `unknown modifier ${bad.map(x => `"${x}"`).join(', ')} in key "${spec}": `
      + 'use Shift, Control (Ctrl), Alt (Option) or Meta (Cmd)' };
  }
  return { flags: Object.fromEntries(parts.filter(Boolean).map(x => [flagOf(x), true])) };
};

// A chord's key ({ key, code, own, shift }): a bare modifier's own key (own: its flag), a chord's capital letter as the
// letter key, else the named key (short names resolved); shift: a printable character that takes Shift
export const chordKey = (named, chord) => {
  const own = Object.hasOwn(KEY_MODIFIERS, named.toLowerCase()) ? KEY_MODIFIERS[named.toLowerCase()] : null;
  if (own) return { key: MODIFIER_KEYS[own][0], code: MODIFIER_KEYS[own][1], own, shift: false };
  const alias = Object.hasOwn(KEY_ALIASES, named) ? KEY_ALIASES[named] : named;
  const key = chord && /^[A-Z]$/.test(named) ? named.toLowerCase() : alias;
  const ch = key.length === 1 ? charKeyCode(key) : null;
  return { key, code: ch ? ch[0] : key, own: null, shift: !!(ch && ch[1]) };
};

// action=key's spec as DOM key event fields, parsed as core/keys.js keyEvent parses it: "Enter", "Shift+Tab",
// "Control+a" (everything before the last + is a modifier). { key, code, flags, own } (own: a bare modifier's flag,
// set on its keydown only, as a keyboard does), or { error } for an unknown modifier
export const keyChord = spec => {
  const parts = String(spec).split('+');
  const named = parts.pop() || '+';
  const { flags, error } = chordFlags(parts, spec);
  if (error) return { error };
  // A chord's capital letter names the letter key: "Control+A" is Ctrl+A (select all), not Ctrl+Shift+A. Shift
  // counts only when it's written out
  const k = chordKey(named, parts.some(Boolean) && !flags.shiftKey);
  return { key: k.key, code: k.code, flags: k.shift ? { ...flags, shiftKey: true } : flags, own: k.own };
};

// key: keydown + keyup with the chord's key, code and modifier flags (Shift+Tab is Tab with shiftKey, as CDP sends
// it); an unmodified Enter submits the element's form unless keydown was cancelled. No focus moves: these are
// synthetic events, which the browser doesn't act on (plain Tab never moved focus here either)
export const domKey = (el, spec) => {
  const k = keyChord(spec);
  if (k.error) return k.error;
  const o = { key: k.key, code: k.code, bubbles: true, cancelable: true, ...k.flags };
  const go = el.dispatchEvent(new KeyboardEvent('keydown', k.own ? { ...o, [k.own]: true } : o));
  el.dispatchEvent(new KeyboardEvent('keyup', o));
  if (go && k.key === 'Enter' && !Object.keys(k.flags).length && el.form) el.form.requestSubmit();
  return 'ok';
};

// The element at x,y, followed into open shadow roots
export const deepPoint = (x, y) => {
  let top = document.elementFromPoint(x, y);
  while (top && top.shadowRoot) {
    const inner = top.shadowRoot.elementFromPoint(x, y);
    if (!inner || inner === top) break;
    top = inner;
  }
  return top;
};

// An element as selectorCenter names what covers its target: tag, data-testid and the start of its text
export const topName = n => {
  const tid = n.getAttribute('data-testid');
  const text = (n.innerText || '').trim();
  return n.tagName.toLowerCase() + (tid ? `[data-testid="${tid}"]` : '') + (text ? ` "${text.slice(0, 30)}"` : '');
};
