// Run: node extension/test/component/features-debug-events.test.mjs
// features/debug/events.js's CDP event reducer (architecture.md §2.1 L3) through dispatch on FakeChrome: a capture folds the debugger's
// console and network events into entries, read back with readConsole / readNetwork. Console arguments read as text
// (object and array previews included), levels as the capture lists them, lines counted from 1, the page's own frame as
// the location when another extension wraps console.*; a request's lifecycle (status, size, duration, redirects,
// failures, a response for a request never seen); events it doesn't track change nothing. Ported from BASE's
// debug.test.mjs reducer cases.
import assert from 'node:assert';
import { startWorker, check, finish, text, someTabs } from './dispatch-kit.mjs';

const { fake, call } = await startWorker({ tabs: someTabs(5, 8) });
// The reducer itself, for what only it answers (whether an event is one it tracks)
const { newCapture, reduceEvent } = await import('../../src/features/debug/events.js');

const str = v => ({ type: 'string', value: v });
const startCapture = async tabId => {
  const r = await call('debugCapture', { tabId, mode: 'start' });
  assert.strictEqual(r.capturing, true, text(r));
};
// Every console entry the capture holds, the page's own and the rest
const allConsole = async tabId => (await call('readConsole', { tabId, pageOnly: false, limit: 500 })).messages;
const requestsOf = async tabId => (await call('readNetwork', { tabId, limit: 500 })).requests;
const request = async (tabId, id) => (await requestsOf(tabId)).find(r => r.requestId === id);

// Tab 5: mixed args, an object preview, warning/assert levels, an array preview, an exception, a Log entry
await startCapture(5);
fake.cdpEvent(5, 'Runtime.consoleAPICalled', {
  type: 'log', timestamp: 1, args: [str('hello'), { type: 'number', value: 42 }, {
    type: 'object', description: 'Object',
    preview: { properties: [{ name: 'a', type: 'number', value: '1' }, { name: 'b', type: 'string', value: 'x' }] },
  }],
  stackTrace: { callFrames: [{ url: 'https://t/app.js', lineNumber: 9 }] },
});
fake.cdpEvent(5, 'Runtime.consoleAPICalled', { type: 'warning', timestamp: 2, args: [str('careful')] });
fake.cdpEvent(5, 'Runtime.consoleAPICalled', { type: 'assert', timestamp: 3, args: [str('nope')] });
fake.cdpEvent(5, 'Runtime.consoleAPICalled', { type: 'log', timestamp: 4, args: [{
  type: 'object', subtype: 'array', description: 'Array(2)',
  preview: { properties: [{ name: '0', type: 'number', value: '1' }, { name: '1', type: 'number', value: '2' }] },
}] });
fake.cdpEvent(5, 'Runtime.exceptionThrown', { timestamp: 5, exceptionDetails: {
  text: 'Uncaught', url: 'https://t/x.js', lineNumber: 2, exception: { description: 'TypeError: boom\n    at x.js:3' },
} });
fake.cdpEvent(5, 'Log.entryAdded', { entry: {
  source: 'network', level: 'error', text: 'Failed to load resource: 404', url: 'https://t/missing.png', lineNumber: 0,
  timestamp: 6,
} });

await check('console arguments read as text: strings as they are, numbers, an object preview as {a: 1, b: "x"}', async () => {
  const m = await allConsole(5);
  assert.strictEqual(m[0].text, 'hello 42 {a: 1, b: "x"}', text(m[0]));
});

await check('... and an array preview as [1, 2]', async () => {
  assert.strictEqual((await allConsole(5))[3].text, '[1, 2]');
});

await check('levels: warning stays warning, assert is an error; an exception and a Log entry are entries of their own', async () => {
  const m = await allConsole(5);
  assert.deepStrictEqual(m.map(e => e.level), ['log', 'warning', 'error', 'log', 'error', 'error'], text(m));
  assert.deepStrictEqual([m[4].source, m[4].text], ['exception', 'TypeError: boom\n    at x.js:3'], text(m[4]));
  assert.deepStrictEqual([m[5].source, m[5].text, m[5].url], ['network', 'Failed to load resource: 404', 'https://t/missing.png']);
});

await check('a location\'s line is counted from 1 (CDP counts from 0): console, exception and Log entry alike', async () => {
  const m = await allConsole(5);
  assert.deepStrictEqual([m[0].url, m[0].line], ['https://t/app.js', 10], text(m[0]));
  assert.deepStrictEqual([m[4].url, m[4].line], ['https://t/x.js', 3], text(m[4]));
  assert.strictEqual(m[5].line, 1, 'line 0 is line 1, not dropped');
});

// Tab 6: another extension wraps console.log, so its frame is on top of the page's call
await startCapture(6);
const hook = { url: 'chrome-extension://abc/hook.js', lineNumber: 0 };
fake.cdpEvent(6, 'Runtime.consoleAPICalled', { type: 'log', timestamp: 1, args: [str('page log')],
  stackTrace: { callFrames: [hook, { url: 'https://t/app.js', lineNumber: 4 }] } });
fake.cdpEvent(6, 'Runtime.consoleAPICalled', { type: 'log', timestamp: 2, args: [str('ext log')],
  stackTrace: { callFrames: [hook, { url: 'chrome-extension://abc/main.js', lineNumber: 9 }] } });
