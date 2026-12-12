// Run: node extension/test/unit/core-urls.test.mjs
// core/urls.js and core/numbers.js (spec §2.1 L0): which pages the browser keeps extensions out of (rules.browserPage
// in the contract), a URL's domain, the two url/pendingUrl precedences (the only place that reads pendingUrl), and the
// one clamp. Invariants U1–U2.
import assert from 'node:assert';
import { RULES } from '../../src/gen/contract.js';
import { isBrowserPage, domainOf, currentUrl, targetUrl } from '../../src/core/urls.js';
import { clampNumber } from '../../src/core/numbers.js';
import { check, finish } from './core-kit.mjs';

// URLs on both sides of the rule: browser schemes, the web stores, ordinary pages, odd input
const SAMPLES = [
  'about:blank', 'about:newtab', 'about:version', 'chrome://settings/', 'chrome://newtab/', 'edge://newtab/', 'edge://settings',
  'devtools://devtools/bundled/inspector.html', 'view-source:https://example.com/', 'chrome-untrusted://print/',
  'chrome-extension://abc/popup.html', 'https://chromewebstore.google.com/detail/x', 'https://chrome.google.com/webstore/detail/x',
  'https://microsoftedge.microsoft.com/addons/detail/x', 'https://microsoftedge.microsoft.com/other', 'https://example.com/',
  'http://localhost:8080/', 'file:///tmp/x.html', 'data:text/html,hi', 'https://google.com/chrome://x', 'https://about.com/',
];

await check('[U1] about:blank is not a browser page; the web stores are', () => {
  assert.strictEqual(isBrowserPage('about:blank'), false);
  for (const u of RULES.browserPage.except) assert.strictEqual(isBrowserPage(u), false, u);
  for (const u of ['https://chromewebstore.google.com/detail/abc', 'https://chrome.google.com/webstore/category/x',
    'https://microsoftedge.microsoft.com/addons/detail/y']) assert.strictEqual(isBrowserPage(u), true, u);
  for (const u of ['chrome://settings/', 'edge://newtab/', 'about:newtab', 'devtools://x', 'view-source:https://a.example/',
    'chrome-untrusted://x/']) assert.strictEqual(isBrowserPage(u), true, u);
  for (const u of ['https://example.com/', 'http://localhost/', 'https://microsoftedge.microsoft.com/other', 'https://about.com/']) {
    assert.strictEqual(isBrowserPage(u), false, u);
  }
});

await check('[U1] isBrowserPage is the contract\'s rule (pattern minus its exceptions) on every sample', () => {
  const re = new RegExp(RULES.browserPage.pattern);
  for (const u of SAMPLES) assert.strictEqual(isBrowserPage(u), re.test(u) && !RULES.browserPage.except.includes(u), u);
});

await check('[U1] no URL at all is no browser page', () => {
  for (const u of ['', null, undefined]) assert.strictEqual(isBrowserPage(u), false, String(u));
});

await check('[U2] domainOf strips a leading www. only', () => {
  assert.strictEqual(domainOf('https://www.example.com/x?q=1'), 'example.com');
  assert.strictEqual(domainOf('https://example.com/'), 'example.com');
  assert.strictEqual(domainOf('https://foowww.bar.com/'), 'foowww.bar.com');
  assert.strictEqual(domainOf('https://wwwx.com/'), 'wwwx.com');
  assert.strictEqual(domainOf('https://sub.www.example.com/'), 'sub.www.example.com');
  assert.strictEqual(domainOf('https://www.www.example.com/'), 'www.example.com', 'one www. only');
  assert.strictEqual(domainOf('http://www.localhost:8080/a'), 'localhost');
});

await check('[U2] domainOf of something that is not a URL is empty', () => {
  for (const u of ['', 'not a url', 'www.example.com', undefined, null]) assert.strictEqual(domainOf(u), '', String(u));
});

await check('urls: currentUrl is url, else pendingUrl; targetUrl is pendingUrl, else url', () => {
  const moving = { url: 'https://a.example/', pendingUrl: 'https://b.example/' };
  assert.strictEqual(currentUrl(moving), 'https://a.example/');
  assert.strictEqual(targetUrl(moving), 'https://b.example/');
  const fresh = { url: '', pendingUrl: 'https://b.example/' };
  assert.strictEqual(currentUrl(fresh), 'https://b.example/');
  assert.strictEqual(targetUrl(fresh), 'https://b.example/');
  const settled = { url: 'https://a.example/' };
  assert.strictEqual(currentUrl(settled), 'https://a.example/');
  assert.strictEqual(targetUrl(settled), 'https://a.example/');
});

await check('numbers: clampNumber clamps finite numbers and gives the default for anything else', () => {
  assert.strictEqual(clampNumber(5, 1, 10, 3), 5);
  assert.strictEqual(clampNumber(-4, 1, 10, 3), 1);
  assert.strictEqual(clampNumber(40, 1, 10, 3), 10);
  assert.strictEqual(clampNumber(1, 1, 10, 3), 1);
  assert.strictEqual(clampNumber(10, 1, 10, 3), 10);
  for (const v of [NaN, Infinity, -Infinity, '5', null, undefined, {}, [5], true]) {
    assert.strictEqual(clampNumber(v, 1, 10, 3), 3, String(v));
  }
});

finish('core-urls');
