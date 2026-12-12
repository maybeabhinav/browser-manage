// Run: node extension/download.test.mjs
// download.js against a chrome stub with no debugger: timeout_ms is one budget for finding the element and fetching it
// (the server's wait is timeout_ms plus a margin, not twice it).
import assert from 'node:assert';
import { useVirtualClock } from './virtual-clock.mjs';

// Timers and Date on a virtual clock: the 1.5s find and the 3s budget take virtual time, measured exactly
const clock = useVirtualClock();

const listener = () => ({ addListener() {}, removeListener() {} });
const FIND_MS = 1500; // how long finding the element by its text takes on this page
let pageEval = null; // the page's answer to its fetch; null: it never answers
const fetched = []; // urls the extension fetched itself
globalThis.fetch = async url => { fetched.push(String(url)); throw new TypeError('fetch failed'); };
globalThis.chrome = {
  tabs: { get: async id => ({ id, windowId: 1, active: true, status: 'complete', url: 'https://x.example/' }), onCreated: listener(), onUpdated: listener() },
  storage: { local: { get: async () => ({}), set: async () => {} } },
  scripting: {
    executeScript: async ({ func }) => {
      if (func.name === 'markByText') return new Promise(r => setTimeout(() => r([{ result: { selector: '[m]', matches: 1 } }]), FIND_MS));
      if (func.name === 'linkTarget') return [{ result: { url: 'https://x.example/statement.pdf' } }];
      if (func.name === 'pageEval') return pageEval ? [{ result: pageEval }] : new Promise(() => {});
      return [{ result: 'x.example' }]; // location.hostname, unmark
    },
  },
};
const { download } = await import('./src/download.js');

// The page's fetch gets what finding the link left of timeout_ms, not all of it again
const t0 = clock.elapsed();
const r = await download(1, { text: 'Statement', timeoutMs: 3000 });
const took = clock.elapsed() - t0;
assert.match(r.error, /^fetching https:\/\/x\.example\/statement\.pdf timed out after 3000ms; nothing written/, JSON.stringify(r));
// 1.5s to find, then the fetch gets the 1.5s left (all of timeout_ms again would end at 4.5s)
assert.ok(took >= 3000 && took < 3100, `download took ${took}ms for a 3000ms budget`);
console.log(`PASS one budget for finding and fetching (${took}ms for timeout_ms 3000)`);

// A blob: URL lives only in the page that made it: when the page's fetch fails, the extension doesn't fetch it itself
pageEval = { ok: true, s: JSON.stringify({ fetchError: 'TypeError: Failed to fetch' }), t: 'object' };
fetched.length = 0;
const blob = await download(1, { url: 'blob:https://x.example/0b1c', timeoutMs: 3000 });
assert.strictEqual(blob.error, 'fetching blob:https://x.example/0b1c failed in the page (TypeError: Failed to fetch) and from the '
  + 'extension (a blob: URL exists only inside the page that made it); nothing written', JSON.stringify(blob));
assert.deepStrictEqual(fetched, []);
// Any other url the page couldn't fetch, the extension fetches with the browser's cookies
await download(1, { url: 'https://x.example/a.pdf', timeoutMs: 3000 });
assert.deepStrictEqual(fetched, ['https://x.example/a.pdf']);
console.log('PASS a blob: url is never fetched by the extension; other urls are');

console.log('download OK');
clock.stop();
