// Run: node extension/test/component/features-download.test.mjs
// features/download.js (architecture.md §2.1 L3: download) through dispatch on FakeChrome. Page mode fetches with the page's own
// session through run_script's path; extension mode, when the page's fetch fails, fetches from the worker. DL1:
// timeout_ms (clamped into the contract's DOWNLOAD_TIMEOUT_MS range) is one budget for finding the element and both
// modes, so a slow find leaves the fetch only what is left and the call ends within it. DL2: the size cap is the
// contract's DOWNLOAD_MAX_BYTES in both modes (the page function is handed it, the worker applies it), and the
// extension never fetches a blob: URL, however the URL was given (it exists only inside the page that made it); a body
// past the cap is read only up to it, whatever its Content-Length said [R6-JS-4]. Only the script's own timeout is the
// download's: another timeout on its way (a debugger attach) falls back to extension mode [R7-J-2].
import assert from 'node:assert';
import { Buffer } from 'node:buffer';
import {
  DOWNLOAD_MAX_BYTES, DOWNLOAD_TIMEOUT_MS, DOWNLOAD_TIMEOUT_MS_MIN, DOWNLOAD_TIMEOUT_MS_MAX,
} from '../../src/gen/contract.js';
import { FOREIGN_FRAME } from '../harness/fake-chrome.mjs';
import { startWorker, check, finish, sleep, text, someTabs } from './dispatch-kit.mjs';

const world = { tabs: someTabs(5, 12) };
const { fake, call } = await startWorker(world);

const page = (id, path) => `https://site${id}.example${path}`;
// BASE's texts
const timedOut = (url, ms) => `fetching ${url} timed out after ${ms}ms; nothing written `
  + `(timeout_ms goes up to ${DOWNLOAD_TIMEOUT_MS_MAX})`;
const MB_CAP = Math.floor((DOWNLOAD_MAX_BYTES / (1024 * 1024)) * 10) / 10;
const tooBig = (url, n) => `${url} is ${n} bytes, over the ${MB_CAP} MB limit; nothing written`;
const BLOB_REFUSAL = 'a blob: URL exists only inside the page that made it';
const PAGE_FAILS = { pageDownload: { fetchError: 'TypeError: Failed to fetch' } };
const fetches = since => fake.log.slice(since).filter(e => e.api === 'fetch');
async function untilHeld(names, ms = 5000) {
  for (let t = 0; t < ms; t += 1) {
    if (names.some(n => fake.held(n) > 0)) return;
    await sleep(1);
  }
  throw new Error(`no call reached ${names.join(' or ')}`);
}

await check('[DL1] one budget for find and fetch: a slow find leaves the fetch the rest, ends in time', async () => {
  const budget = 3000, find = 1500;
  world.page = { pageDownload: { $hang: true } };
  // The find (the element's URL, read in the page) holds until released, whichever way it reaches the page
  const gates = ['scripting.executeScript', 'Runtime.evaluate'];
  gates.forEach(g => fake.hold(g));
  const t0 = Date.now();
  const run = call('download', { tabId: 5, selector: 'a.dl', timeoutMs: budget });
  try {
    await untilHeld(gates);
    await sleep(find);
  } finally {
    gates.forEach(g => fake.release(g));
  }
  try {
    const r = await run;
    const took = Date.now() - t0;
    assert.strictEqual(text(r), text({ error: timedOut(page(5, '/file.txt'), budget) }));
    assert.ok(took >= budget && took < budget + find / 2, `took ${took}ms for a ${budget}ms budget (find: ${find}ms)`);
  } finally {
    delete world.page;
  }
});

await check('[DL1] timeout_ms clamps into the contract\'s range (missing: default); the call ends there', async () => {
  world.page = { pageDownload: { $hang: true } };
  try {
    for (const [given, used] of [[DOWNLOAD_TIMEOUT_MS_MAX * 10, DOWNLOAD_TIMEOUT_MS_MAX], [1, DOWNLOAD_TIMEOUT_MS_MIN],
      [undefined, DOWNLOAD_TIMEOUT_MS]]) {
      const t0 = Date.now();
      const r = await call('download', { tabId: 6, url: '/slow.bin', timeoutMs: given });
      const took = Date.now() - t0;
      assert.strictEqual(text(r), text({ error: timedOut(page(6, '/slow.bin'), used) }), `timeoutMs ${given}`);
      assert.ok(took >= used && took < used + 500, `timeoutMs ${given}: took ${took}ms, budget ${used}ms`);
    }
  } finally {
    delete world.page;
  }
});

