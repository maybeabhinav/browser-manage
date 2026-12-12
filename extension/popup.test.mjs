// Run: node extension/popup.test.mjs
// The popup (preview.js) under a minimal DOM + chrome stub: its pure helpers (stale, disposable, duplicates,
// temperature, escaping) and what it renders, including a hostile tab title that must stay text.
import assert from 'node:assert';

const MIN = 60000, HOUR = 60 * MIN;
const NOW = 1_000_000_000_000;
Date.now = () => NOW;

// Fake elements: enough of the DOM API for preview.js (ids are created on first use)
const els = {};
const element = () => ({
  textContent: '', innerHTML: '', value: '', disabled: false, style: {}, dataset: {}, on: {},
  classList: { add() {}, remove() {}, toggle() {}, contains: () => false },
  addEventListener(type, fn) { this.on[type] = fn; },
  closest() { return (this.parent ??= element()); },
  querySelector: () => null,
});
globalThis.document = { getElementById: id => (els[id] ??= element()), querySelectorAll: () => [] };

const HOSTILE = '"><img src=x onerror=alert(1)>';
const tabs = [
  { id: 1, title: HOSTILE, url: 'https://evil.example/"><script>', groupId: -1, groupInfo: null },
  { id: 2, title: 'Docs', url: 'https://docs.example/a', groupId: 9, groupInfo: { title: '<b>grp</b>', color: 'red' } },
  { id: 3, title: 'Docs again', url: 'https://docs.example/a', groupId: -1, groupInfo: null },
  { id: 4, title: 'New tab', url: 'edge://newtab/', groupId: -1, groupInfo: null },
];
const tracking = {
  1: { createdAt: NOW - 5 * HOUR, lastVisitedAt: NOW - 3 * HOUR, domain: 'evil.example' },
  2: { createdAt: NOW - HOUR, lastVisitedAt: NOW - 10 * MIN, domain: 'docs.example' },
  3: { createdAt: NOW - 30 * HOUR, lastVisitedAt: NOW - 25 * HOUR, domain: 'docs.example' },
};
const sent = [];
let tabsReply = tabs; // the worker's answer to getTabs
globalThis.chrome = {
  runtime: { sendMessage: async msg => {
    sent.push(msg);
    return { getTabs: tabsReply, closeTabs: { closed: msg.tabIds?.length } }[msg.action];
  }, getURL: path => `chrome-extension://bm-test${path}` },
  storage: { local: {
    get: async () => ({ profileId: 'abcd1234', profileName: 'work', tabTracking: tracking, decisionLog: [], scriptAllowlist: ['github.com'] }),
    set: async () => {},
  } },
  tabs: { remove: async () => {}, update: async () => {} },
  windows: { update: async () => {} },
};

const popup = await import('./preview.js');
const { findStale, computeDisposable, findDuplicates, temperature, escapeHtml, getDomain } = popup;
// init() (tabs, storage) awaits only the stubs' promises: they have all settled once the event loop gets to an immediate
await new Promise(r => setImmediate(r));

// Escaping: every character that could end an attribute or open a tag
assert.strictEqual(escapeHtml(HOSTILE), '&quot;&gt;&lt;img src=x onerror=alert(1)&gt;');
assert.strictEqual(escapeHtml('a & b'), 'a &amp; b');
assert.strictEqual(escapeHtml(''), '');
assert.strictEqual(escapeHtml(undefined), '');
assert.strictEqual(getDomain('https://www.a.example:8080/x?y'), 'www.a.example');
assert.strictEqual(getDomain('not a url'), 'not a url');
assert.strictEqual(getDomain(undefined), '');
console.log('PASS escapeHtml and getDomain');

// What init() rendered: the hostile title, URL and group name show as text, never as markup
const list = els['tab-list'].innerHTML;
assert.ok(list.includes('&quot;&gt;&lt;img src=x onerror=alert(1)&gt;'), list);
assert.ok(!/<img src=x|<script>|<b>grp/.test(list), 'untrusted strings reached the HTML unescaped');
assert.ok(list.includes('&lt;b&gt;grp&lt;/b&gt;'), 'group name escaped');
// Favicons: the browser's cached icon of each http(s) page through the extension's own _favicon URL (page URL encoded,
// then escaped), none for a browser page; no request goes to a site or a favicon service
assert.ok(!/google\.com|s2\/favicons/.test(list), 'tab hosts sent to a favicon service');
const icon = u => `chrome-extension://bm-test/_favicon/?pageUrl=${encodeURIComponent(u)}&amp;size=16`;
assert.deepStrictEqual([...list.matchAll(/<img class="favicon" src="([^"]*)">/g)].map(m => m[1]),
  [icon('https://evil.example/"><script>'), icon('https://docs.example/a'), icon('https://docs.example/a')]);
assert.strictEqual((list.match(/<span class="favicon"><\/span>/g) || []).length, 1);
assert.strictEqual((list.match(/class="tab-item"/g) || []).length, 4);
assert.strictEqual(els['stat-total'].textContent, 4);
assert.strictEqual(els['stat-groups'].textContent, 1);
assert.strictEqual(els['profile-badge'].textContent.endsWith('abcd1234'), true);
assert.strictEqual(els['profile-name'].value, 'work');
assert.deepStrictEqual(sent.map(m => m.action), ['getTabs']);
assert.strictEqual(els['stat-stale'].textContent, 2);
// Switching views re-renders with the tracking data: Stale lists 1 (idle 3h, warm) and 3 (idle 25h, cold); All adds 2 (hot)
const show = view => els['tabs-nav'].on.click({ target: { closest: () => ({ dataset: { view }, classList: { add() {} } }) } });
show('stale');
assert.deepStrictEqual([...els['tab-list'].innerHTML.matchAll(/data-tab-id="(\d+)">\n/g)].map(m => +m[1]), [1, 3]);
assert.ok(/badge-warm/.test(els['tab-list'].innerHTML) && /3h idle/.test(els['tab-list'].innerHTML) && /25h idle/.test(els['tab-list'].innerHTML));
show('all');
assert.ok(['hot', 'warm', 'cold'].every(c => els['tab-list'].innerHTML.includes(`badge-${c}`)), els['tab-list'].innerHTML);
console.log('PASS rendered list: hostile title, URL and group name escaped; stats; views with temperature and idle badges');

