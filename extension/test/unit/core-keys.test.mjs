// Run: node extension/test/unit/core-keys.test.mjs
// core/keys.js (architecture.md §2.1 L0): the key events real CDP input sends, as a US keyboard would. keyEvent(spec, isMac) →
// { base (keyDown and keyUp), extra (keyDown only) }; charEvent(ch) → { ev, text } | null; selectAllEvent(isMac).
// Invariants K1–K3; the rest pins BASE's tables (keys.test.mjs, the agents' keys of four weeks of transcripts).
import assert from 'node:assert';
import { keyEvent, charEvent, charKey, selectAllEvent } from '../../src/core/keys.js';
import { check, finish } from './core-kit.mjs';

// CDP's Input.dispatchKeyEvent modifier bits (the protocol's, not this repo's)
const ALT = 1, CTRL = 2, META = 4, SHIFT = 8;

await check('[K1] Control+A is Ctrl and the a key, no Shift (select all, not Ctrl+Shift+A)', () => {
  for (const isMac of [false, true]) {
    const { base } = keyEvent('Control+A', isMac);
    assert.deepStrictEqual([base.key, base.code, base.modifiers], ['a', 'KeyA', CTRL], `isMac=${isMac}`);
  }
});

await check('[K1] a chord\'s capital letter is the letter key; Shift counts only when written out', () => {
  for (const [spec, mods] of [['Ctrl+C', CTRL], ['Meta+A', META], ['Alt+Z', ALT], ['Shift+A', SHIFT], ['Control+Shift+A', CTRL | SHIFT],
    ['Meta+Shift+Z', META | SHIFT]]) {
    const { base } = keyEvent(spec, false);
    const letter = spec.slice(-1);
    assert.deepStrictEqual([base.key.toLowerCase(), base.code, base.modifiers], [letter.toLowerCase(), `Key${letter}`, mods], spec);
  }
  // On its own, a capital letter is typed with Shift
  assert.strictEqual(keyEvent('A', false).base.modifiers, SHIFT);
  assert.deepStrictEqual(keyEvent('A', false).extra, { text: 'A' });
});

await check('[K2] a bare modifier sends its DOM key, code and key code, and its own bit on the keydown only', () => {
  for (const [spec, key, code, vk, bit] of [['Shift', 'Shift', 'ShiftLeft', 16, SHIFT], ['Ctrl', 'Control', 'ControlLeft', 17, CTRL],
    ['control', 'Control', 'ControlLeft', 17, CTRL], ['Control', 'Control', 'ControlLeft', 17, CTRL], ['Cmd', 'Meta', 'MetaLeft', 91, META],
    ['Command', 'Meta', 'MetaLeft', 91, META], ['Meta', 'Meta', 'MetaLeft', 91, META], ['Option', 'Alt', 'AltLeft', 18, ALT],
    ['Alt', 'Alt', 'AltLeft', 18, ALT]]) {
    for (const isMac of [false, true]) {
      assert.deepStrictEqual(keyEvent(spec, isMac),
        { base: { key, code, modifiers: 0, windowsVirtualKeyCode: vk, nativeVirtualKeyCode: vk }, extra: { modifiers: bit } }, spec);
    }
  }
});

await check('[K2] a modifier held with another modifier: both bits on its keydown, the held one on both events', () => {
  const k = keyEvent('Control+Shift', false);
  assert.deepStrictEqual([k.base.key, k.base.code, k.base.modifiers, k.extra], ['Shift', 'ShiftLeft', CTRL, { modifiers: CTRL | SHIFT }]);
});

await check('[K3] an unknown modifier throws BASE\'s text instead of typing the bare key', () => {
  assert.throws(() => keyEvent('Ctl+a', false),
    { message: 'unknown modifier "Ctl" in key "Ctl+a": use Shift, Control (Ctrl), Alt (Option) or Meta (Cmd)' });
  assert.throws(() => keyEvent('Super+Hyper+a', false),
    { message: 'unknown modifier "Super", "Hyper" in key "Super+Hyper+a": use Shift, Control (Ctrl), Alt (Option) or Meta (Cmd)' });
});

await check('[K3] an unknown key name throws BASE\'s text instead of sending a key nothing handles', () => {
  const tail = ': use one character or Enter, Tab, Escape, Backspace, Delete, Insert, ArrowUp/Down/Left/Right, Home, End, PageUp, '
    + 'PageDown, F1-F12, Space, or a bare modifier';
  assert.throws(() => keyEvent('Escp', false), { message: `unknown key "Escp"${tail}` });
  assert.throws(() => keyEvent('Shift+PgDn', false), { message: `unknown key "PgDn"${tail}` });
  assert.throws(() => keyEvent('F13', false), { message: `unknown key "F13"${tail}` });
});