await check('[R7-J-2] [DL1] page mode: only the script\'s own timeout is the download\'s; an attach that never answers '
  + 'falls back to the extension\'s fetch', async () => {
  const url = page(11, '/file.txt');
  world.fetch = { [url]: { status: 200, headers: { 'content-type': 'text/plain' }, b64: 'aGVsbG8=' } };
  fake.hold('debugger.attach');
  const t0 = Date.now();
  try {
    const r = await call('download', { tabId: 11, url, timeoutMs: DOWNLOAD_TIMEOUT_MS_MAX });
    assert.strictEqual(text(r), text({ status: 200, mime: 'text/plain', url, disposition: null, bytes: 5,
      b64: 'aGVsbG8=', mode: 'extension' }));
    assert.ok(Date.now() - t0 < DOWNLOAD_TIMEOUT_MS_MAX / 2, `took ${Date.now() - t0}ms`);
  } finally {
    fake.release('debugger.attach');
    delete world.fetch;
  }
  // Without the debugger (another extension's frame), the page script's own timeout is still the download's
  world.errors = { 'debugger.attach': FOREIGN_FRAME };
  world.page = { pageEval: { $hang: true } };
  try {
    const budget = 2000;
    const r = await call('download', { tabId: 12, url: '/slow.bin', timeoutMs: budget });
    assert.strictEqual(text(r), text({ error: timedOut(page(12, '/slow.bin'), budget) }));
  } finally {
    delete world.errors;
    delete world.page;
  }
});

await check('[DL2] page mode: the page\'s fetch gets the contract\'s cap; a file over it is refused', async () => {
  const url = page(7, '/big.bin');
  let i = fake.log.length;
  await call('download', { tabId: 7, url: '/big.bin' });
  const sent = fake.log.slice(i).filter(e => e.fn === 'pageDownload');
  assert.strictEqual(sent.length, 1, text(fake.log.slice(i).map(e => e.fn ?? e.api)));
  assert.deepStrictEqual(sent[0].args, [url, DOWNLOAD_MAX_BYTES]);
  const over = DOWNLOAD_MAX_BYTES + 1;
  world.page = { pageDownload: { status: 200, mime: 'application/zip', url, disposition: null, tooBig: over } };
  i = fake.log.length;
  try {
    const r = await call('download', { tabId: 7, url: '/big.bin' });
    assert.strictEqual(text(r), text({ error: tooBig(url, over), status: 200 }));
    assert.deepStrictEqual(fetches(i), [], 'a refused file was fetched again by the extension');
  } finally {
    delete world.page;
  }
});

await check('[DL2] extension mode: a Content-Length over the contract\'s cap is refused, at it fetched', async () => {
  const url = 'https://files.example/a.bin';
  const reply = len => ({
    status: 200, b64: 'aGVsbG8=',
    headers: { 'content-type': 'application/octet-stream', 'content-length': String(len) },
  });
  world.page = PAGE_FAILS;
  try {
    world.fetch = { [url]: reply(DOWNLOAD_MAX_BYTES + 1) };
    let i = fake.log.length;
    const refused = await call('download', { tabId: 8, url });
    assert.strictEqual(text(refused), text({ error: tooBig(url, DOWNLOAD_MAX_BYTES + 1), status: 200 }));
    assert.strictEqual(fetches(i).length, 1, 'the extension did not try');
    world.fetch = { [url]: reply(DOWNLOAD_MAX_BYTES) };
    i = fake.log.length;
    assert.strictEqual(text(await call('download', { tabId: 8, url })), text({
      status: 200, mime: 'application/octet-stream', url, disposition: null, bytes: 5, b64: 'aGVsbG8=',
      mode: 'extension',
    }));
    assert.strictEqual(fetches(i).length, 1);
  } finally {
    delete world.page;
    delete world.fetch;
  }
});

