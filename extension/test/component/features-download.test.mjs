// Run: node extension/test/component/features-download.test.mjs
// features/download.js (spec §2.1 L3: download) through dispatch on FakeChrome. Page mode fetches with the page's own
// session through run_script's path; extension mode, when the page's fetch fails, fetches from the worker. DL1:
// timeout_ms (clamped into the contract's DOWNLOAD_TIMEOUT_MS range) is one budget for finding the element and both
// modes, so a slow find leaves the fetch only what is left and the call ends within it. DL2: the size cap is the
// contract's DOWNLOAD_MAX_BYTES in both modes (the page function is handed it, the worker applies it), and the
// extension never fetches a blob: URL, however the URL was given (it exists only inside the page that made it).
import assert from 'node:assert';
import {
  DOWNLOAD_MAX_BYTES, DOWNLOAD_TIMEOUT_MS, DOWNLOAD_TIMEOUT_MS_MIN, DOWNLOAD_TIMEOUT_MS_MAX,
} from '../../src/gen/contract.js';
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

finish('features-download.test');