// Temperature: hot up to 2h idle, warm up to a day, cold up to a week, then frozen
assert.deepStrictEqual([0, 120, 121, 1440, 1441, 10080, 10081].map(temperature), ['hot', 'hot', 'warm', 'warm', 'cold', 'cold', 'frozen']);

// Stale: tracked tabs idle over 2h, with their idle minutes; untracked tabs aren't stale
assert.deepStrictEqual(findStale(tabs, tracking).map(t => [t.id, t.idle_mins]), [[1, 180], [3, 1500]]);
assert.deepStrictEqual(findStale(tabs, {}), []);

// Duplicates: every new-tab page, and each repeat of a URL after its first (exact URL, hash included)
assert.deepStrictEqual(findDuplicates(tabs), [3, 4]);
assert.deepStrictEqual(findDuplicates([{ id: 1, url: 'https://a/#x' }, { id: 2, url: 'https://a/#y' }, { id: 3, url: 'about:blank' }]), [3]);
console.log('PASS temperature, findStale, findDuplicates');

// Disposable: nothing until 30 closed + kept decisions (the server's cold start too); then tabs nearer the closed
// centroid, most likely first. Closed and kept tabs were equally old; closed ones had sat idle for ~10h, kept ones were
// visited often
const decision = (outcome, idleMinutes, activationCount) => ({ outcome, features: { ageMinutes: 700, idleMinutes, activationCount } });
const closedLog = Array.from({ length: 20 }, (_, i) => decision('closed', 600 + i, 0));
const keptLog = Array.from({ length: 10 }, (_, i) => decision('kept', 5 + i, 12));
assert.deepStrictEqual(computeDisposable(tabs, tracking, [...closedLog, ...keptLog.slice(1)]), []);
assert.deepStrictEqual(computeDisposable(tabs, tracking, [...closedLog.slice(1), ...keptLog]), []);
const entry = (idleMin, activationCount = 0) => ({ createdAt: NOW - 700 * MIN, lastVisitedAt: NOW - idleMin * MIN, activationCount });
const ageTracking = { 11: entry(700), 12: entry(3, 12), 13: entry(400) };
// Nor with one outcome only, however many: every close logs 'closed', but 'kept' comes only from browser_record_cleanup,
// and the empty class's centroid (all zeros) flagged tabs far from any closed one (15: 25h old, used an hour ago, at 0.61)
const oneClass = { ...ageTracking, 15: { createdAt: NOW - 1500 * MIN, lastVisitedAt: NOW - 60 * MIN, activationCount: 5 } };
const fourTabs = [{ id: 11 }, { id: 12 }, { id: 13 }, { id: 15 }];
assert.deepStrictEqual(computeDisposable(fourTabs, oneClass, [...closedLog, ...closedLog.slice(10)]), []);
assert.deepStrictEqual(computeDisposable(fourTabs, oneClass, Array.from({ length: 40 }, () => decision('kept', 5, 12))), []);
const d = computeDisposable([{ id: 11 }, { id: 12 }, { id: 13 }, { id: 14 }], ageTracking, [...closedLog, ...keptLog]);
assert.deepStrictEqual(d.map(x => x.id), [11, 13], JSON.stringify(d));
assert.ok(d[0].dispose_probability > d[1].dispose_probability && d[1].dispose_probability > 0.6);
// 30 decisions with few of one outcome are enough (the old rule wanted 10 closed and 5 kept, and showed nothing here)
assert.deepStrictEqual(computeDisposable([{ id: 11 }, { id: 12 }, { id: 13 }], ageTracking, [...closedLog, ...closedLog.slice(0, 7), ...keptLog.slice(0, 3)])
  .map(x => x.id), [11, 13]);
console.log('PASS computeDisposable: cold start (30 decisions, both outcomes), nearest centroid over 0.6, sorted');

// Close duplicates button: closes through the worker (drag retry, logged as the extension's close) and drops the rows
await els['btn-dupes'].on.click();
assert.deepStrictEqual(sent.at(-1), { action: 'closeTabs', tabIds: [3, 4] });
assert.strictEqual(els['stat-total'].textContent, 2);
assert.strictEqual(els['toast'].textContent, 'Closed 2 duplicate tabs');
console.log('PASS close-duplicates button');

// A failed tab listing shows its error, never an empty list ("No all tabs found"); no tabs at all is said plainly
tabsReply = { error: 'the worker is gone' };
await els['btn-refresh'].on.click();
assert.deepStrictEqual([els['tab-list'].innerHTML, els['toast'].textContent],
  ['<div class="empty">Error: the worker is gone</div>', 'Error: the worker is gone']);
tabsReply = [];
await els['btn-refresh'].on.click();
assert.deepStrictEqual([els['tab-list'].innerHTML, els['toast'].textContent], ['<div class="empty">No tabs found</div>', 'Refreshed']);
console.log('PASS a failed listing shows its error; no tabs says so');

process.exit(0); // the toast timer would otherwise keep node alive for 2s
