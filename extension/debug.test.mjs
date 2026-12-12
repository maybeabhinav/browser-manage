// Run: node extension/debug.test.mjs
// Folds fake CDP events through the console/network reducer; no browser needed.
import assert from 'node:assert';
import { useVirtualClock } from './virtual-clock.mjs';

// Timers and Date on a virtual clock: the one-shot capture's 150ms timer and the 30ms wait before stopping it are
// virtual, so their order is the same on every run (real ones raced on a busy machine)
const clock = useVirtualClock();

const listener = () => ({ addListener() {} });
const eventFns = []; // CDP events, delivered like chrome.debugger.onEvent does
const emit = (tabId, method, params) => eventFns.forEach(fn => fn({ tabId }, method, params));
globalThis.chrome = { debugger: { onDetach: listener(), onEvent: { addListener: fn => eventFns.push(fn) } }, tabs: { onRemoved: listener() }, scripting: {} };

const { newCapture, reduceEvent, isPageMessage, DEBUG_BUFFER_CAP, debugCapture, readConsole, readNetwork } = await import('./src/debug.js');

const cap = newCapture(0);
const str = v => ({ type: 'string', value: v });

// Console: mixed args, object preview, warning/assert levels, stack location
reduceEvent(cap, 'Runtime.consoleAPICalled', { type: 'log', timestamp: 1, args: [str('hello'), { type: 'number', value: 42 },
  { type: 'object', description: 'Object', preview: { properties: [{ name: 'a', type: 'number', value: '1' }, { name: 'b', type: 'string', value: 'x' }] } }],
  stackTrace: { callFrames: [{ url: 'https://t/app.js', lineNumber: 9 }] } });
reduceEvent(cap, 'Runtime.consoleAPICalled', { type: 'warning', args: [str('careful')] });
reduceEvent(cap, 'Runtime.consoleAPICalled', { type: 'assert', args: [str('nope')] });
reduceEvent(cap, 'Runtime.consoleAPICalled', { type: 'log', args: [{ type: 'object', subtype: 'array', description: 'Array(2)', preview: { properties: [{ name: '0', type: 'number', value: '1' }, { name: '1', type: 'number', value: '2' }] } }] });
reduceEvent(cap, 'Runtime.exceptionThrown', { timestamp: 5, exceptionDetails: { text: 'Uncaught', url: 'https://t/x.js', lineNumber: 2, exception: { description: 'TypeError: boom\n    at x.js:3' } } });
reduceEvent(cap, 'Log.entryAdded', { entry: { source: 'network', level: 'error', text: 'Failed to load resource: 404', url: 'https://t/missing.png' } });
assert.deepStrictEqual(cap.console.map(e => e.level), ['log', 'warning', 'error', 'log', 'error', 'error']);
assert.strictEqual(cap.console[0].text, 'hello 42 {a: 1, b: "x"}');
assert.strictEqual(cap.console[0].line, 10);
assert.strictEqual(cap.console[3].text, '[1, 2]');
assert.match(cap.console[4].text, /TypeError: boom/);
assert.strictEqual(cap.console[4].source, 'exception');
assert.strictEqual(cap.console[5].source, 'network');

// Another extension wrapping console.log: the page's frame (not the wrapper's) is the location, so page_only keeps it
const wrapped = newCapture(0);
reduceEvent(wrapped, 'Runtime.consoleAPICalled', { type: 'log', args: [str('page log')],
  stackTrace: { callFrames: [{ url: 'chrome-extension://abc/hook.js', lineNumber: 0 }, { url: 'https://t/app.js', lineNumber: 4 }] } });
reduceEvent(wrapped, 'Runtime.consoleAPICalled', { type: 'log', args: [str('ext log')],
  stackTrace: { callFrames: [{ url: 'chrome-extension://abc/hook.js', lineNumber: 0 }, { url: 'chrome-extension://abc/main.js', lineNumber: 9 }] } });
reduceEvent(wrapped, 'Runtime.consoleAPICalled', { type: 'log', args: [str('replayed page log')],
  stackTrace: { callFrames: [{ url: 'chrome-extension://abc/hook.js', lineNumber: 0 }] } });
assert.deepStrictEqual(wrapped.console.map(e => [e.url, e.line, isPageMessage(e)]),
  [['https://t/app.js', 5, true], ['chrome-extension://abc/hook.js', 1, false], ['chrome-extension://abc/hook.js', 1, true]]);

// Network: full lifecycle, redirect reuse of the requestId, failure, response for an unseen id
reduceEvent(cap, 'Network.requestWillBeSent', { requestId: 'r1', request: { method: 'GET', url: 'https://t/api' }, type: 'Fetch', timestamp: 10, wallTime: 1000 });
reduceEvent(cap, 'Network.responseReceived', { requestId: 'r1', response: { status: 200, statusText: 'OK', mimeType: 'application/json' } });
reduceEvent(cap, 'Network.loadingFinished', { requestId: 'r1', timestamp: 10.25, encodedDataLength: 512 });
let r1 = cap.network.get('r1');
assert.deepStrictEqual([r1.method, r1.status, r1.mime, r1.size, r1.durationMs, r1.ts], ['GET', 200, 'application/json', 512, 250, 1000000]);

