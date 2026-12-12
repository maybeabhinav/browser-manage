// Run: node extension/keys.test.mjs
// Key tables and the CDP key events built from them (src/keys.js is pure, no browser or chrome stub needed).
import assert from 'node:assert';
import { charKey, charEvent, keyEvent, selectAllEvent, MODIFIER_BITS } from './src/keys.js';

const { shift: SHIFT, ctrl: CTRL, meta: META } = MODIFIER_BITS;

// Printable characters carry key, code and keyCode like a US keyboard; shifted ones say so
assert.deepStrictEqual(charKey('b'), { key: 'b', code: 'KeyB', vk: 66, shift: false });
assert.deepStrictEqual(charKey('B'), { key: 'B', code: 'KeyB', vk: 66, shift: true });
assert.deepStrictEqual(charKey('7'), { key: '7', code: 'Digit7', vk: 55, shift: false });
assert.deepStrictEqual(charKey('&'), { key: '&', code: 'Digit7', vk: 55, shift: true });
assert.deepStrictEqual(charKey('?'), { key: '?', code: 'Slash', vk: 191, shift: true });
assert.deepStrictEqual(charKey(' '), { key: ' ', code: 'Space', vk: 32, shift: false });
assert.strictEqual(charKey('é'), null);

// Typed characters: Enter types "\r"; no key for emoji
assert.deepStrictEqual(charEvent('\n'), { ev: { key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13, modifiers: 0 }, text: '\r' });
assert.deepStrictEqual(charEvent('B').ev.modifiers, SHIFT);
assert.strictEqual(charEvent('B').text, 'B');
assert.strictEqual(charEvent('😀'), null);

// Named keys and chords
let k = keyEvent('Enter', false);
assert.deepStrictEqual(k, { base: { key: 'Enter', code: 'Enter', modifiers: 0, windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13 }, extra: { text: '\r', unmodifiedText: '\r' } });
k = keyEvent('Shift+Tab', false);
assert.deepStrictEqual([k.base.key, k.base.modifiers, k.base.windowsVirtualKeyCode, k.extra], ['Tab', SHIFT, 9, {}]);
k = keyEvent('Escape', false);
assert.deepStrictEqual(k.extra, {});
// A single character types itself, unless it's a Ctrl/Cmd shortcut
assert.deepStrictEqual(keyEvent('a', false).extra, { text: 'a' });
// Misspelled modifiers and unknown key names are refused instead of typing the bare letter or sending a dead key
for (const bad of ['Ctl+a', 'Super+a', 'Escp', 'PgDn']) assert.throws(() => keyEvent(bad, false), /unknown (modifier|key)/, bad);
// Every key the agents used in four weeks of transcripts still works
for (const ok of ['Escape', 'Enter', 'Tab', 'End', 'Delete', 'Backspace', 'ArrowDown', 'd', 'Shift', 'Meta+a', 'Shift+F11', 'Meta+Shift+9', 'Meta+Alt+9', 'Esc', 'ctrl+Enter', '+', 'Shift++']) keyEvent(ok, false);
assert.deepStrictEqual(keyEvent('Control+a', false).extra, {});
assert.strictEqual(keyEvent('Control+a', false).base.modifiers, CTRL);
// "+" itself, and a shifted character adds Shift
assert.strictEqual(keyEvent('+', false).base.key, '+');
assert.strictEqual(keyEvent('A', false).base.modifiers, SHIFT);
// A chord's capital letter is the letter key, not Shift too ("Control+A" is select-all, not Ctrl+Shift+A); an explicit
// Shift still counts
for (const [spec, mods] of [['Control+A', CTRL], ['Ctrl+C', CTRL], ['Meta+A', META], ['Shift+A', SHIFT], ['Control+Shift+A', CTRL | SHIFT]]) {
  const { base } = keyEvent(spec, false);
  assert.deepStrictEqual([base.key.toLowerCase(), base.code, base.modifiers], [spec.slice(-1).toLowerCase(), `Key${spec.slice(-1)}`, mods], spec);
}
assert.strictEqual(keyEvent('Control+A', false).base.key, 'a');
assert.deepStrictEqual([keyEvent('Meta+A', true).base.modifiers, keyEvent('Meta+A', true).extra], [META, { commands: ['selectAll'] }]);
// Mac editing shortcuts name their command; Cmd+Shift+Z is redo
assert.deepStrictEqual(keyEvent('Meta+a', true).extra, { commands: ['selectAll'] });
assert.deepStrictEqual(keyEvent('Meta+Shift+z', true).extra, { commands: ['redo'] });
assert.deepStrictEqual(keyEvent('Meta+a', false).extra, {}, 'no editing command off the Mac');

// Short names map to the real keys; F-keys and Insert carry their key codes
assert.deepStrictEqual([keyEvent('Esc', false).base.key, keyEvent('Esc', false).base.windowsVirtualKeyCode], ['Escape', 27]);
assert.deepStrictEqual(keyEvent('Space', false), keyEvent(' ', false));
assert.deepStrictEqual([keyEvent('Shift+Del', false).base.key, keyEvent('Shift+Del', false).base.modifiers], ['Delete', SHIFT]);
assert.deepStrictEqual([keyEvent('F5', false).base.windowsVirtualKeyCode, keyEvent('F12', false).base.windowsVirtualKeyCode, keyEvent('Insert', false).base.windowsVirtualKeyCode], [116, 123, 45]);

// A bare modifier, by any of its names, is the DOM key of its left key with that key's code and key code; its own bit is
// set on the keydown only (extra), as a keyboard sends it. Held after another modifier, both bits are on that keydown
const { alt: ALT } = MODIFIER_BITS;
for (const [spec, key, code, vk, bit] of [['Shift', 'Shift', 'ShiftLeft', 16, SHIFT], ['Ctrl', 'Control', 'ControlLeft', 17, CTRL],
  ['control', 'Control', 'ControlLeft', 17, CTRL], ['Cmd', 'Meta', 'MetaLeft', 91, META], ['Meta', 'Meta', 'MetaLeft', 91, META],
  ['Option', 'Alt', 'AltLeft', 18, ALT], ['Alt', 'Alt', 'AltLeft', 18, ALT]]) {
  const ev = keyEvent(spec, true);
  assert.deepStrictEqual(ev, { base: { key, code, modifiers: 0, windowsVirtualKeyCode: vk, nativeVirtualKeyCode: vk }, extra: { modifiers: bit } }, spec);
}
k = keyEvent('Control+Shift', false);
assert.deepStrictEqual([k.base.key, k.base.code, k.base.modifiers, k.extra], ['Shift', 'ShiftLeft', CTRL, { modifiers: CTRL | SHIFT }]);

// Select all: Cmd on the Mac, Ctrl elsewhere
assert.strictEqual(selectAllEvent(true).modifiers, META);
assert.strictEqual(selectAllEvent(false).modifiers, CTRL);

console.log('keys OK');
