// Run: CFT=/path/to/chrome-for-testing node extension/test/smoke/extension.smoke.mjs   (scripts/test.sh smoke)
// The real extension, loaded unpacked into a throwaway headless Chrome for Testing profile (branded Chrome ignores
// --load-extension), with the real native host (native-host/host.py):
// Chrome starts the host from the throwaway profile's own NativeMessagingHosts dir (Chromium's user-level dir), the
// worker identifies itself, the popup page's messages reach the worker (ping, getTabs, the decision log) and the popup
// renders, the host registers in a temp run dir, and the server's real transport
// (browser_manage.transport.client.ExtensionClient) sends ping and getTabs through it, then a real page action: a click
// on a fixture page served from 127.0.0.1 (browser_action's `action` through the loaded extension's debugger path) and
// getPageText reading its effect back. When Chrome goes, the host must remove its socket and registry entry. Never touches the user's browser, profiles, NativeMessagingHosts or the live
// hosts' run dir.
// Env: CFT (required), EXT_DIR (load this unpacked extension instead of extension/, e.g. the unzipped release),
//      BM_PYTHON (a Python 3.10+ for the transport client; default python3), BM_HOST_PYTHON (the host's interpreter,
//      e.g. /usr/bin/python3; default BM_PYTHON), BM_HOST (another host entry), BM_SMOKE_RUN_ROOT (where the host's run
//      dir is made: its socket path must stay under AF_UNIX's 104 bytes; default TMPDIR when short enough, else /tmp)
import assert from 'node:assert';
import console from 'node:console';
import process from 'node:process';
import { Buffer } from 'node:buffer';
import { performance } from 'node:perf_hooks';
import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { clearTimeout, setTimeout } from 'node:timers';
import { setTimeout as sleepMs } from 'node:timers/promises';
import { URL, fileURLToPath } from 'node:url';

const CFT = process.env.CFT;
if (!CFT || !existsSync(CFT)) { console.error(`extension.smoke: set CFT to a Chrome for Testing binary (got ${CFT})`); process.exit(1); }
const HERE = dirname(fileURLToPath(import.meta.url));
const REPO = resolve(HERE, '..', '..', '..');
const EXT = process.env.EXT_DIR ? resolve(process.env.EXT_DIR) : join(REPO, 'extension');
if (!existsSync(join(EXT, 'manifest.json'))) { console.error(`extension.smoke: no manifest.json in ${EXT} (EXT_DIR)`); process.exit(1); }
const MANIFEST = JSON.parse(readFileSync(join(EXT, 'manifest.json'), 'utf8'));
const HOST = process.env.BM_HOST ? resolve(process.env.BM_HOST) : join(REPO, 'native-host', 'host.py');
const py = spawnSync(process.env.BM_PYTHON || 'python3', ['-c', 'import sys; print(sys.executable); sys.exit(sys.version_info < (3, 10))'], { encoding: 'utf8' });
const PYTHON = py.stdout?.trim();
if (py.status !== 0 || !PYTHON) { console.error(`extension.smoke: set BM_PYTHON to a Python 3.10+ (${py.error || py.stdout}${py.stderr})`); process.exit(1); }
const HOST_PYTHON = process.env.BM_HOST_PYTHON || PYTHON;
const HOST_NAME = 'com.tabmanager.host'; // install.sh HOST_NAME, platform/native.js
// A socket name is tab-manager-<browser>-<8-char profile id>.sock: the run dir must leave room for it under 104 bytes
const SOCK_NAME_MAX = 'tab-manager-chrome-12345678.sock'.length;
const runRoot = process.env.BM_SMOKE_RUN_ROOT || (tmpdir().length + 12 + SOCK_NAME_MAX < 104 ? tmpdir() : '/tmp');
const dir = mkdtempSync(join(tmpdir(), 'bm-smoke-'));
let tm = null;
for (let i = 0; !tm && i < 100; i++) {
  const p = join(runRoot, `s${i}`);
  try { mkdirSync(p, { mode: 0o700 }); tm = p; } catch (e) { if (e.code !== 'EEXIST') throw e; }
}
if (!tm || Buffer.byteLength(join(tm, 'x'.repeat(SOCK_NAME_MAX))) >= 104) {
  console.error(`extension.smoke: run dir ${tm} leaves no room for a socket name under 104 bytes: set BM_SMOKE_RUN_ROOT to a shorter dir`);
  process.exit(1);
}
// An unpacked extension's id: the first 32 hex digits of SHA-256 of its real path, written with the letters a-p
const idOf = path => createHash('sha256').update(realpathSync(path)).digest('hex').slice(0, 32).replace(/./g, c => 'abcdefghijklmnop'[parseInt(c, 16)]);
const sq = s => `'${s.replace(/'/g, `'\\''`)}'`;
const hostManifest = join(dir, 'profile', 'NativeMessagingHosts', `${HOST_NAME}.json`);
const writeHostManifest = id => writeFileSync(hostManifest, JSON.stringify({ name: HOST_NAME, description: 'browser-manage smoke test host',
  path: join(dir, 'host.sh'), type: 'stdio', allowed_origins: [`chrome-extension://${id}/`] }));
