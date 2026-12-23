// Run: node extension/test/firefox/firefox.smoke.mjs   (CI's firefox-smoke job, on a runner whose image ships Firefox and geckodriver)
// The add-on build-firefox.sh packs, installed for the session in a headless Firefox through geckodriver, with the host manifest
// install.sh writes under a throwaway HOME: the server's client then pings it, clicks on a fixture page, reads it back, takes a
// screenshot, and gets unsupported: true for what needs the debugger. Not part of scripts/test.sh: Firefox isn't a
// development requirement.
// Env: GECKOWEBDRIVER (geckodriver's folder, as GitHub's runners set it; default PATH), FIREFOX (the binary; default geckodriver's
//      own search), BM_PYTHON (a Python 3.10+; default python3)
import assert from 'node:assert';
import console from 'node:console';
import process from 'node:process';
import { execFile, execFileSync, spawn } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import http from 'node:http';
import { join, resolve } from 'node:path';
import { setTimeout as sleepMs } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const REPO = resolve(fileURLToPath(new URL('../../..', import.meta.url)));
const PYTHON = process.env.BM_PYTHON || 'python3';
// Short: the host's socket path must stay under AF_UNIX's 104 bytes
const dir = mkdtempSync('/tmp/bmff-');
const home = join(dir, 'home'), run = join(dir, 'r');
for (const d of [run, join(home, '.mozilla'), join(home, 'Library/Application Support/Firefox')]) mkdirSync(d, { recursive: true, mode: 0o700 });
// The scripts write beside themselves (run-host.sh, dist/): a copy
for (const part of ['extension', 'native-host']) cpSync(join(REPO, part), join(dir, part), { recursive: true });
const env = { ...process.env, HOME: home, TAB_MANAGER_DIR: run };
delete env.XDG_CONFIG_HOME;

const CLIENT = `
import json, sys, time
sys.path.insert(0, sys.argv[1])
from browser_manage.core.reply import Ok
from browser_manage.transport.client import ExtensionClient
client = ExtensionClient(clock=time, run_dir=sys.argv[2])
end = time.monotonic() + 60
while not client.profiles() and time.monotonic() < end:
    time.sleep(0.2)
active = client.profiles()
if len(active) != 1:
    sys.exit(f"expected one registered host, got {active}")
key = f"{active[0]['browser']}-{active[0]['profile']}"
def call(action, payload):
    r = client.call(action, payload, profile=key)
    return r.value if isinstance(r, Ok) else {"error": r.message, **r.fields}
tabs = call("getTabs", {})
tab = next((t["id"] for t in tabs if t.get("url") == sys.argv[3]), None) if isinstance(tabs, list) else None
out = {"key": key, "ping": call("ping", {}), "tabs": tabs}
if tab is not None:
    out["click"] = call("action", {"tabId": tab, "action": "click", "selector": "#go"})
    out["text"] = call("getPageText", {"tabId": tab})
    shot = call("screenshot", {"tabId": tab})
    out["shot"] = {**shot, "data": len(shot.get("data") or "")}
    out["debug"] = call("debugCapture", {"tabId": tab, "mode": "start"})
    out["reload"] = call("action", {"tabId": tab, "action": "reload"})
print(json.dumps(out))
`;

const FIXTURE = '<!doctype html><title>fixture</title><p>firefox fixture</p>'
  + '<button id="go" onclick="document.title = \'clicked\'">Go</button>';
const site = http.createServer((_req, res) => { res.setHeader('content-type', 'text/html'); res.end(FIXTURE); });
await new Promise(res => site.listen(0, '127.0.0.1', res));
const url = `http://127.0.0.1:${site.address().port}/fixture.html`;

const DRIVER_PORT = 4447;
let session = null;
let driverLog = '';
const driver = spawn(process.env.GECKOWEBDRIVER ? join(process.env.GECKOWEBDRIVER, 'geckodriver') : 'geckodriver',
  ['--port', String(DRIVER_PORT)], { env, stdio: ['ignore', 'pipe', 'pipe'] });
driver.on('error', e => { driverLog += `geckodriver did not start: ${e.message}\n`; });
for (const s of [driver.stdout, driver.stderr]) s.on('data', d => { driverLog = (driverLog + d).slice(-4000); });
async function wd(method, path, body) {
  const r = await globalThis.fetch(`http://127.0.0.1:${DRIVER_PORT}${path}`,
    { method, ...(body ? { body: JSON.stringify(body), headers: { 'content-type': 'application/json' } } : {}),
      signal: globalThis.AbortSignal.timeout(60000) });
  const { value } = await r.json();
  if (!r.ok) throw new Error(`${method} ${path}: ${value?.error}: ${value?.message}`);
  return value;
}

try {
  console.log(execFileSync('bash', [join(dir, 'native-host/install.sh')], { env, encoding: 'utf8' }));
  execFileSync('bash', [join(dir, 'extension/build-firefox.sh'), '--xpi'], { env, encoding: 'utf8' });
  for (let i = 0; !(await wd('GET', '/status').catch(() => null)); i++) {
    if (i > 50) throw new Error('geckodriver never answered');
    await sleepMs(200);
  }
  const options = { args: ['-headless'], ...(process.env.FIREFOX ? { binary: process.env.FIREFOX } : {}) };
  session = await wd('POST', '/session', { capabilities: { alwaysMatch: { 'moz:firefoxOptions': options } } });
  console.log(`Firefox ${session.capabilities.browserVersion}`);
  const at = `/session/${session.sessionId}`;
  await wd('POST', `${at}/url`, { url });
  await wd('POST', `${at}/moz/addon/install`, { path: join(dir, 'dist/tab-manager-firefox.xpi'), temporary: true });
  const { stdout } = await promisify(execFile)(PYTHON, ['-c', CLIENT, join(REPO, 'mcp-server'), run, url], { env, timeout: 180000 });
  const got = JSON.parse(stdout);
  const says = JSON.stringify(got);
  assert.match(got.key, /^firefox-/, says);
  assert.strictEqual(got.ping, 'pong', says);
  assert.strictEqual(got.click?.ok, true, says);
  assert.ok(got.text?.title === 'clicked' && got.text.text.includes('firefox fixture'), says);
  assert.ok(got.shot?.mode === 'captureTab' && got.shot.data > 0, says);
  assert.strictEqual(got.debug?.unsupported, true, says);
  assert.ok(got.reload?.ok === true && got.reload.title === 'fixture', says);
  console.log(`firefox.smoke OK (${got.key}: ping, click, getPageText, screenshot by captureTab, reload; debugger calls unsupported)`);
} catch (e) {
  const log = join(run, 'tab-manager-host.log');
  console.error(`firefox.smoke failed: ${e.stack || e}\n${e.stderr ?? ''}\ngeckodriver's last output:\n${driverLog}\nThe host's log:\n`
    + `${existsSync(log) ? readFileSync(log, 'utf8').slice(-2000) : '(none: the host never started)'}`);
  process.exitCode = 1;
} finally {
  if (session) await wd('DELETE', `/session/${session.sessionId}`).catch(() => {});
  driver.kill();
  site.close();
  rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  process.exit(process.exitCode ?? 0);
}