// Logged before the capture started: replayed with only the top frame, so the page's call looks like the wrapper's
fake.cdpEvent(6, 'Runtime.consoleAPICalled', { type: 'log', timestamp: 3, args: [str('replayed page log')],
  stackTrace: { callFrames: [hook] } });

await check('behind a wrapping extension the page\'s frame (not the wrapper\'s) is the location', async () => {
  const m = await allConsole(6);
  assert.deepStrictEqual(m.map(e => [e.text, e.url, e.line]), [
    ['page log', 'https://t/app.js', 5], ['ext log', 'chrome-extension://abc/hook.js', 1],
    ['replayed page log', 'chrome-extension://abc/hook.js', 1],
  ], text(m));
});

await check('... so the page-only read keeps the page\'s log and a replayed one, and hides the extension\'s own', async () => {
  const r = await call('readConsole', { tabId: 6 });
  assert.deepStrictEqual([r.total, r.matched, r.hiddenNoise], [3, 2, 1], text(r));
  assert.deepStrictEqual(r.messages.map(e => e.text), ['page log', 'replayed page log']);
});

// Tab 7: a full request lifecycle, a redirect reusing its requestId, failures, a response for an id never seen
await startCapture(7);
fake.cdpEvent(7, 'Network.requestWillBeSent', { requestId: 'r1', request: { method: 'GET', url: 'https://t/api' }, type: 'Fetch',
  timestamp: 10, wallTime: 1000 });
fake.cdpEvent(7, 'Network.responseReceived', { requestId: 'r1', response: { status: 200, statusText: 'OK', mimeType: 'application/json' } });
fake.cdpEvent(7, 'Network.loadingFinished', { requestId: 'r1', timestamp: 10.25, encodedDataLength: 512 });
fake.cdpEvent(7, 'Network.requestWillBeSent', { requestId: 'r2', request: { method: 'GET', url: 'http://t/old' }, type: 'Document',
  timestamp: 20 });
fake.cdpEvent(7, 'Network.requestWillBeSent', { requestId: 'r2', request: { method: 'GET', url: 'https://t/new' }, type: 'Document',
  timestamp: 20.1, redirectResponse: { status: 301 } });
fake.cdpEvent(7, 'Network.loadingFailed', { requestId: 'r2', timestamp: 20.5, errorText: 'net::ERR_CONNECTION_RESET' });
fake.cdpEvent(7, 'Network.loadingFailed', { requestId: 'r3', timestamp: 1, errorText: 'x', blockedReason: 'csp', canceled: true });
fake.cdpEvent(7, 'Network.responseReceived', { requestId: 'late', response: { status: 500, url: 'https://t/late' }, type: 'XHR' });

await check('a finished request: method, status, mime, size, duration from its timestamps, ts from its wall time', async () => {
  const r1 = await request(7, 'r1');
  assert.deepStrictEqual([r1.method, r1.status, r1.mime, r1.size, r1.durationMs, r1.ts], ['GET', 200, 'application/json', 512, 250, 1000000],
    text(r1));
});

await check('a redirect keeps its requestId: the new url, one redirect counted; a failure has its error and duration', async () => {
  const r2 = await request(7, 'r2');
  assert.deepStrictEqual([r2.url, r2.redirects, r2.error, r2.durationMs], ['https://t/new', 1, 'net::ERR_CONNECTION_RESET', 400], text(r2));
});

await check('a blocked request\'s error names the reason; a canceled one says so', async () => {
  const r3 = await request(7, 'r3');
  assert.deepStrictEqual([r3.error, r3.canceled], ['blocked: csp', true], text(r3));
});

await check('a response for a request never seen is listed with the response\'s url and status', async () => {
  const late = await request(7, 'late');
  assert.deepStrictEqual([late.url, late.status], ['https://t/late', 500], text(late));
  assert.deepStrictEqual((await requestsOf(7)).map(r => r.requestId), ['r1', 'r2', 'r3', 'late']);
});

await check('events the capture doesn\'t track change nothing (the reducer says it ignored them)', async () => {
  const [requests, consoleTotal] = [text(await requestsOf(7)), (await call('readConsole', { tabId: 7, limit: 0 })).total];
  fake.cdpEvent(7, 'Network.dataReceived', { requestId: 'r1', dataLength: 10, encodedDataLength: 10 });
  fake.cdpEvent(7, 'Network.dataReceived', { requestId: 'r9', dataLength: 10, encodedDataLength: 10 });
  fake.cdpEvent(7, 'Page.loadEventFired', { timestamp: 30 });
  assert.strictEqual(text(await requestsOf(7)), requests);
  assert.strictEqual((await call('readConsole', { tabId: 7, limit: 0 })).total, consoleTotal);
  const cap = newCapture(0);
  assert.strictEqual(reduceEvent(cap, 'Network.dataReceived', { requestId: 'r1' }), false);
  assert.deepStrictEqual([cap.console.length, cap.network.size], [0, 0]);
  assert.strictEqual(reduceEvent(cap, 'Network.loadingFinished', { requestId: 'r1', timestamp: 1 }), true, 'a tracked one');
});

for (const tabId of [5, 6, 7]) await call('debugCapture', { tabId, mode: 'stop' });
finish('features-debug-events.test');