// The host as Chrome starts it, with the run dir set in the script itself (the live dir must never be the fallback)
writeFileSync(join(dir, 'host.sh'), `#!/bin/sh\nTAB_MANAGER_DIR=${sq(tm)}; export TAB_MANAGER_DIR\nBROWSER_MANAGE_USER_DATA_DIRS=${sq(join(dir, 'profile'))}; export BROWSER_MANAGE_USER_DATA_DIRS\nexec ${sq(HOST_PYTHON)} ${sq(HOST)} "$@"\n`, { mode: 0o755 });
mkdirSync(dirname(hostManifest), { recursive: true });
writeHostManifest(idOf(EXT));
// Every Chrome call is bounded: a broken extension must fail the test with the step that hung, not hang it
const CALL_MS = 15000;
const bounded = (what, p) => Promise.race([p, sleepMs(CALL_MS).then(() => { throw new Error(`${what}: no answer in ${CALL_MS}ms`); })]);
async function until(what, fn, ms = 30000) {
  const end = performance.now() + ms;
  for (;;) {
    const v = await fn().catch(() => null);
    if (v) return v;
    if (performance.now() > end) throw new Error(`timed out after ${ms}ms waiting for ${what}`);
    await sleepMs(100);
  }
}

const port = await new Promise(res => { const s = net.createServer().listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => res(p)); }); });
const getJson = async path => (await globalThis.fetch(`http://127.0.0.1:${port}${path}`, { signal: globalThis.AbortSignal.timeout(5000) })).json();
const chrome = spawn(CFT, ['--headless=new', `--remote-debugging-port=${port}`, `--user-data-dir=${join(dir, 'profile')}`,
  '--no-first-run', '--no-default-browser-check', `--load-extension=${EXT}`, `--disable-extensions-except=${EXT}`, 'about:blank'],
{ stdio: ['ignore', 'ignore', 'pipe'], env: { ...process.env, TAB_MANAGER_DIR: tm } });
let stderr = '';
chrome.stderr.on('data', d => { stderr = (stderr + d).slice(-4000); });
let ws;
let cleaned = false;
const cleanup = () => {
  if (cleaned) return;
  cleaned = true;
  try { ws?.close(); } catch { /* swallow: already closed */ }
  chrome.kill('SIGKILL');
  for (const d of [dir, tm]) try { rmSync(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }); } catch { /* swallow: best effort */ }
};
// The server's transport as the MCP server uses it: wait for the host to register, then ping and getTabs through it
const CLIENT = `
import json, sys, time
sys.path.insert(0, sys.argv[1])
from browser_manage.core.reply import Ok
from browser_manage.transport.client import ExtensionClient
client = ExtensionClient(clock=time, run_dir=sys.argv[3])
end = time.monotonic() + float(sys.argv[2])
while not client.profiles() and time.monotonic() < end:
    time.sleep(0.1)
active = client.profiles()
if len(active) != 1:
    sys.exit(f"expected one registered host in {sys.argv[3]}, got {active}")
key = f"{active[0]['browser']}-{active[0]['profile']}"
plain = lambda r: {"ok": r.value} if isinstance(r, Ok) else {"error": r.message, "fields": r.fields}
tabs = client.call("getTabs", {}, profile=key)
# A page action on the fixture tab: click its button, then read the page's text and title back
fixture = next((t["id"] for t in (tabs.value if isinstance(tabs, Ok) else []) if t.get("url") == sys.argv[4]), None)
page = {} if fixture is None else {
    "click": plain(client.call("action", {"tabId": fixture, "action": "click", "selector": "#go"}, profile=key)),
    "text": plain(client.call("getPageText", {"tabId": fixture}, profile=key))}
print(json.dumps({"key": key, "entry": active[0], "ping": plain(client.call("ping", {}, profile=key)),
                  "tabs": plain(tabs), "fixture": fixture, "page": page}))
`;
const transport = (waitS, fixtureUrl) => new Promise((res, rej) => {
  const p = spawn(PYTHON, ['-c', CLIENT, join(REPO, 'mcp-server'), String(waitS), tm, fixtureUrl], { env: { ...process.env, TAB_MANAGER_DIR: tm }, stdio: ['ignore', 'pipe', 'pipe'] });
  let out = '', err = '';
  p.stdout.on('data', d => { out += d; });
  p.stderr.on('data', d => { err += d; });
  const timer = setTimeout(() => p.kill('SIGKILL'), (waitS + 60) * 1000);
  p.on('close', code => { clearTimeout(timer); code === 0 ? res(JSON.parse(out)) : rej(new Error(`transport client exited ${code}: ${(err || out).slice(-2000)}`)); });
});
const alive = pid => { try { process.kill(pid, 0); return true; } catch { return false; } };
// The fixture page of the page action: a button whose click sets the title
const FIXTURE = '<!doctype html><title>smoke fixture</title><p>smoke fixture page</p>'
  + '<button id="go" onclick="document.title = \'clicked\'">Go</button>';
