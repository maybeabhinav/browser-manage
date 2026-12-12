// Run: node extension/shared.test.mjs
// The pieces the popup and the worker share (src/shared.js): lists, duplicate rule, dispose-classifier maths.
import assert from 'node:assert';
import { readFileSync, readdirSync } from 'node:fs';
import {
  HOG_URL_PATTERNS, HOG_REASONS, hogReason, NEW_TAB_URLS, duplicateKey, FEATURE_KEYS, activationGaps, tabFeatures, centroid, distance,
  SCRIPT_ALLOWLIST_DEFAULT,
} from './src/shared.js';

// Lists: every hog pattern has a reason (and only those), and the arrays the MCP server's tests parse stay one-line
// JSON literals
assert.deepStrictEqual(Object.keys(HOG_REASONS), HOG_URL_PATTERNS);
assert.strictEqual(HOG_URL_PATTERNS.length, 15);
assert.deepStrictEqual(NEW_TAB_URLS, ['edge://newtab/', 'chrome://newtab/', 'about:newtab', 'about:blank']);
const src = readFileSync(new URL('./src/shared.js', import.meta.url), 'utf8');
for (const [name, value] of [['NEW_TAB_URLS', NEW_TAB_URLS], ['FEATURE_KEYS', FEATURE_KEYS]]) {
  const m = src.match(new RegExp(`^export const ${name} = (\\[.*\\]);$`, 'm'));
  assert(m, `${name} must be a one-line array literal`);
  assert.deepStrictEqual(JSON.parse(m[1]), value, `${name} must parse as JSON`);
}
// The script allowlist default: every site, defined once (frozen, so no reader can change it for the others), and no
// module writes its own default instead
assert.deepStrictEqual([SCRIPT_ALLOWLIST_DEFAULT, Object.isFrozen(SCRIPT_ALLOWLIST_DEFAULT)], [['*'], true]);
for (const f of readdirSync(new URL('./src/', import.meta.url)).filter(m => m.endsWith('.js')).map(m => `./src/${m}`).concat('./preview.js')) {
  assert(!/scriptAllowlist = \[/.test(readFileSync(new URL(f, import.meta.url), 'utf8')), `${f} writes its own allowlist default`);
}
assert.strictEqual(hogReason('https://console.cloud.google.com/logs/query?project=x'), 'GCP Logs Explorer');
assert.strictEqual(hogReason('https://console.cloud.google.com/home'), null, 'only the heavy GCP pages');
assert.strictEqual(hogReason(undefined), null);

// Duplicates: the exact full URL, query and hash included
assert.strictEqual(duplicateKey('https://a.com/x?q=1#h'), 'https://a.com/x?q=1#h');
assert.notStrictEqual(duplicateKey('https://a.com/x?q=1'), duplicateKey('https://a.com/x?q=2'));
assert.notStrictEqual(duplicateKey('https://a.com/x#a'), duplicateKey('https://a.com/x#b'));

// Activation gaps in minutes
assert.deepStrictEqual(activationGaps([]), { avg: 0, max: 0 });
assert.deepStrictEqual(activationGaps([5]), { avg: 0, max: 0 });
assert.deepStrictEqual(activationGaps([0, 60000, 240000]), { avg: 2, max: 3 });

// Features from a tracking entry
const now = 10 * 60000;
const tracking = {
  1: { createdAt: 0, lastVisitedAt: 4 * 60000, activationCount: 2, activationTimestamps: [60000, 4 * 60000], totalFocusMs: 3000, sessionCount: 2, domain: 'a.com', redirectCount: 1 },
  2: { createdAt: 0, lastVisitedAt: 0, domain: 'a.com' },
  3: { createdAt: 0, lastVisitedAt: 0, domain: 'b.com' },
};
const f = tabFeatures(tracking[1], tracking, now);
assert.deepStrictEqual(f, {
  ageMinutes: 10, idleMinutes: 6, activationCount: 2, avgGapMinutes: 3, maxGapMinutes: 3, totalFocusMs: 3000,
  avgFocusPerVisit: 1500, sessionCount: 2, domainTabCount: 2, redirectCount: 1,
});
assert.deepStrictEqual(Object.keys(f), FEATURE_KEYS, 'features are exactly the classifier keys');
// The fixture the Python side checks too (tests/test_classifier.py): both compute the same features from one entry
const fx = JSON.parse(readFileSync(new URL('./features.fixture.json', import.meta.url), 'utf8'));
assert.deepStrictEqual(tabFeatures(fx.tracking[fx.tab], fx.tracking, fx.now), fx.expected);
// A focus still running (the worker passes it in), and defaults for a bare entry
assert.strictEqual(tabFeatures(tracking[1], tracking, now, 5000).avgFocusPerVisit, 2500);
const bare = tabFeatures(tracking[3], tracking, now);
assert.deepStrictEqual([bare.activationCount, bare.avgFocusPerVisit, bare.sessionCount, bare.redirectCount, bare.domainTabCount], [0, 0, 1, 0, 1]);

// Centroid and distance over the classifier keys
const c = centroid([{ features: { ageMinutes: 2, idleMinutes: 4 } }, { features: { ageMinutes: 4 } }, {}]);
assert.deepStrictEqual([c.ageMinutes, c.idleMinutes, c.redirectCount], [2, 4 / 3, 0]);
assert.deepStrictEqual(centroid([]), Object.fromEntries(FEATURE_KEYS.map(k => [k, 0])));
const zero = Object.fromEntries(FEATURE_KEYS.map(k => [k, 0]));
assert.strictEqual(distance(zero, { ...zero, ageMinutes: 3, idleMinutes: 4 }), 5);

// Importable with no browser at all: the popup loads this module directly
assert.ok(!/\bchrome\./.test(src.replace(/^\s*\/\/.*$/gm, '')), 'no chrome.* in shared.js');
console.log('shared OK');
