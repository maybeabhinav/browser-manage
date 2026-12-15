// Run: node extension/test/unit/popup_state.test.mjs
// 3.5.0's popup test assertions on the popup's pure helpers (architecture.md §4.8: re-homed from its preview page's test),
// against popup/state.js: temperature thresholds, stale tabs and their idle minutes, duplicates (the first of a URL
// kept), and the dispose classifier's cold start and picks. The DOM flows (stats, views, close duplicates, refresh)
// are test/chrome/popup.test.mjs's.
import assert from 'node:assert';
import console from 'node:console';
import { dirname, join, resolve } from 'node:path';
import process from 'node:process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { RULES } from '../../src/gen/contract.js';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');
const { temperature, findStale, findDuplicates, computeDisposable } = await import(pathToFileURL(join(ROOT, 'extension/popup/state.js')).href);
const MIN = 60000, HOUR = 60 * MIN;
const NOW = 1_000_000_000_000;

const tabs = [
  { id: 1, title: 't', url: 'https://evil.example/"><script>', groupId: -1 },
  { id: 2, title: 'Docs', url: 'https://docs.example/a', groupId: 9 },
  { id: 3, title: 'Docs again', url: 'https://docs.example/a', groupId: -1 },
  { id: 4, title: 'New tab', url: 'edge://newtab/', groupId: -1 },
];
const tracking = {
  1: { createdAt: NOW - 5 * HOUR, lastVisitedAt: NOW - 3 * HOUR, domain: 'evil.example' },
  2: { createdAt: NOW - HOUR, lastVisitedAt: NOW - 10 * MIN, domain: 'docs.example' },
  3: { createdAt: NOW - 30 * HOUR, lastVisitedAt: NOW - 25 * HOUR, domain: 'docs.example' },
};

// Temperature: hot up to 2h idle, warm up to a day, cold up to a week, then frozen
assert.deepStrictEqual([0, 120, 121, 1440, 1441, 10080, 10081].map(temperature), ['hot', 'hot', 'warm', 'warm', 'cold', 'cold', 'frozen']);
console.log('ok   temperature: hot ≤ 120 min idle, warm ≤ a day, cold ≤ a week, then frozen');

// Stale: tracked tabs idle over the stale hours (rules.json), with their idle minutes; untracked tabs aren't stale
assert.deepStrictEqual(findStale(tabs, tracking, NOW, RULES.staleHours).map(t => [t.id, t.idle_mins]), [[1, 180], [3, 1500]]);
assert.deepStrictEqual(findStale(tabs, {}, NOW, RULES.staleHours), []);
console.log('ok   findStale: tracked tabs idle over the stale hours, with idle minutes; untracked never');

// Duplicates: every new-tab page, and each repeat of a URL after its first (exact URL, hash included): the first stays
assert.deepStrictEqual(findDuplicates(tabs), [3, 4]);
assert.deepStrictEqual(findDuplicates([{ id: 1, url: 'https://a/#x' }, { id: 2, url: 'https://a/#y' }, { id: 3, url: 'about:blank' }]), [3]);
assert.deepStrictEqual(findDuplicates([{ id: 5, url: 'https://a/' }, { id: 6, url: 'https://a/' }, { id: 7, url: 'https://a/' }]), [6, 7]);
console.log('ok   findDuplicates: new-tab pages and repeats after the first of each URL');

// Disposable: nothing until the cold start (30 closed + kept decisions, both outcomes); then tabs nearer the closed
// centroid over the threshold, most likely first. Closed and kept tabs were equally old; closed ones had sat idle for
// ~10h, kept ones were visited often
const decision = (outcome, idleMinutes, activationCount) => ({ outcome, features: { ageMinutes: 700, idleMinutes, activationCount } });
const closedLog = Array.from({ length: 20 }, (_, i) => decision('closed', 600 + i, 0));
const keptLog = Array.from({ length: 10 }, (_, i) => decision('kept', 5 + i, 12));
assert.strictEqual(closedLog.length + keptLog.length, RULES.coldStart.decisions, 'the fixture sits at the cold start');
assert.deepStrictEqual(computeDisposable(tabs, tracking, [...closedLog, ...keptLog.slice(1)], NOW), []);
assert.deepStrictEqual(computeDisposable(tabs, tracking, [...closedLog.slice(1), ...keptLog], NOW), []);
const entry = (idleMin, activationCount = 0) => ({ createdAt: NOW - 700 * MIN, lastVisitedAt: NOW - idleMin * MIN, activationCount });
const ageTracking = { 11: entry(700), 12: entry(3, 12), 13: entry(400) };
// Nor with one outcome only, however many: the empty class's centroid (all zeros) flagged tabs far from any closed one
const oneClass = { ...ageTracking, 15: { createdAt: NOW - 1500 * MIN, lastVisitedAt: NOW - 60 * MIN, activationCount: 5 } };
const fourTabs = [{ id: 11 }, { id: 12 }, { id: 13 }, { id: 15 }];
assert.deepStrictEqual(computeDisposable(fourTabs, oneClass, [...closedLog, ...closedLog.slice(10)], NOW), []);
assert.deepStrictEqual(computeDisposable(fourTabs, oneClass, Array.from({ length: 40 }, () => decision('kept', 5, 12)), NOW), []);
const d = computeDisposable([{ id: 11 }, { id: 12 }, { id: 13 }, { id: 14 }], ageTracking, [...closedLog, ...keptLog], NOW);
assert.deepStrictEqual(d.map(x => x.id), [11, 13], JSON.stringify(d));
assert.ok(d[0].dispose_probability > d[1].dispose_probability && d[1].dispose_probability > RULES.disposeThreshold);
// 30 decisions with few of one outcome are enough
assert.deepStrictEqual(computeDisposable([{ id: 11 }, { id: 12 }, { id: 13 }], ageTracking,
  [...closedLog, ...closedLog.slice(0, 7), ...keptLog.slice(0, 3)], NOW).map(x => x.id), [11, 13]);
console.log('ok   computeDisposable: cold start (30 decisions, both outcomes), nearest centroid over the threshold, sorted');
process.exit(0);