// A page whose subframe never finishes loading (its request is never answered)
const LOADING = '<!doctype html><title>loading fixture</title><iframe src="/never"></iframe>';
const site = http.createServer((req, res) => {
  if (req.url === '/never') return;
  res.setHeader('content-type', 'text/html');
  res.end(req.url === '/loading.html' ? LOADING : FIXTURE);
});
await new Promise(res => site.listen(0, '127.0.0.1', res));
const fixtureUrl = `http://127.0.0.1:${site.address().port}/fixture.html`;
let hostPid = null;
process.on('exit', cleanup);
for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, () => { cleanup(); process.exit(1); });

try {
  const worker = await until('the extension service worker', async () => (await getJson('/json/list'))
    .find(t => t.type === 'service_worker' && /^chrome-extension:\/\/[a-p]{32}\/src\/worker\.js$/.test(t.url)));
  const origin = `chrome-extension://${new URL(worker.url).host}`;
  // Not the id the host manifest allows: allow this one, and the worker's next reconnect (2s, then doubling) finds the host
  if (new URL(worker.url).host !== idOf(EXT)) writeHostManifest(new URL(worker.url).host);

  // The popup page, opened as a tab: an extension page, so chrome.runtime.sendMessage reaches the worker
  const { webSocketDebuggerUrl } = await getJson('/json/version');
  ws = new globalThis.WebSocket(webSocketDebuggerUrl);
  await new Promise((res, rej) => { ws.onopen = res; ws.onerror = rej; });
  let seq = 0;
  const waiting = new Map();
  ws.onmessage = ev => {
    const m = JSON.parse(ev.data);
    if (!m.id || !waiting.has(m.id)) return;
    const { res, rej } = waiting.get(m.id);
    waiting.delete(m.id);
    m.error ? rej(new Error(m.error.message)) : res(m.result);
  };
  const send = (method, params = {}, sessionId) => bounded(method, new Promise((res, rej) => {
    const id = ++seq;
    waiting.set(id, { res, rej });
    ws.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }));
  }));
  const popupUrl = `${origin}/${MANIFEST.action.default_popup}`;
  const { targetId } = await send('Target.createTarget', { url: popupUrl });
  const { sessionId } = await send('Target.attachToTarget', { targetId, flatten: true });
  const evaluate = async expr => {
    const r = await send('Runtime.evaluate', { expression: expr, awaitPromise: true, returnByValue: true }, sessionId);
    if (r.exceptionDetails) throw new Error(`${expr}: ${r.exceptionDetails.exception?.description || r.exceptionDetails.text}`);
    return r.result.value;
  };
  await until('the popup page to load', async () => (await evaluate('location.href + " " + document.readyState')) === `${popupUrl} complete`);
  const message = msg => evaluate(`chrome.runtime.sendMessage(${JSON.stringify(msg)})`);
  // The registry answers: a plain action, then one that reads the real chrome.tabs/tabGroups
  assert.strictEqual(await message({ action: 'ping' }), 'pong');
  const tabs = await message({ action: 'getTabs' });
  assert.ok(Array.isArray(tabs) && tabs.some(t => t.url === popupUrl && typeof t.id === 'number' && 'groupInfo' in t), JSON.stringify(tabs));
  // Storage through tracking: the decision log reads as data, not an error
  const log = await message({ action: 'getDecisionLog' });
  assert.ok(log && !log.error, JSON.stringify(log));
  // The popup's own script rendered from the same answers (its tab count)
  const shown = await until('the popup to render its tab count', async () => Number(await evaluate("document.getElementById('stat-total').textContent")) || null, 10000);
  assert.ok(shown >= 1, `popup shows ${shown} tabs`);

  // The fixture page, in a tab of its own (in front: a page action on it needs no hidden-tab painting)
  const fixture = await send('Target.createTarget', { url: fixtureUrl });
  const { sessionId: fixtureSession } = await send('Target.attachToTarget', { targetId: fixture.targetId, flatten: true });
  const fixtureEval = async expr => (await send('Runtime.evaluate', { expression: expr, returnByValue: true }, fixtureSession)).result.value;
  await until('the fixture page to load', async () => (await fixtureEval('document.readyState')) === 'complete');

  // The native host round trip: the worker's connectNative started the host, which registered in the test's run dir
  const via = await transport(60, fixtureUrl);
  hostPid = via.entry.pid;
  assert.strictEqual(dirname(via.entry.sock), tm, `socket outside the run dir: ${JSON.stringify(via.entry)}`);
  assert.strictEqual(statSync(via.entry.sock).mode & 0o777, 0o600);
  assert.deepStrictEqual(via.ping, { ok: 'pong' }, JSON.stringify(via));
  assert.ok(Array.isArray(via.tabs.ok) && via.tabs.ok.some(t => t.url === popupUrl && typeof t.id === 'number'), JSON.stringify(via.tabs));
  // The worker identifies with its version and the wire protocol (N5, H10)
  assert.ok(via.entry.ext_version === MANIFEST.version && via.entry.protocol === 1, JSON.stringify(via.entry));
  // A real page action through the loaded extension: the click ran in the page, and getPageText reads its effect
  assert.ok(typeof via.fixture === 'number', `no tab at ${fixtureUrl} in getTabs: ${JSON.stringify(via.tabs)}`);
  assert.strictEqual(via.page.click?.ok?.ok, true, JSON.stringify(via.page));
  assert.ok(via.page.text?.ok?.title === 'clicked' && via.page.text.ok.text.includes('smoke fixture page'), JSON.stringify(via.page));
  assert.strictEqual(await fixtureEval('document.title'), 'clicked');

  // The host's reader on files this Chrome wrote itself (H14): the profile is found by its id in the extension's storage.
  // Read here, not awaited in the registry: Chrome writes Local State some seconds after it starts, and the host looks
  // again only on a heartbeat
  const find = `import sys; sys.path.insert(0, sys.argv[1])
from bm_host.profile_dir import LocalState, find_profile
state = LocalState()
place = find_profile([sys.argv[2]], sys.argv[3], sys.argv[4], state)
print(place[1], state.names(place[0])[place[1]]) if place else sys.exit(1)`;
  const named = await until('the profile to be found in its files', async () => {
    const r = spawnSync(HOST_PYTHON, ['-c', find, dirname(HOST), join(dir, 'profile'), via.entry.profile, idOf(EXT)], { encoding: 'utf8', timeout: 10000 });
    if (r.stderr) console.error(r.stderr);
    return r.status === 0 && r.stdout.trim();
  }, 45000);
  assert.match(named, /^Default ./, named);

  // C11 on a page with a subframe that never loads: counting other extensions' frames doesn't wait for it. Only Chrome's
  // own executeScript has that wait, so it's checked here, from the popup page (the extension's modules, its permissions)
  const count = await evaluate(`(async () => {
    const { runInFrames } = await import('/src/platform/scripting.js');
    const { countForeignFrames } = await import('/src/gen/page.js');
    const tab = await chrome.tabs.create({ url: ${JSON.stringify(new URL('/loading.html', fixtureUrl).href)}, active: false });
    const ready = () => chrome.scripting.executeScript({ target: { tabId: tab.id }, injectImmediately: true,
      func: () => !!document.querySelector('iframe') }).then(r => r[0].result, () => false);
    while (!await ready()) await new Promise(r => setTimeout(r, 50));
    const ask = now => runInFrames(tab.id, countForeignFrames, [location.origin + '/'], { world: 'ISOLATED', ms: 3000, now })
      .then(counts => counts[0], e => e.message);
    return { now: await ask(true), waiting: await ask(false) };
  })()`);
  assert.deepStrictEqual(count, { now: 0, waiting: 'executeScript timed out after 3000ms' });

  // Chrome goes away: the host sees EOF, exits, and takes its socket and registry entry with it
  chrome.kill('SIGKILL');
  await until('the host to exit after Chrome', async () => !alive(hostPid), 10000);
  const regFile = join(tm, 'tab-manager-registry.json');
  const registry = existsSync(regFile) ? JSON.parse(readFileSync(regFile, 'utf8')) : {};
  assert.ok(!(via.key in registry) && !existsSync(via.entry.sock), `left behind: ${JSON.stringify(registry)}`);
  console.log(`extension.smoke OK (${worker.url.replace(origin, '')}${process.env.EXT_DIR ? ` from ${EXT}` : ''}; popup page: ping, `
    + `getTabs (${tabs.length}), getDecisionLog, render; native host ${HOST.replace(`${REPO}/`, '')} ${via.key}: ping, getTabs `
    + `(${via.tabs.ok.length}), action click (${via.page.click.ok.mode ?? 'ok'}) + getPageText on a fixture page through `
    + 'transport.client; [C11] frames counted while one still loads; cleaned up on exit)');
} catch (e) {
  let hostLog = '';
  try { hostLog = readFileSync(join(tm, 'tab-manager-host.log'), 'utf8').slice(-2000); } catch { /* swallow: no log yet */ }
  console.error(`extension.smoke failed: ${e.stack || e}\nChrome's last stderr:\n${stderr}\nThe host's log:\n${hostLog || '(none: the host never started)'}`);
  process.exitCode = 1;
} finally {
  chrome.kill('SIGKILL');
  site.close();
  for (let i = 0; i < 50 && hostPid && alive(hostPid); i++) await sleepMs(100);
  if (hostPid && alive(hostPid)) try { process.kill(hostPid, 'SIGTERM'); } catch { /* swallow: it just exited */ }
  cleanup();
  // An open DevTools socket or Chrome's stderr pipe must not keep node running
  process.exit(process.exitCode ?? 0);
}
