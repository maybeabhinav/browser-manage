// Run: node extension/test/unit/page_keys.test.mjs
// The no-debugger channel's key parsing (page-src/lib/input.js keyChord: in-page code can't import core/, so it is a
// second parser, over the same tables, page-src/lib/input-keys.js) against the CDP channel's (src/core/keys.js
// keyEvent), over every key name, alias, printable ASCII character and a few others, each bare and under 12 modifier
// prefixes (odd ones too): the same key, code, modifier bits and bare-modifier bit wherever keyEvent takes the spec. A spec keyEvent refuses never reaches the DOM path
// (browser_action refuses it before anything is sent), so there only keyEvent's verdict counts.
import assert from 'node:assert';
import console from 'node:console';
import { dirname, join, resolve } from 'node:path';
import process from 'node:process';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');
const { keyChord } = await import(pathToFileURL(join(ROOT, 'extension/page-src/lib/input.js')).href);
const { KEY_CODES, MODIFIER_BITS, keyEvent } = await import(pathToFileURL(join(ROOT, 'extension/src/core/keys.js')).href);
assert.strictEqual(typeof keyChord, 'function', 'page-src/lib/input.js exports no keyChord(spec)');

// A DOM modifier flag as the CDP modifier bit it stands for
const BIT = { altKey: MODIFIER_BITS.alt, ctrlKey: MODIFIER_BITS.control, metaKey: MODIFIER_BITS.meta, shiftKey: MODIFIER_BITS.shift };
const names = [...Object.keys(KEY_CODES), 'Esc', 'Space', 'Spacebar', 'Del', 'Return', 'Shift', 'Control', 'Ctrl', 'Alt', 'Option', 'Meta',
  'Cmd', 'Command', 'shift', 'ctrl', 'Foo', 'constructor', '__proto__', 'toString', 'é', '✓'];
for (let c = 0x20; c < 0x7f; c++) names.push(String.fromCharCode(c));
const prefixes = ['', 'Shift+', 'Control+', 'Ctrl+', 'Alt+', 'Meta+', 'Cmd+', 'Shift+Control+', 'control+', 'Ctl+', 'constructor+', '+', 'Shift++'];

const cdpView = spec => {
  try {
    const { base, extra } = keyEvent(spec, false);
    return { key: base.key, code: base.code, mods: base.modifiers, down: extra.modifiers ?? base.modifiers };
  } catch (e) {
    return { error: e.message };
  }
};
const domView = spec => {
  const c = keyChord(spec);
  if (c.error) return { error: c.error };
  const bits = Object.keys(c.flags).filter(f => c.flags[f]).reduce((s, f) => s | BIT[f], 0);
  return { key: c.key, code: c.code, mods: bits, down: c.own ? bits | BIT[c.own] : bits };
};

const diffs = [];
let n = 0;
for (const p of prefixes) {
  for (const k of names) {
    const spec = p + k;
    n++;
    const cdp = cdpView(spec), dom = domView(spec);
    if (cdp.error) continue; // refused before anything is sent: the DOM path never sees it
    if (JSON.stringify(cdp) !== JSON.stringify(dom)) diffs.push(`${JSON.stringify(spec)}: cdp ${JSON.stringify(cdp)}, dom ${JSON.stringify(dom)}`);
  }
}
assert(n > 1500, `only ${n} specs`);
assert.deepStrictEqual(diffs.slice(0, 25), [], `${diffs.length} of ${n} key specs differ between the DOM and CDP channels`);
console.log(`ok   [AC3] key: the DOM channel's key chords equal core/keys.js keyEvent over ${n} specs (key, code, modifier bits)`);
process.exit(0);
