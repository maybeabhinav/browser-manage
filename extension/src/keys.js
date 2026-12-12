// Keyboard tables and the key events real CDP input sends. Pure (no chrome.*), so keys.test.mjs runs it in node

export const KEY_CODES = {
  Enter: 13, Tab: 9, Escape: 27, Backspace: 8, Delete: 46, Insert: 45, ArrowUp: 38, ArrowDown: 40, ArrowLeft: 37, ArrowRight: 39,
  Home: 36, End: 35, PageUp: 33, PageDown: 34, ' ': 32,
  ...Object.fromEntries(Array.from({ length: 12 }, (_, i) => [`F${i + 1}`, 112 + i])) };
// Common short names for keys, as the DOM key values events need (an unknown name would send a key nothing handles)
const KEY_ALIASES = { Esc: 'Escape', Space: ' ', Spacebar: ' ', Del: 'Delete', Return: 'Enter' };
export const MODIFIER_BITS = { alt: 1, option: 1, control: 2, ctrl: 2, meta: 4, cmd: 4, command: 4, shift: 8 };
// A bare modifier pressed on its own (action=key "Shift"): the DOM key, code and key code of its left key, by any of its names
const ALT = { key: 'Alt', code: 'AltLeft', vk: 18 }, CONTROL = { key: 'Control', code: 'ControlLeft', vk: 17 };
const META = { key: 'Meta', code: 'MetaLeft', vk: 91 };
const MODIFIER_KEYS = { alt: ALT, option: ALT, control: CONTROL, ctrl: CONTROL, meta: META, cmd: META, command: META,
  shift: { key: 'Shift', code: 'ShiftLeft', vk: 16 } };
export const IS_MAC = /Mac/.test(globalThis.navigator?.userAgent || '');

// US-layout keystroke for a printable character: apps that react to keydown (Google Sheets opens a cell's editor
// on it) need key, code and keyCode like a real keyboard sends, not just text. Shifted chars carry Shift
const PUNCT = { '-': ['Minus', 189, '_'], '=': ['Equal', 187, '+'], '[': ['BracketLeft', 219, '{'], ']': ['BracketRight', 221, '}'],
  '\\': ['Backslash', 220, '|'], ';': ['Semicolon', 186, ':'], "'": ['Quote', 222, '"'], ',': ['Comma', 188, '<'],
  '.': ['Period', 190, '>'],
  '/': ['Slash', 191, '?'], '`': ['Backquote', 192, '~'] };
const DIGIT_SHIFTED = ')!@#$%^&*(';
export function charKey(ch) {
  if (/^[a-z]$/.test(ch)) return { key: ch, code: `Key${ch.toUpperCase()}`, vk: ch.toUpperCase().charCodeAt(0), shift: false };
  if (/^[A-Z]$/.test(ch)) return { key: ch, code: `Key${ch}`, vk: ch.charCodeAt(0), shift: true };
  if (/^[0-9]$/.test(ch)) return { key: ch, code: `Digit${ch}`, vk: ch.charCodeAt(0), shift: false };
  if (DIGIT_SHIFTED.includes(ch)) {
    const d = String(DIGIT_SHIFTED.indexOf(ch));
    return { key: ch, code: `Digit${d}`, vk: d.charCodeAt(0), shift: true };
  }
  if (ch === ' ') return { key: ' ', code: 'Space', vk: 32, shift: false };
  for (const [base, [code, vk, shifted]] of Object.entries(PUNCT)) {
    if (ch === base) return { key: ch, code, vk, shift: false };
    if (ch === shifted) return { key: ch, code, vk, shift: true };
  }
  return null;
}

// One typed character as key events: ev is shared by keyDown and keyUp, text goes on keyDown ("\n" is Enter and
// types "\r"). null for characters no key types (emoji, accents): those are inserted as text
export function charEvent(ch) {
  const k = ch === '\n' ? { key: 'Enter', code: 'Enter', vk: KEY_CODES.Enter, shift: false } : charKey(ch);
  if (!k) return null;
  const ev = {
    key: k.key, code: k.code, windowsVirtualKeyCode: k.vk, nativeVirtualKeyCode: k.vk, modifiers: k.shift ? MODIFIER_BITS.shift : 0,
  };
  return { ev, text: ch === '\n' ? '\r' : ch };
}

