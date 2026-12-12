// Run: scripts/test.sh smoke   (or CFT=/path/to/chrome-for-testing node extension/extension.smoke.mjs)
// The real extension, loaded unpacked into a throwaway headless Chrome for Testing profile (branded Chrome ignores
// --load-extension): the manifest is accepted, the module service worker starts with its whole import graph, and the
// ACTIONS registry answers an extension page through the real chrome.runtime messaging, as the popup uses it. Then the
// real native host: Chrome starts this repo's host.py from the throwaway profile's NativeMessagingHosts dir (Chromium's
// user-level dir is <user-data-dir>/NativeMessagingHosts, chrome_paths.cc DIR_USER_NATIVE_MESSAGING), and the server's
// own ipc.py sends ping and getTabs through it, as the MCP server does. Host and client get a temp TAB_MANAGER_DIR.
// Never touches the user's browser, profiles, NativeMessagingHosts or the live hosts' runtime dir.
// Env: CFT (required), EXT_DIR (load this unpacked extension instead of extension/, e.g. the unzipped release; host.py
// and ipc.py stay this repo's), BM_PYTHON (a Python 3.10+ for host.py and the ipc.py client; default python3)
import assert from 'node:assert';
import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, realpathSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import net from 'node:net';

const CFT = process.env.CFT;
if (!CFT || !existsSync(CFT)) { console.error(`extension.smoke: set CFT to a Chrome for Testing binary (got ${CFT})`); process.exit(1); }
const HERE = dirname(fileURLToPath(import.meta.url));
const REPO = dirname(HERE);
const EXT = process.env.EXT_DIR ? resolve(process.env.EXT_DIR) : HERE;
if (!existsSync(join(EXT, 'manifest.json'))) { console.error(`extension.smoke: no manifest.json in ${EXT} (EXT_DIR)`); process.exit(1); }
// Its absolute path, and a Python new enough for ipc.py (host.py itself also runs on 3.9)
const py = spawnSync(process.env.BM_PYTHON || 'python3', ['-c', 'import sys; print(sys.executable); sys.exit(sys.version_info < (3, 10))'], { encoding: 'utf8' });
const PYTHON = py.stdout?.trim();
if (py.status !== 0 || !PYTHON) { console.error(`extension.smoke: set BM_PYTHON to a Python 3.10+ (${process.env.BM_PYTHON || 'python3'}: ${py.error || py.stdout}${py.stderr})`); process.exit(1); }
const HOST_NAME = 'com.tabmanager.host'; // main.js NATIVE_HOST, install.sh HOST_NAME
const dir = mkdtempSync(join(tmpdir(), 'bm-smoke-'));
// The host's socket goes in TAB_MANAGER_DIR: short, under AF_UNIX's 104 bytes with its name (else the host would use a
// shared fallback dir under /tmp)
const tm = mkdtempSync(join(tmpdir().length <= 48 ? tmpdir() : '/tmp', 'bm-smoke-tm-'));
// An unpacked extension's id: the first 32 hex digits of SHA-256 of its real path, written with the letters a-p
const idOf = path => createHash('sha256').update(realpathSync(path)).digest('hex').slice(0, 32).replace(/./g, c => 'abcdefghijklmnop'[parseInt(c, 16)]);
const sq = s => `'${s.replace(/'/g, `'\\''`)}'`;
const hostManifest = join(dir, 'profile', 'NativeMessagingHosts', `${HOST_NAME}.json`);
const writeHostManifest = id => writeFileSync(hostManifest, JSON.stringify({ name: HOST_NAME, description: 'browser-manage smoke test host',
  path: join(dir, 'host.sh'), type: 'stdio', allowed_origins: [`chrome-extension://${id}/`] }));
// The host as Chrome starts it: this repo's host.py, with the runtime dir set in the script itself (Chrome passes its
// environment on, but the live dir must never be the fallback)
writeFileSync(join(dir, 'host.sh'), `#!/bin/sh\nTAB_MANAGER_DIR=${sq(tm)}; export TAB_MANAGER_DIR\nexec ${sq(PYTHON)} ${sq(join(REPO, 'native-host', 'host.py'))} "$@"\n`, { mode: 0o755 });
mkdirSync(dirname(hostManifest), { recursive: true });
writeHostManifest(idOf(EXT));
const sleep = ms => new Promise(r => setTimeout(r, ms));
// Every Chrome call is bounded: a broken extension must fail the test with the step that hung, not hang it
const CALL_MS = 15000;
const bounded = (what, p) => Promise.race([p, sleep(CALL_MS).then(() => { throw new Error(`${what}: no answer in ${CALL_MS}ms`); })]);
const getJson = async path => (await fetch(`http://127.0.0.1:${port}${path}`, { signal: AbortSignal.timeout(5000) })).json();
// Polls fn until it returns something truthy, up to ms (CI runners can take seconds to start Chrome)
async function until(what, fn, ms = 30000) {
  const end = performance.now() + ms;
  for (;;) {
    const v = await fn().catch(() => null);
    if (v) return v;
    if (performance.now() > end) throw new Error(`timed out after ${ms}ms waiting for ${what}`);
    await sleep(100);
  }
}