await check('keys: every key the agents used still works', () => {
  for (const ok of ['Escape', 'Enter', 'Tab', 'End', 'Delete', 'Backspace', 'ArrowDown', 'd', 'Shift', 'Meta+a', 'Shift+F11', 'Meta+Shift+9',
    'Meta+Alt+9', 'Esc', 'ctrl+Enter', '+', 'Shift++', 'Space', 'Return', 'Del', 'F1', 'F12', 'Insert', 'PageUp', 'Home']) {
    assert.strictEqual(typeof keyEvent(ok, false)?.base?.key, 'string', ok);
  }
});

await check('keys: named keys carry their key codes; Enter types "\\r"; Ctrl/Cmd chords type nothing', () => {
  assert.deepStrictEqual(keyEvent('Enter', false), {
    base: { key: 'Enter', code: 'Enter', modifiers: 0, windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13 },
    extra: { text: '\r', unmodifiedText: '\r' },
  });
  const tab = keyEvent('Shift+Tab', false);
  assert.deepStrictEqual([tab.base.key, tab.base.modifiers, tab.base.windowsVirtualKeyCode, tab.extra], ['Tab', SHIFT, 9, {}]);
  assert.deepStrictEqual(keyEvent('Escape', false).extra, {});
  assert.deepStrictEqual(keyEvent('a', false).extra, { text: 'a' });
  assert.deepStrictEqual(keyEvent('Control+a', false).extra, {});
  assert.deepStrictEqual([keyEvent('Esc', false).base.key, keyEvent('Esc', false).base.windowsVirtualKeyCode], ['Escape', 27]);
  assert.deepStrictEqual(keyEvent('Space', false), keyEvent(' ', false));
  assert.deepStrictEqual([keyEvent('F5', false).base.windowsVirtualKeyCode, keyEvent('F12', false).base.windowsVirtualKeyCode,
    keyEvent('Insert', false).base.windowsVirtualKeyCode], [116, 123, 45]);
  assert.strictEqual(keyEvent('+', false).base.key, '+');
});

await check('keys: Mac editing shortcuts name their command; Cmd+Shift+Z is redo; none off the Mac', () => {
  assert.deepStrictEqual(keyEvent('Meta+a', true).extra, { commands: ['selectAll'] });
  assert.deepStrictEqual(keyEvent('Meta+A', true).extra, { commands: ['selectAll'] });
  assert.deepStrictEqual(keyEvent('Meta+Shift+z', true).extra, { commands: ['redo'] });
  assert.deepStrictEqual(keyEvent('Meta+a', false).extra, {});
});

await check('keys: typed characters carry a US keyboard\'s key, code and key code; Enter types "\\r"; emoji have none', () => {
  assert.deepStrictEqual(charEvent('\n'),
    { ev: { key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13, modifiers: 0 }, text: '\r' });
  assert.deepStrictEqual(charEvent('b'),
    { ev: { key: 'b', code: 'KeyB', windowsVirtualKeyCode: 66, nativeVirtualKeyCode: 66, modifiers: 0 }, text: 'b' });
  assert.deepStrictEqual(charEvent('&').ev, { key: '&', code: 'Digit7', windowsVirtualKeyCode: 55, nativeVirtualKeyCode: 55, modifiers: SHIFT });
  assert.deepStrictEqual(charEvent('?').ev, { key: '?', code: 'Slash', windowsVirtualKeyCode: 191, nativeVirtualKeyCode: 191, modifiers: SHIFT });
  assert.strictEqual(charEvent('B').ev.modifiers, SHIFT);
  assert.strictEqual(charEvent('😀'), null);
  assert.strictEqual(charEvent('é'), null);
});

await check('keys: select all is Cmd+A on the Mac and Ctrl+A elsewhere, never with Shift', () => {
  assert.deepStrictEqual(selectAllEvent(true), { key: 'a', code: 'KeyA', windowsVirtualKeyCode: 65, nativeVirtualKeyCode: 65, modifiers: META });
  assert.deepStrictEqual(selectAllEvent(false), { key: 'a', code: 'KeyA', windowsVirtualKeyCode: 65, nativeVirtualKeyCode: 65, modifiers: CTRL });
});

await check('keys: charKey gives a printable character\'s US key, code and key code, and whether Shift types it', () => {
  assert.deepStrictEqual(charKey('b'), { key: 'b', code: 'KeyB', vk: 66, shift: false });
  assert.deepStrictEqual(charKey('B'), { key: 'B', code: 'KeyB', vk: 66, shift: true });
  assert.deepStrictEqual(charKey('7'), { key: '7', code: 'Digit7', vk: 55, shift: false });
  assert.deepStrictEqual(charKey('&'), { key: '&', code: 'Digit7', vk: 55, shift: true });
  assert.deepStrictEqual(charKey('?'), { key: '?', code: 'Slash', vk: 191, shift: true });
  assert.deepStrictEqual(charKey(' '), { key: ' ', code: 'Space', vk: 32, shift: false });
  assert.strictEqual(charKey('é'), null);
});

await check('keys: short names map to the real keys: Shift+Del is Delete with Shift', () => {
  const { base } = keyEvent('Shift+Del', false);
  assert.deepStrictEqual([base.key, base.code, base.modifiers], ['Delete', 'Delete', SHIFT]);
});

finish('core-keys');
