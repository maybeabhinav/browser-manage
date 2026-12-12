// @ts-check
// Keyboard tables and the key events real CDP input sends. Pure (no chrome.*), so node tests run it as it is.

/** @typedef {{ key: string, code: string, vk: number, shift: boolean }} CharKey */
/** @typedef {{ key: string, code: string, vk: number }} ModifierKey */

const FUNCTION_KEYS = 12;
const F1_VK = 112;
export const KEY_CODES = Object.freeze({
  Enter: 13, Tab: 9, Escape: 27, Backspace: 8, Delete: 46, Insert: 45, ArrowUp: 38, ArrowDown: 40, ArrowLeft: 37,
  ArrowRight: 39, Home: 36, End: 35, PageUp: 33, PageDown: 34, ' ': 32,
  ...Object.fromEntries(Array.from({ length: FUNCTION_KEYS }, (_, i) => [`F${i + 1}`, F1_VK + i])),
});
// Common short names for keys, as the DOM key values events need (an unknown name would send a key nothing handles)
const KEY_ALIASES = Object.freeze({ Esc: 'Escape', Space: ' ', Spacebar: ' ', Del: 'Delete', Return: 'Enter' });
export const MODIFIER_BITS = Object.freeze({
  alt: 1, option: 1, control: 2, ctrl: 2, meta: 4, cmd: 4, command: 4, shift: 8,
});
// A bare modifier pressed on its own (action=key "Shift"): the DOM key, code and key code of its left key, by any of
// its names
const ALT = { key: 'Alt', code: 'AltLeft', vk: 18 }, CONTROL = { key: 'Control', code: 'ControlLeft', vk: 17 };
const META = { key: 'Meta', code: 'MetaLeft', vk: 91 };
const MODIFIER_KEYS = Object.freeze({
  alt: ALT, option: ALT, control: CONTROL, ctrl: CONTROL, meta: META, cmd: META, command: META,
  shift: { key: 'Shift', code: 'ShiftLeft', vk: 16 },
});
export const IS_MAC = /Mac/.test(globalThis.navigator?.userAgent || '');

/**
 * An own entry of a table, or undefined (a key named "constructor" is not in any of them).
 * @template T
 * @param {Readonly<Record<string, T>>} table
 * @param {string} name
 * @returns {T | undefined}
 */
const lookup = (table, name) => (Object.hasOwn(table, name) ? table[name] : undefined);

// US-layout keystroke for a printable character: apps that react to keydown (Google Sheets opens a cell's editor
// on it) need key, code and keyCode like a real keyboard sends, not just text. Shifted chars carry Shift
const PUNCT = Object.freeze({
  '-': { code: 'Minus', vk: 189, shifted: '_' }, '=': { code: 'Equal', vk: 187, shifted: '+' },
  '[': { code: 'BracketLeft', vk: 219, shifted: '{' }, ']': { code: 'BracketRight', vk: 221, shifted: '}' },
  '\\': { code: 'Backslash', vk: 220, shifted: '|' }, ';': { code: 'Semicolon', vk: 186, shifted: ':' },
  "'": { code: 'Quote', vk: 222, shifted: '"' }, ',': { code: 'Comma', vk: 188, shifted: '<' },
  '.': { code: 'Period', vk: 190, shifted: '>' }, '/': { code: 'Slash', vk: 191, shifted: '?' },
  '`': { code: 'Backquote', vk: 192, shifted: '~' },
});
const DIGIT_SHIFTED = ')!@#$%^&*(';

/**
 * The key a printable character is typed with, or null when no US-layout key types it.
 * @param {string} ch
 * @returns {CharKey | null}
 */
export function charKey(ch) {
  if (/^[a-z]$/.test(ch)) {
    return { key: ch, code: `Key${ch.toUpperCase()}`, vk: ch.toUpperCase().charCodeAt(0), shift: false };
  }
  if (/^[A-Z]$/.test(ch)) return { key: ch, code: `Key${ch}`, vk: ch.charCodeAt(0), shift: true };
  if (/^[0-9]$/.test(ch)) return { key: ch, code: `Digit${ch}`, vk: ch.charCodeAt(0), shift: false };
  if (ch.length === 1 && DIGIT_SHIFTED.includes(ch)) {
    const d = String(DIGIT_SHIFTED.indexOf(ch));
    return { key: ch, code: `Digit${d}`, vk: d.charCodeAt(0), shift: true };
  }
  if (ch === ' ') return { key: ' ', code: 'Space', vk: KEY_CODES[' '], shift: false };
  for (const [base, { code, vk, shifted }] of Object.entries(PUNCT)) {
    if (ch === base || ch === shifted) return { key: ch, code, vk, shift: ch === shifted };
  }
  return null;
}

/**
 * One typed character as key events: ev is shared by keyDown and keyUp, text goes on keyDown ("\n" is Enter and
 * types "\r"). null for characters no key types (emoji, accents): those are inserted as text.
 * @param {string} ch
 */
export function charEvent(ch) {
  const k = ch === '\n' ? { key: 'Enter', code: 'Enter', vk: KEY_CODES.Enter, shift: false } : charKey(ch);
  if (!k) return null;
  const ev = {
    key: k.key, code: k.code, windowsVirtualKeyCode: k.vk, nativeVirtualKeyCode: k.vk,
    modifiers: k.shift ? MODIFIER_BITS.shift : 0,
  };
  return { ev, text: ch === '\n' ? '\r' : ch };
}

const A_VK = 65;
/**
 * Cmd/Ctrl+A (type clear=true): the select-all keystroke, without its editing command.
 * @param {boolean} [isMac]
 */