const port = await new Promise(res => { const s = net.createServer().listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => res(p)); }); });
const chrome = spawn(CFT, ['--headless=new', `--remote-debugging-port=${port}`, `--user-data-dir=${join(dir, 'profile')}`,
  '--no-first-run', '--no-default-browser-check', `--load-extension=${EXT}`, `--disable-extensions-except=${EXT}`, 'about:blank'],
{ stdio: ['ignore', 'ignore', 'pipe'], env: { ...process.env, TAB_MANAGER_DIR: tm } });
let stderr = '';
chrome.stderr.on('data', d => { stderr = (stderr + d).slice(-4000); });
let ws;
let cleaned = false;
const cleanup = () => {
  if (cleaned) return; cleaned = true;
  try { ws?.close(); } catch {}
  chrome.kill('SIGKILL');
  for (const d of [dir, tm]) try { rmSync(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }); } catch {}
};
// The server's ipc.py, as the MCP server uses it: waits for the host to register, then ping and getTabs through its socket
const CLIENT = `
import json, sys, time
sys.path.insert(0, sys.argv[1])
import ipc
end = time.monotonic() + float(sys.argv[2])
while not ipc.get_active_profiles() and time.monotonic() < end:
    time.sleep(0.1)
active = ipc.get_active_profiles()
if len(active) != 1:
    sys.exit(f"expected one registered host in {ipc.REGISTRY_FILE}, got {active}")
key = ipc.profile_key(active[0])
print(json.dumps({"key": key, "pid": active[0].get("pid"), "registry": ipc.REGISTRY_FILE,
                  "ping": ipc.send_extension_command("ping", {}, profile=key), "tabs": ipc.send_extension_command("getTabs", {}, profile=key)}))
`;
const ipcClient = waitS => new Promise((res, rej) => {
  const p = spawn(PYTHON, ['-c', CLIENT, join(REPO, 'mcp-server'), String(waitS)], { env: { ...process.env, TAB_MANAGER_DIR: tm }, stdio: ['ignore', 'pipe', 'pipe'] });
  let out = '', err = '';
  p.stdout.on('data', d => { out += d; });
  p.stderr.on('data', d => { err += d; });
  const timer = setTimeout(() => p.kill('SIGKILL'), (waitS + 60) * 1000);
  p.on('close', code => { clearTimeout(timer); code === 0 ? res(JSON.parse(out)) : rej(new Error(`ipc client exited ${code}: ${(err || out).slice(-2000)}`)); });
});
let hostPid = null;
process.on('exit', cleanup);
for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, () => { cleanup(); process.exit(1); });

try {
  // The service worker of the manifest's background script: the manifest loaded and the worker started
  const worker = await until('the extension service worker', async () =>
    (await getJson('/json/list')).find(t => t.type === 'service_worker' && /^chrome-extension:\/\/[a-p]{32}\/src\/main\.js$/.test(t.url)));
  // (URL.origin is "null" for chrome-extension: URLs in Node)
  const origin = `chrome-extension://${new URL(worker.url).host}`;
  // Not the id the host manifest allows: allow this one, and the worker's next reconnect (2s, then doubling) finds the host
  if (new URL(worker.url).host !== idOf(EXT)) writeHostManifest(new URL(worker.url).host);

  // One browser-level CDP connection; the extension page gets a flat session on it
  const { webSocketDebuggerUrl, Browser: browser } = await getJson('/json/version');
  ws = new WebSocket(webSocketDebuggerUrl);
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
  const send = (method, params = {}, sessionId) => bounded(params.expression ? `${method} ${params.expression}` : method, new Promise((res, rej) => {
    const id = ++seq;
    waiting.set(id, { res, rej });
    ws.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }));
  }));

  // The popup page, opened as a tab: an extension page, so chrome.runtime.sendMessage reaches the worker
  const popupUrl = `${origin}/preview.html`;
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
  // Storage through tracking.js: the decision log reads as data, not an error
  const log = await message({ action: 'getDecisionLog' });
  assert.ok(log && !log.error, JSON.stringify(log));
  // The popup's own script rendered from the same answers (its tab count)
  const shown = await until('the popup to render its tab count', async () => Number(await evaluate("document.getElementById('stat-total').textContent")) || null, 10000);
  assert.ok(shown >= 1, `popup shows ${shown} tabs`);

  // The native host round trip: the worker's connectNative started host.py, which registered in the test's runtime dir
  // (never the live one); ipc.py's answers come from the real extension through it
  const viaHost = await ipcClient(60);
  hostPid = viaHost.pid;
  assert.strictEqual(viaHost.registry, join(tm, 'tab-manager-registry.json'), JSON.stringify(viaHost));
  assert.strictEqual(viaHost.ping, 'pong', JSON.stringify(viaHost));
  assert.ok(Array.isArray(viaHost.tabs) && viaHost.tabs.some(t => t.url === popupUrl && typeof t.id === 'number'), JSON.stringify(viaHost.tabs));
  console.log(`extension.smoke OK (${worker.url.replace(origin, '')} started in ${browser}${process.env.EXT_DIR ? ` from ${EXT}` : ''}; `
    + `ping, getTabs (${tabs.length}), getDecisionLog, popup render; native host ${viaHost.key}: ping, getTabs (${viaHost.tabs.length}) through ipc.py)`);
} catch (e) {
  let hostLog = '';
  try { hostLog = readFileSync(join(tm, 'tab-manager-host.log'), 'utf8').slice(-2000); } catch {}
  console.error(`extension.smoke failed: ${e.stack || e}\nChrome's last stderr:\n${stderr}\nThe host's log:\n${hostLog || '(none: the host never started)'}`);
  process.exitCode = 1;
} finally {
  // The host exits on its own once Chrome closes its stdin; it is ours, so stop it if it hasn't within 5s
  chrome.kill('SIGKILL');
  const alive = pid => { try { process.kill(pid, 0); return true; } catch { return false; } };
  for (let i = 0; i < 50 && hostPid && alive(hostPid); i++) await sleep(100);
  if (hostPid && alive(hostPid)) try { process.kill(hostPid, 'SIGTERM'); } catch {}
  cleanup();
  // An open DevTools socket or Chrome's stderr pipe must not keep node running
  process.exit(process.exitCode ?? 0);
}
