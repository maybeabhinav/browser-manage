// Run: node extension/test/unit/core-base-values.test.mjs
// The values BASE's shared.js exported and shared.test.mjs pinned, now held only by the contract's rules.json: asserted
// as BASE's literals against core/classifier.js and core/allowlist.js (contract.test.mjs compared them with BASE's
// modules while those existed, and skips that once they are gone). The new-tab URLs Close Duplicates closes, the 15
// memory-hog patterns, the script allowlist default (every site, frozen), the duplicate rule (the exact full URL, query
// and hash included), and activation gaps in minutes.
import assert from 'node:assert';
import { RULES } from '../../src/gen/contract.js';
import { SCRIPT_ALLOWLIST_DEFAULT } from '../../src/core/allowlist.js';
import {
  HOG_REASONS, HOG_URL_PATTERNS, NEW_TAB_URLS, SCRIPT_ALLOWLIST_DEFAULT as CLASSIFIER_DEFAULT, activationGaps, duplicateKey, hogReason,
} from '../../src/core/classifier.js';
import { check, finish } from './core-kit.mjs';

await check('classifier: the new-tab URLs are BASE\'s four, in its order', () => {
  assert.deepStrictEqual(NEW_TAB_URLS, ['edge://newtab/', 'chrome://newtab/', 'about:newtab', 'about:blank']);
  assert.deepStrictEqual(RULES.newTabUrls, NEW_TAB_URLS);
});

await check('classifier: BASE\'s 15 memory-hog patterns, each with its reason (and only those)', () => {
  assert.strictEqual(HOG_URL_PATTERNS.length, 15);
  assert.deepStrictEqual(Object.keys(HOG_REASONS), HOG_URL_PATTERNS);
  assert.strictEqual(hogReason('https://console.cloud.google.com/logs/query?project=x'), 'GCP Logs Explorer');
  assert.strictEqual(hogReason('https://console.cloud.google.com/home'), null, 'only the heavy GCP pages');
});

await check('allowlist: the script allowlist default is [\'*\'] (every site), frozen, one definition the classifier re-exports', () => {
  assert.deepStrictEqual([SCRIPT_ALLOWLIST_DEFAULT, Object.isFrozen(SCRIPT_ALLOWLIST_DEFAULT)], [['*'], true]);
  assert.strictEqual(CLASSIFIER_DEFAULT, SCRIPT_ALLOWLIST_DEFAULT);
});

await check('classifier: duplicates are the exact full URL, query and hash included', () => {
  assert.strictEqual(duplicateKey('https://a.com/x?q=1#h'), 'https://a.com/x?q=1#h');
  assert.notStrictEqual(duplicateKey('https://a.com/x?q=1'), duplicateKey('https://a.com/x?q=2'));
  assert.notStrictEqual(duplicateKey('https://a.com/x#a'), duplicateKey('https://a.com/x#b'));
});

await check('classifier: activation gaps in minutes (none for fewer than two activations)', () => {
  assert.deepStrictEqual(activationGaps([]), { avg: 0, max: 0 });
  assert.deepStrictEqual(activationGaps([5]), { avg: 0, max: 0 });
  assert.deepStrictEqual(activationGaps([0, 60000, 240000]), { avg: 2, max: 3 });
});

finish('core-base-values');