reduceEvent(cap, 'Network.requestWillBeSent', { requestId: 'r2', request: { method: 'GET', url: 'http://t/old' }, type: 'Document', timestamp: 20 });
reduceEvent(cap, 'Network.requestWillBeSent', { requestId: 'r2', request: { method: 'GET', url: 'https://t/new' }, type: 'Document', timestamp: 20.1, redirectResponse: { status: 301 } });
reduceEvent(cap, 'Network.loadingFailed', { requestId: 'r2', timestamp: 20.5, errorText: 'net::ERR_CONNECTION_RESET' });
const r2 = cap.network.get('r2');
assert.deepStrictEqual([r2.url, r2.redirects, r2.error, r2.durationMs], ['https://t/new', 1, 'net::ERR_CONNECTION_RESET', 400]);

reduceEvent(cap, 'Network.loadingFailed', { requestId: 'r3', timestamp: 1, errorText: 'x', blockedReason: 'csp', canceled: true });
assert.deepStrictEqual([cap.network.get('r3').error, cap.network.get('r3').canceled], ['blocked: csp', true]);
reduceEvent(cap, 'Network.responseReceived', { requestId: 'late', response: { status: 500, url: 'https://t/late' }, type: 'XHR' });
assert.deepStrictEqual([cap.network.get('late').url, cap.network.get('late').status], ['https://t/late', 500]);

// Untracked events are ignored
assert.strictEqual(reduceEvent(cap, 'Network.dataReceived', { requestId: 'r1' }), false);

// Ring caps: oldest dropped, counted
const big = newCapture(0);
for (let i = 0; i < DEBUG_BUFFER_CAP + 7; i++) {
  reduceEvent(big, 'Runtime.consoleAPICalled', { type: 'log', args: [str(`m${i}`)] });
  reduceEvent(big, 'Network.requestWillBeSent', { requestId: `q${i}`, request: { method: 'GET', url: `https://t/${i}` }, timestamp: i });
}
assert.strictEqual(big.console.length, DEBUG_BUFFER_CAP);
assert.strictEqual(big.console[0].text, 'm7');
assert.strictEqual(big.network.size, DEBUG_BUFFER_CAP);
assert.ok(!big.network.has('q0') && big.network.has(`q${DEBUG_BUFFER_CAP + 6}`));
assert.deepStrictEqual(big.dropped, { console: 7, network: 7 });

// A one-shot capture's timer ends only its own capture: stopped early and replaced by a persistent one, the
// persistent one keeps running
Object.assign(chrome.debugger, { attach: async () => {}, detach: async () => {}, getTargets: async () => [], sendCommand: async () => ({}) });
chrome.tabs.get = async id => ({ id, status: 'complete', url: 'https://example.com/' });
const oneShot = debugCapture(9, { mode: 'start', durationMs: 150 });
await new Promise(r => setTimeout(r, 30));
assert.strictEqual((await debugCapture(9, { mode: 'stop' })).stopped, true);
assert.strictEqual((await debugCapture(9, { mode: 'start' })).capturing, true);
const shot = await oneShot;
assert.deepStrictEqual([shot.superseded, shot.stopped], [true, false], JSON.stringify(shot));
assert.strictEqual((await debugCapture(9, { mode: 'status' })).capturing, true, 'the persistent capture survives the old timer');
await debugCapture(9, { mode: 'stop' });

// limit: the newest `limit` entries; 0 (or less) returns none, never all of them
await debugCapture(10, { mode: 'start' });
for (let i = 0; i < 3; i++) {
  emit(10, 'Runtime.consoleAPICalled', { type: 'log', args: [str(`m${i}`)] });
  emit(10, 'Network.requestWillBeSent', { requestId: `n${i}`, request: { method: 'GET', url: `https://t/${i}` }, timestamp: i });
}
for (const [limit, want] of [[2, ['m1', 'm2']], [0, []], [-1, []], [undefined, ['m0', 'm1', 'm2']]]) {
  const c = await readConsole(10, { limit });
  const n = await readNetwork(10, { limit });
  assert.deepStrictEqual([c.matched, c.messages.map(m => m.text)], [3, want], `console limit ${limit}`);
  assert.deepStrictEqual([n.matched, n.requests.map(q => q.requestId)], [3, want.map(m => m.replace('m', 'n'))], `network limit ${limit}`);
}
await debugCapture(10, { mode: 'stop' });

// clear=true empties the buffer and its drop count: the next read reports only drops since the clear
await debugCapture(11, { mode: 'start' });
for (let i = 0; i < DEBUG_BUFFER_CAP + 3; i++) {
  emit(11, 'Runtime.consoleAPICalled', { type: 'log', args: [str(`c${i}`)] });
  emit(11, 'Network.requestWillBeSent', { requestId: `c${i}`, request: { method: 'GET', url: `https://t/${i}` }, timestamp: i });
}
assert.deepStrictEqual([(await readConsole(11, { clear: true })).dropped, (await readNetwork(11, { clear: true })).dropped], [3, 3]);
const [c, n] = [await readConsole(11, {}), await readNetwork(11, {})];
assert.deepStrictEqual([c.total, c.dropped, n.total, n.dropped], [0, 0, 0, 0]);
await debugCapture(11, { mode: 'stop' });

console.log('debug reducer, one-shot ownership, read limits and clear OK');
clock.stop();