export const selectAllEvent = (isMac = IS_MAC) => ({
  key: 'a', code: 'KeyA', windowsVirtualKeyCode: A_VK, nativeVirtualKeyCode: A_VK,
  modifiers: isMac ? MODIFIER_BITS.meta : MODIFIER_BITS.ctrl,
});

// Mac editing shortcuts only act when the key event names the editing command (the renderer doesn't map them)
const MAC_COMMANDS = Object.freeze({ a: 'selectAll', c: 'copy', x: 'cut', v: 'paste', z: 'undo' });

/**
 * action=key: "Enter", "Shift+Tab", "Control+a" (everything before the last + is a modifier). base is shared by
 * keyDown and keyUp; extra is keyDown-only (the text it types, the Mac editing command, a bare modifier's own bit).
 * Throws on an unknown modifier or key name, before anything is sent.
 * @param {unknown} spec
 * @param {boolean} [isMac]
 */
export function keyEvent(spec, isMac = IS_MAC) {
  const parts = String(spec).split('+');
  const named = parts.pop() || '+';
  checkModifiers(parts, spec);
  const mod = lookup(MODIFIER_KEYS, named.toLowerCase());
  const key = keyName(named, parts, mod);
  checkKey(key, named);
  const ck = key.length === 1 ? charKey(key) : null;
  const modifiers = modifierBits(parts) | (ck && ck.shift ? MODIFIER_BITS.shift : 0);
  const base = baseFields(key, mod || ck, modifiers);
  const extra = extraFields(key, mod ? named.toLowerCase() : null, modifiers);
  const command = macCommand(key, modifiers, isMac);
  if (command) extra.commands = [command];
  return { base, extra };
}

/**
 * What keyDown and keyUp share: a bare modifier's or a character's own code and key code (own); named keys have
 * theirs in KEY_CODES.
 * @param {string} key
 * @param {{ code: string, vk: number } | null | undefined} own
 * @param {number} modifiers
 */
function baseFields(key, own, modifiers) {
  const vk = own ? own.vk : lookup(KEY_CODES, key);
  const codes = vk ? { windowsVirtualKeyCode: vk, nativeVirtualKeyCode: vk } : {};
  return { key, code: own ? own.code : key, modifiers, ...codes };
}

/**
 * The editing command a Mac Cmd chord needs spelled out (Cmd+Shift+Z is redo), or undefined.
 * @param {string} key
 * @param {number} modifiers
 * @param {boolean} isMac
 */
function macCommand(key, modifiers, isMac) {
  if (!isMac || !(modifiers & MODIFIER_BITS.meta)) return undefined;
  const command = lookup(MAC_COMMANDS, key.toLowerCase());
  return command === 'undo' && (modifiers & MODIFIER_BITS.shift) ? 'redo' : command;
}

/**
 * The key a spec's last part names. A chord's capital letter names the letter key: "Control+A" is Ctrl+A (select
 * all), not Ctrl+Shift+A. Shift counts only when it's written out.
 * @param {string} named
 * @param {string[]} parts
 * @param {ModifierKey | undefined} mod
 */
function keyName(named, parts, mod) {
  if (mod) return mod.key;
  const chord = parts.some(Boolean) && !parts.some(x => x.toLowerCase() === 'shift');
  if (chord && /^[A-Z]$/.test(named)) return named.toLowerCase();
  return lookup(KEY_ALIASES, named) ?? named;
}

/**
 * A misspelled modifier used to count as none, so "Ctl+a" typed a plain "a" (and fired single-key site shortcuts).
 * Empty parts are the "+" key itself.
 * @param {string[]} parts
 * @param {unknown} spec
 */
function checkModifiers(parts, spec) {
  const bad = parts.filter(x => x && lookup(MODIFIER_BITS, x.toLowerCase()) === undefined);
  if (!bad.length) return;
  throw new Error(`unknown modifier ${bad.map(x => `"${x}"`).join(', ')} in key "${String(spec)}": `
    + 'use Shift, Control (Ctrl), Alt (Option) or Meta (Cmd)');
}

/**
 * An unknown key name was sent as a key nothing handles and still reported ok.
 * @param {string} key
 * @param {string} named
 */
function checkKey(key, named) {
  const known = key.length === 1 || lookup(KEY_CODES, key) !== undefined
    || lookup(MODIFIER_BITS, key.toLowerCase()) !== undefined;
  if (known) return;
  throw new Error(`unknown key "${named}": use one character or Enter, Tab, Escape, Backspace, Delete, Insert, `
    + 'ArrowUp/Down/Left/Right, Home, End, PageUp, PageDown, F1-F12, Space, or a bare modifier');
}

/** @param {string[]} parts */
const modifierBits = parts => parts.reduce((m, x) => m | (lookup(MODIFIER_BITS, x.toLowerCase()) || 0), 0);

/**
 * Enter types "\r" on a real keyboard (Sheets commits a cell on it); other named keys carry no text, and neither does
 * a Ctrl/Cmd chord. A bare modifier sets its own bit on its keydown (released again on its keyup), as a keyboard does.
 * @param {string} key
 * @param {string | null} bareModifier the modifier's name when the key is one
 * @param {number} modifiers
 * @returns {Record<string, unknown>}
 */
function extraFields(key, bareModifier, modifiers) {
  const shortcut = modifiers & (MODIFIER_BITS.ctrl | MODIFIER_BITS.meta);
  if (key === 'Enter') return { text: '\r', unmodifiedText: '\r' };
  if (key.length === 1 && !shortcut) return { text: key };
  return bareModifier ? { modifiers: modifiers | (lookup(MODIFIER_BITS, bareModifier) || 0) } : {};
}
