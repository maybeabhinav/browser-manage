// Run: node extension/test/unit/core-classifier.test.mjs
// core/classifier.js (architecture.md §2.1 L0): what the popup and the worker share about tabs: the memory-hog list, a tab's feature
// vector, and the dispose classifier (nearest centroid over the decision log, with a cold start). Its numbers come from
// the contract's rules.json, which the server reads too (CL1); features.fixture.json is the vector both sides must
// compute from one tracking entry (CL2; mcp-server/tests/unit/test_classifier.py reads the same file). Invariants CL1–CL2.
import assert from 'node:assert';
import { readFileSync } from 'node:fs';
import { URL } from 'node:url';
import { RULES } from '../../src/gen/contract.js';
import { hogReason, tabFeatures, centroid, distance, coldStart, disposeProbability } from '../../src/core/classifier.js';
import { check, finish } from './core-kit.mjs';

const FIXTURE = new URL('./features.fixture.json', import.meta.url);
const KEYS = RULES.featureKeys;
const zero = () => Object.fromEntries(KEYS.map(k => [k, 0]));
const decisions = (closed, kept) => [
  ...Array.from({ length: closed }, (_, i) => ({ outcome: 'closed', features: { ...zero(), ageMinutes: 100 + i } })),
  ...Array.from({ length: kept }, (_, i) => ({ outcome: 'kept', features: { ...zero(), activationCount: 10 + i } })),
];

await check('[CL1] no predictions below the contract\'s cold-start count of decisions', () => {
  const { decisions: needed, minPerOutcome } = RULES.coldStart;
  const kept = Math.max(minPerOutcome, 1);
  assert.strictEqual(coldStart(decisions(needed - kept - 1, kept)), true, `${needed - 1} decisions`);
  assert.strictEqual(coldStart(decisions(needed - kept, kept)), false, `${needed} decisions`);
  assert.strictEqual(coldStart([]), true);
});

await check('[CL1] no predictions while an outcome has fewer than the contract\'s minimum decisions', () => {
  const { decisions: needed, minPerOutcome } = RULES.coldStart;
  assert.strictEqual(coldStart(decisions(needed * 2, minPerOutcome - 1)), true, 'too few kept');
  assert.strictEqual(coldStart(decisions(minPerOutcome - 1, needed * 2)), true, 'too few closed');
  assert.strictEqual(coldStart(decisions(needed * 2, minPerOutcome)), false);
});

await check('[CL1] decisions other than closed and kept do not count toward the cold start', () => {
  const { decisions: needed, minPerOutcome } = RULES.coldStart;
  const other = Array.from({ length: needed * 2 }, () => ({ outcome: 'skipped', features: zero() }));
  assert.strictEqual(coldStart([...other, ...decisions(minPerOutcome, minPerOutcome)]), needed > minPerOutcome * 2);
});

await check('[CL1] the dispose probability: 1 at the closed centroid, 0 at the kept one, even between them', () => {
  const closedC = { ...zero(), ageMinutes: 600 };
  const keptC = { ...zero(), activationCount: 20 };
  assert.strictEqual(disposeProbability(closedC, closedC, keptC), 1);
  assert.strictEqual(disposeProbability(keptC, closedC, keptC), 0);
  assert.strictEqual(disposeProbability(zero(), zero(), zero()), 0.5, 'no distance either way');
  const nearClosed = disposeProbability({ ...zero(), ageMinutes: 500 }, closedC, keptC);
  assert.ok(nearClosed > RULES.disposeThreshold, `${nearClosed} near the closed centroid`);
  const nearKept = disposeProbability({ ...zero(), activationCount: 19 }, closedC, keptC);
  assert.ok(nearKept < RULES.disposeThreshold, `${nearKept} near the kept centroid`);
});

await check('[CL2] features.fixture.json: the vector the server computes too, keys in the contract\'s order', () => {
  const fx = JSON.parse(readFileSync(FIXTURE, 'utf8'));
  const f = tabFeatures(fx.tracking[fx.tab], fx.tracking, fx.now);
  assert.deepStrictEqual(f, fx.expected);
  assert.deepStrictEqual(Object.keys(f), KEYS);
  assert.deepStrictEqual(Object.keys(fx.expected).sort(), [...KEYS].sort(), 'the fixture covers every feature');
});

await check('[CL2] a bare entry gets BASE\'s defaults; a running focus can be passed in', () => {
  const now = 10 * 60000;
  const tracking = {
    1: { createdAt: 0, lastVisitedAt: 4 * 60000, activationCount: 2, activationTimestamps: [60000, 4 * 60000], totalFocusMs: 3000,
      sessionCount: 2, domain: 'a.com', redirectCount: 1 },
    2: { createdAt: 0, lastVisitedAt: 0, domain: 'a.com' },
    3: { createdAt: 0, lastVisitedAt: 0, domain: 'b.com' },
  };
  assert.strictEqual(tabFeatures(tracking[1], tracking, now, 5000).avgFocusPerVisit, 2500);
  const bare = tabFeatures(tracking[3], tracking, now);
  assert.deepStrictEqual([bare.activationCount, bare.avgFocusPerVisit, bare.sessionCount, bare.redirectCount, bare.domainTabCount,
    bare.avgGapMinutes, bare.maxGapMinutes], [0, 0, 1, 0, 1, 0, 0]);
});

await check('classifier: centroid and distance over the contract\'s feature keys', () => {
  const c = centroid([{ features: { ageMinutes: 2, idleMinutes: 4 } }, { features: { ageMinutes: 4 } }, {}]);
  assert.deepStrictEqual([c.ageMinutes, c.idleMinutes, c.redirectCount], [2, 4 / 3, 0]);
  assert.deepStrictEqual(Object.keys(c), KEYS);
  assert.deepStrictEqual(centroid([]), zero());
  assert.strictEqual(distance(zero(), { ...zero(), ageMinutes: 3, idleMinutes: 4 }), 5);
});

await check('classifier: the hog list is the contract\'s, tried in its order', () => {
  for (const [pattern, reason] of Object.entries(RULES.hogPatterns)) {
    assert.strictEqual(hogReason(`https://${pattern}/some/page`), reason, pattern);
  }
  assert.strictEqual(hogReason('https://console.cloud.google.com/home'), null, 'only the heavy GCP pages');
  assert.strictEqual(hogReason(undefined), null);
  assert.strictEqual(hogReason(''), null);
});

finish('core-classifier');
