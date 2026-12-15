// Run: node extension/test/unit/page_text.test.mjs
// page-src/lib/text.js (architecture.md §2.1 page-src): normText and textMatch, the one text matcher behind click text=,
// wait_for/expect_text and find's fallback, loaded straight from page-src (a lib file is a plain ES module). Only what
// any reading of the spec gives: normText collapses whitespace runs and folds case; textMatch finds an all-lower-case
// needle in a haystack however its case and whitespace run, and nothing for a missing word or an empty page. Which
// element a page click picks, and that wait_for agrees with it, are the Chrome tests' (test/chrome/page_fns.test.mjs).
import assert from 'node:assert';
import console from 'node:console';
import { dirname, join, resolve } from 'node:path';
import process from 'node:process';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');
const { normText, textMatch } = await import(pathToFileURL(join(ROOT, 'extension/page-src/lib/text.js')).href);

assert.strictEqual(typeof normText, 'function', 'lib/text.js exports no normText');
assert.strictEqual(typeof textMatch, 'function', 'lib/text.js exports no textMatch');
assert.strictEqual(normText('  Save\n\t Draft  '), 'save draft');
assert.strictEqual(normText('ÉCOLE  Ünï'), 'école ünï');
assert.strictEqual(normText(''), '');
console.log('ok   normText: whitespace runs collapsed, trimmed, case folded');

const yes = [['Save draft', 'save draft'], ['Save draft', 'save'], ['Save\n   draft', 'save draft'], ['  SAVE  ', 'save'],
  ['Download Invoice PDF', 'invoice'], ['Résumé ready', 'résumé']];
const no = [['Save', 'load'], ['Save draft', 'save  copy'], ['', 'save'], ['Sav e', 'save']];
for (const [hay, needle] of yes) assert(textMatch(hay, needle), `textMatch(${JSON.stringify(hay)}, ${JSON.stringify(needle)}) should match`);
for (const [hay, needle] of no) assert(!textMatch(hay, needle), `textMatch(${JSON.stringify(hay)}, ${JSON.stringify(needle)}) should not match`);
console.log('ok   textMatch: a lower-case needle matches however the page cases and spaces it; absent text or an empty page never does');
process.exit(0);