// The worker's fetch answers url with a streamed body of these chunks (a function: made as they are pulled); other
// URLs go to FakeChrome's offline fetch. Returns the restore
function streamFetch(url, chunks, headers = {}, status = 200) {
  const fakeFetch = globalThis.fetch;
  globalThis.fetch = async u => {
    if (String(u) !== url) return fakeFetch(u);
    const next = typeof chunks === 'function' ? chunks : (list => () => list.shift())([...chunks]);
    const body = new ReadableStream({ pull(c) { const v = next(); if (v) c.enqueue(v); else c.close(); } },
      { highWaterMark: 0 });
    return new Response(body, { status, headers: { 'content-type': 'application/octet-stream', ...headers } });
  };
  return () => { globalThis.fetch = fakeFetch; };
}
const MIB_CHUNK = 1024 * 1024;
const stoppedAt = n => `is at least ${n} bytes (the read stopped there), over the ${MB_CAP} MB limit; nothing written`;

await check('[R6-JS-4] [DL2] extension mode: a body over the cap is read only up to the cap, with or without a '
  + 'Content-Length (a compressed one passes the check)', async () => {
  const total = DOWNLOAD_MAX_BYTES + 16 * MIB_CHUNK;
  const read = Math.ceil((DOWNLOAD_MAX_BYTES + 1) / MIB_CHUNK) * MIB_CHUNK;
  world.page = PAGE_FAILS;
  try {
    for (const headers of [{}, { 'content-length': '1000' }]) {
      const url = `https://files.example/stream-${Object.keys(headers).length}.bin`;
      let pulled = 0;
      const restore = streamFetch(url, () => (pulled < total ? (pulled += MIB_CHUNK, new Uint8Array(MIB_CHUNK)) : null),
        headers);
      try {
        const r = await call('download', { tabId: 9, url });
        assert.strictEqual(text(r), text({ error: `${url} ${stoppedAt(read)}`, status: 200 }), text(headers));
        assert.ok(pulled <= read + MIB_CHUNK, `read ${pulled} bytes of a ${total}-byte body`);
      } finally {
        restore();
      }
    }
  } finally {
    delete world.page;
  }
});

await check('[R6-JS-4] [DL2] a body in chunks of odd sizes comes back as its bytes (base64 across the chunk edges)', async () => {
  const url = 'https://files.example/odd.bin';
  const sizes = [1, 2, 4, 5, 7, 3, 1, 1, 8];
  let seed = 7;
  const chunks = sizes.map(n => Uint8Array.from({ length: n }, () => (seed = (seed * 31 + 17) % 251)));
  const want = Buffer.concat(chunks.map(c => Buffer.from(c)));
  world.page = PAGE_FAILS;
  const restore = streamFetch(url, chunks.map(c => c.slice()));
  try {
    const r = await call('download', { tabId: 9, url });
    assert.deepStrictEqual([r.bytes, r.b64, r.mode], [want.length, want.toString('base64'), 'extension'], text(r));
  } finally {
    restore();
    delete world.page;
  }
});

await check('[R7-J-md9] extension mode: an HTTP error\'s text body is read only as far as the start it quotes',
  async () => {
  const url = 'https://files.example/missing.html';
  const total = 16 * MIB_CHUNK;
  const page404 = new TextEncoder().encode(`<p>${'é'.repeat(MIB_CHUNK)}`).slice(0, MIB_CHUNK);
  let pulled = 0;
  world.page = PAGE_FAILS;
  const restore = streamFetch(url, () => (pulled < total ? (pulled += MIB_CHUNK, page404) : null),
    { 'content-type': 'text/html; charset=utf-8' }, 404);
  try {
    const r = await call('download', { tabId: 9, url });
    assert.strictEqual(text(r), text({ error: `GET ${url} returned 404; nothing written`, status: 404,
      bodyStart: `<p>${'é'.repeat(297)}` }));
    assert.ok(pulled <= MIB_CHUNK, `read ${pulled} bytes of a ${total}-byte error page to quote 300 characters`);
  } finally {
    restore();
    delete world.page;
  }
});

