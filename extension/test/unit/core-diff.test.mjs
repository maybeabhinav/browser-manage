// Run: node extension/test/unit/core-diff.test.mjs
// core/diff.js (architecture.md §2.1 L0): diffState(before, after, extras), what an action changed on the page from two page
// snapshots ({url, title, dialogs, notes, target, focus, elements, text}, or {url, title, failed} when one failed) and what
// was heard meanwhile (extras: jsDialog, newTabs, closed). Pure. Invariants DF1–DF4.
import assert from 'node:assert';
import { diffState } from '../../src/core/diff.js';
import { check, finish } from './core-kit.mjs';

const URL_A = 'https://a.example/page';
const snap = (over = {}) => ({
  url: URL_A, title: 'Page', dialogs: [], notes: [], target: null, focus: null, elements: 40, text: 1000, ...over,
});

await check('[DF1] notes are diffed as multisets: a repeat that went once is one gone', () => {
  const ch = diffState(snap({ notes: ['Saved', 'Saved', 'Error'] }), snap({ notes: ['Saved', 'Done'] }));
  assert.deepStrictEqual(ch.disappeared, ['Saved', 'Error']);
  assert.deepStrictEqual(ch.appeared, ['Done']);
});

await check('[DF1] dialogs are diffed as multisets too', () => {
  const ch = diffState(snap({ dialogs: ['Confirm', 'Confirm'] }), snap({ dialogs: ['Confirm', 'Share'] }));
  assert.deepStrictEqual(ch.dialog_closed, ['Confirm']);
  assert.deepStrictEqual(ch.dialog_opened, ['Share']);
});

await check('[DF1] the same items in another order are no change', () => {
  const ch = diffState(snap({ notes: ['a', 'b', 'a'], dialogs: ['x', 'y'] }), snap({ notes: ['a', 'a', 'b'], dialogs: ['y', 'x'] }));
  assert.deepStrictEqual(ch, { nothing: true });
});

await check('[DF2] a #fragment-only change is the same document: url reported, page diffed as usual', () => {
  const before = snap({ url: `${URL_A}#one`, notes: ['Intro'], focus: 'a "Top"' });
  const after = snap({ url: `${URL_A}#two`, notes: ['Intro', 'Section 2'], focus: 'a "Next"', elements: 43 });
  const ch = diffState(before, after);
  assert.deepStrictEqual(ch.url, { from: `${URL_A}#one`, to: `${URL_A}#two` });
  assert.deepStrictEqual(ch.appeared, ['Section 2'], 'only the new note: same document');
  assert.ok(!('disappeared' in ch));
  assert.strictEqual(ch.elements, 3);
  assert.strictEqual(ch.focus, 'a "Next"');
});

await check('[DF2] a real navigation is a new document: everything it shows appeared, counts are not compared', () => {
  const before = snap({ notes: ['Intro'], elements: 10 });
  const after = snap({ url: 'https://a.example/other', title: 'Other', notes: ['Intro', 'Welcome'], elements: 90, focus: 'input "q"' });
  const ch = diffState(before, after);
  assert.deepStrictEqual(ch.url, { from: URL_A, to: 'https://a.example/other' });
  assert.deepStrictEqual(ch.title, { from: 'Page', to: 'Other' });
  assert.deepStrictEqual(ch.appeared, ['Intro', 'Welcome']);
  for (const k of ['disappeared', 'elements', 'text', 'focus', 'nothing', 'unknown']) assert.ok(!(k in ch), `${k} on a new document`);
});

await check('[DF2] a failed before-snapshot does not matter after a real navigation; it does on the same document', () => {
  const failed = { url: URL_A, title: 'Page', failed: 'the page did not answer' };
  const moved = diffState(failed, snap({ url: 'https://a.example/next', notes: ['Hi'] }));
  assert.ok(!('unknown' in moved));
  assert.deepStrictEqual(moved.appeared, ['Hi']);
  const same = diffState(failed, snap({ url: `${URL_A}#frag`, notes: ['Hi'] }));
  assert.strictEqual(same.unknown, 'the page did not answer');
});

await check('[DF3] a dialog-blocked before diffs the after page as a new document, not as unknown', () => {
  const before = { url: URL_A, title: 'Page', failed: 'a JS dialog blocked the page', dialogBlocked: true };
  const ch = diffState(before, snap({ notes: ['Deleted'], dialogs: ['Undo?'] }));
  assert.ok(!('unknown' in ch), `reported unknown: ${JSON.stringify(ch)}`);
  assert.deepStrictEqual(ch.appeared, ['Deleted']);
  assert.deepStrictEqual(ch.dialog_opened, ['Undo?']);
  assert.ok(!('url' in ch), 'same url');
  for (const k of ['elements', 'text', 'disappeared']) assert.ok(!(k in ch), `${k} compared against a blocked page`);
});

await check('[DF3] a dialog-blocked before with an after that failed too is unknown, with the after\'s reason', () => {
  const before = { url: URL_A, title: 'Page', failed: 'a JS dialog blocked the page', dialogBlocked: true };
  const ch = diffState(before, { url: URL_A, title: 'Page', failed: 'the page is still loading' });
  assert.strictEqual(ch.unknown, 'the page is still loading');
});

await check('[DF4] a target that left the page is reported removed', () => {
  const ch = diffState(snap({ target: { tag: 'button', 'aria-expanded': 'false' } }), snap({ target: null }));
  assert.strictEqual(ch.target, 'removed from the page');
});

await check('[DF4] a target that stayed reports its state change; one that did not change is not mentioned', () => {
  const ch = diffState(snap({ target: { 'aria-expanded': 'false', value_length: 0 } }), snap({ target: { 'aria-expanded': 'true', value_length: 6 } }));
  assert.strictEqual(ch.target, 'aria-expanded false→true, value 0→6 chars');
  const same = diffState(snap({ target: { checked: true } }), snap({ target: { checked: true } }));
  assert.ok(!('target' in same));
  assert.deepStrictEqual(same, { nothing: true });
});

await check('diff: a closed tab is unknown; what was heard is reported', () => {
  const closed = diffState(snap(), null, { closed: true });
  assert.strictEqual(closed.unknown, 'the tab closed during the action');
  const heard = diffState(snap(), snap(), { jsDialog: { type: 'confirm', message: 'Delete?' }, newTabs: [{ tab_id: 9, url: 'https://b.example/' }] });
  assert.deepStrictEqual(heard.js_dialog, { type: 'confirm', message: 'Delete?' });
  assert.deepStrictEqual(heard.new_tabs, [{ tab_id: 9, url: 'https://b.example/' }]);
  assert.ok(!('nothing' in heard));
});

await check('diff: text changes count past 20 chars; lists keep 5 items of at most 80 chars', () => {
  assert.deepStrictEqual(diffState(snap({ text: 1000 }), snap({ text: 1020 })), { nothing: true });
  assert.strictEqual(diffState(snap({ text: 1000 }), snap({ text: 1021 })).text, 21);
  const many = Array.from({ length: 8 }, (_, i) => `note ${i} ${'x'.repeat(100)}`);
  const ch = diffState(snap(), snap({ notes: many }));
  assert.strictEqual(ch.appeared.length, 5);
  assert.ok(ch.appeared.every(s => s.length <= 80), 'items cut at 80 chars');
  assert.ok(ch.appeared[0].endsWith('…'));
});

finish('core-diff');
