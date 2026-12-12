// Run: node extension/test/unit/page_probe.test.mjs
// Two in-page functions as extension/src/gen/page.js writes them, run in node over a stub document (3.5.0's read.test
// cases): waitProbe (wait_for text, expect_text) matches a substring with whitespace runs ignored, in smart case (case
// ignored for all lower case text, as click text= ignores it; case-sensitive once the text has a capital), and reads a
// tab that never painted (empty innerText) from its text nodes; describeUploadTarget counts the matches in open shadow
// roots too, where the input itself was found. The same functions in a real page: test/chrome/page_fns.test.mjs.
import assert from 'node:assert';
import console from 'node:console';
import process from 'node:process';
import { describeUploadTarget, waitProbe } from '../../src/gen/page.js';

let nodes = [];
const walker = () => ({ i: 0, nextNode() { return this.i < nodes.length ? { data: nodes[this.i++], parentElement: { closest: () => null } } : null; } });
globalThis.NodeFilter = { SHOW_TEXT: 4 };
globalThis.document = { body: { innerText: 'Welcome back.\n  Please SIGN\n in to continue' }, createTreeWalker: walker };
assert.deepStrictEqual([waitProbe({ text: 'sign in' }), waitProbe({ text: 'Sign  In' }), waitProbe({ text: 'SIGN in' }), waitProbe({ text: 'sign out' })],
  [{ text: true }, { text: false }, { text: true }, { text: false }]);
document.body.innerText = '';
nodes = ['Please ', 'Sign', '\n In'];
assert.deepStrictEqual([waitProbe({ text: 'sign in' }), waitProbe({ text: 'Sign In' })], [{ text: true }, { text: true }]);
// A capital makes case count: "Saved" isn't met by "Unsaved changes", and "Error" (gone=true) is gone from "0 errors found"
document.body.innerText = 'Draft - Unsaved changes';
assert.deepStrictEqual([waitProbe({ text: 'Saved' }), waitProbe({ text: 'saved' }), waitProbe({ text: 'Unsaved' })], [{ text: false }, { text: true }, { text: true }]);
document.body.innerText = 'Checked: 0 errors found';
assert.deepStrictEqual([waitProbe({ text: 'Error' }), waitProbe({ text: 'error' })], [{ text: false }, { text: true }]);
delete globalThis.document;
delete globalThis.NodeFilter;
console.log('ok   wait_for text: whitespace ignored, smart case (a capital makes case count), text nodes of an unpainted tab');

const fileInput = { getAttribute: () => null, accept: '', closest: () => null };
const host = { shadowRoot: { querySelectorAll: q => (q === '*' ? [] : [fileInput]) } };
globalThis.document = { querySelectorAll: q => (q === '*' ? [host] : []) };
assert.deepStrictEqual(describeUploadTarget.call(fileInput, 'input[type=file]'), { target: 'input', matches: 1 });
delete globalThis.document;
console.log('ok   upload target description counts shadow-root matches');
console.log('page_probe: all 2 checks passed');
process.exit(0);