await check('[R7-J-4] [DL2] the page\'s capped reader (page-src/lib/body.js) reads an answer with no body stream as the '
  + 'worker\'s does: its bytes, whole', async () => {
  const { readCapped } = await import('../../page-src/lib/body.js');
  const url = 'https://files.example/bodyless.txt';
  world.page = PAGE_FAILS;
  world.fetch = { [url]: { status: 200, headers: { 'content-type': 'text/plain' }, b64: 'aGVsbG8=' } };
  try {
    const worker = await call('download', { tabId: 8, url });
    const page = await readCapped(await fetch(url), DOWNLOAD_MAX_BYTES);
    const b64 = Buffer.concat(page.chunks.map(c => Buffer.from(c))).toString('base64');
    assert.deepStrictEqual([page.n, page.stopped, b64], [worker.bytes, false, worker.b64], text(worker));
  } finally {
    delete world.page;
    delete world.fetch;
  }
});

await check('[DL2] the extension never fetches a blob: URL, given as url or found on an element', async () => {
  const blob = 'blob:https://site9.example/0b1c';
  world.page = { ...PAGE_FAILS, linkTarget: { url: blob, tag: 'a' } };
  world.fetch = { [blob]: { status: 200, headers: { 'content-type': 'text/plain' }, b64: 'aGVsbG8=' } };
  const want = { error: `fetching ${blob} failed in the page (TypeError: Failed to fetch) and from the extension `
    + `(${BLOB_REFUSAL}); nothing written` };
  try {
    for (const p of [{ url: blob }, { selector: 'a.blob' }]) {
      const i = fake.log.length;
      assert.strictEqual(text(await call('download', { tabId: 9, ...p })), text(want), text(p));
      assert.deepStrictEqual(fetches(i), [], `${text(p)}: the extension fetched a blob: URL`);
    }
  } finally {
    delete world.page;
    delete world.fetch;
  }
});

await check('[SC1] extension mode fetches only from a host the script allowlist allows', async () => {
  const url = 'https://files.example/a.txt';
  const list = ['site10.example'];
  await fake.chrome.storage.local.set({ scriptAllowlist: list });
  world.page = PAGE_FAILS;
  world.fetch = { [url]: { status: 200, headers: { 'content-type': 'text/plain' }, b64: 'aGVsbG8=' } };
  const i = fake.log.length;
  try {
    assert.strictEqual(text(await call('download', { tabId: 10, url })), text({
      error: 'Domain \'files.example\' is not in the script allowlist, so the extension does not fetch from it either. '
        + 'Add it from the extension popup (Script allowlist).',
      allowlist: list,
    }));
    assert.deepStrictEqual(fetches(i), []);
  } finally {
    delete world.page;
    delete world.fetch;
    await fake.chrome.storage.local.set({ scriptAllowlist: ['*'] });
  }
});

await check('[R8-F2] [SC1] extension mode gives nothing back from a host off the allowlist that a redirect led to', async () => {
  const url = page(10, '/go'), list = ['site10.example'];
  await fake.chrome.storage.local.set({ scriptAllowlist: list });
  world.page = PAGE_FAILS;
  const real = globalThis.fetch;
  // An answer the browser followed a redirect for (r.url is where it ended), its body noting a read and a cancel
  const seen = { read: 0, cancelled: 0 };
  const from = (end, status = 200) => async () => {
    const body = new ReadableStream({ pull(c) { seen.read += 1; c.enqueue(Buffer.from('SECRET')); c.close(); },
      cancel() { seen.cancelled += 1; } }, { highWaterMark: 0 });
    return Object.defineProperty(new Response(body, { status, headers: { 'content-type': 'text/plain' } }), 'url', { value: end });
  };
  try {
    for (const status of [200, 404]) {
      globalThis.fetch = from('https://private.example/a.txt', status);
      const r = await call('download', { tabId: 10, url });
      assert.match(String(r.error), /^Domain 'private\.example' is not in the script allowlist/, text(r));
      assert.deepStrictEqual(r.allowlist, list);
      assert.ok(!text(r).includes('SECRET'), text(r));
    }
    assert.deepStrictEqual(seen, { read: 0, cancelled: 2 }, 'the refused body was read, or left open');
    globalThis.fetch = from(page(10, '/end.txt'));
    const ok = await call('download', { tabId: 10, url });
    assert.strictEqual(Buffer.from(ok.b64 ?? '', 'base64').toString(), 'SECRET', `a redirect within the allowlist: ${text(ok)}`);
  } finally {
    globalThis.fetch = real;
    delete world.page;
    await fake.chrome.storage.local.set({ scriptAllowlist: ['*'] });
  }
});

finish('features-download.test');