// Cmd/Ctrl+A (type clear=true): the select-all keystroke, without its editing command
export const selectAllEvent = (isMac = IS_MAC) =>
  ({ key: 'a', code: 'KeyA', windowsVirtualKeyCode: 65, nativeVirtualKeyCode: 65,
    modifiers: isMac ? MODIFIER_BITS.meta : MODIFIER_BITS.ctrl });

// Mac editing shortcuts only act when the key event names the editing command (the renderer doesn't map them)
const MAC_COMMANDS = { a: 'selectAll', c: 'copy', x: 'cut', v: 'paste', z: 'undo' };

// action=key: "Enter", "Shift+Tab", "Control+a" (everything before the last + is a modifier). base is shared by
// keyDown and keyUp; extra is keyDown-only (the text it types, the Mac editing command, a bare modifier's own bit)
export function keyEvent(spec, isMac = IS_MAC) {
  const parts = String(spec).split('+');
  const named = parts.pop() || '+';
  // A chord's capital letter names the letter key: "Control+A" is Ctrl+A (select all), not Ctrl+Shift+A. Shift
  // counts only when it's written out
  const chord = parts.some(Boolean) && !parts.some(x => x.toLowerCase() === 'shift');
  const mod = MODIFIER_KEYS[named.toLowerCase()];
  const key = mod ? mod.key : chord && /^[A-Z]$/.test(named) ? named.toLowerCase() : KEY_ALIASES[named] ?? named;
  // A misspelled modifier used to count as none, so "Ctl+a" typed a plain "a" (and fired single-key site shortcuts);
  // an unknown key name was sent as a key nothing handles and still reported ok
  const badMods = parts.filter(x => x && !(x.toLowerCase() in MODIFIER_BITS)); // empty parts: the "+" key itself
  if (badMods.length) {
    throw new Error(`unknown modifier ${badMods.map(x => `"${x}"`).join(', ')} in key "${spec}": `
      + 'use Shift, Control (Ctrl), Alt (Option) or Meta (Cmd)');
  }
  if (key.length > 1 && !(key in KEY_CODES) && !(key.toLowerCase() in MODIFIER_BITS)) {
    throw new Error(`unknown key "${named}": use one character or Enter, Tab, Escape, Backspace, Delete, Insert, `
      + 'ArrowUp/Down/Left/Right, Home, End, PageUp, PageDown, F1-F12, Space, or a bare modifier');
  }
  const ck = key.length === 1 ? charKey(key) : null;
  const vk = mod?.vk ?? KEY_CODES[key] ?? ck?.vk;
  const modifiers = parts.reduce((m, x) => m | (MODIFIER_BITS[x.toLowerCase()] || 0), 0) | (ck?.shift ? MODIFIER_BITS.shift : 0);
  const base = { key, code: mod?.code ?? ck?.code ?? key, modifiers, ...(vk ? { windowsVirtualKeyCode: vk, nativeVirtualKeyCode: vk } : {}) };
  // Enter types "\r" on a real keyboard (Sheets commits a cell on it); other named keys carry no text, and neither
  // does a Ctrl/Cmd chord. A bare modifier sets its own bit on its keydown (released again on its keyup), as a keyboard does
  const shortcut = modifiers & (MODIFIER_BITS.ctrl | MODIFIER_BITS.meta);
  const extra = key === 'Enter' ? { text: '\r', unmodifiedText: '\r' } : key.length === 1 && !shortcut ? { text: key }
    : mod ? { modifiers: modifiers | MODIFIER_BITS[named.toLowerCase()] } : {};
  const command = isMac && (modifiers & MODIFIER_BITS.meta) && MAC_COMMANDS[key.toLowerCase()];
  if (command) extra.commands = [command === 'undo' && (modifiers & MODIFIER_BITS.shift) ? 'redo' : command];
  return { base, extra };
}
