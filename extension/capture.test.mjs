// Run: node extension/capture.test.mjs   (needs Google Chrome; CHROME=/path overrides)
// Drives the real capture/viewport/actions modules against a throwaway headless Chrome with two tabs: tab 1 is a
// normal (visible) target, tab 2 a background target, which Chrome reports as hidden and which reproduces the
// hidden-tab input hang. chrome.debugger is stubbed onto per-target CDP sessions. Never touches the user's browser.
import assert from 'node:assert';
import { spawn } from 'node:child_process';
import { mkdtempSync, writeFileSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import net from 'node:net';

const CHROME = process.env.CHROME || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
if (!existsSync(CHROME)) { console.log('SKIP capture.test: Chrome not found'); process.exit(0); }

const dir = mkdtempSync(join(tmpdir(), 'bm-capture-test-'));
const page = join(dir, 'page.html');
writeFileSync(page, `<!doctype html><html><head><title>Capture</title><style>
  body { margin: 0; height: 20000px; } div { box-sizing: border-box; }
  #hero { position: absolute; left: 10px; top: 10px; width: 300px; height: 80px; background: #08c; }
  #far { position: absolute; left: 20px; top: 12000px; width: 200px; height: 100px; background: red; }
  #shell { position: absolute; left: 0; top: 120px; width: 400px; height: 300px; overflow: auto; }
  #shell .pad { height: 2000px; } #item { width: 150px; height: 40px; background: green; }
  :focus-visible { outline: 3px solid orange; }
</style></head><body>
<div id="hero"></div><div id="far"></div>
<div id="shell"><div class="pad"></div><div id="item" data-bm-ref="7"></div><div class="pad"></div></div>
<input id="k1" style="position:absolute;top:500px"><button id="k2" style="position:absolute;top:540px">B</button>
<div id="ed" contenteditable style="position:absolute;top:600px;width:200px;height:30px"></div>
<div class="twin" data-testid="compose" style="display:none">inline</div>
<div role="dialog" style="position:absolute;top:650px;left:0;width:300px;height:60px;background:#fff"><div class="twin" data-testid="compose" id="twin2" style="width:200px;height:30px">in dialog</div></div>
<div id="draft" contenteditable style="position:absolute;top:720px;width:300px;height:60px;white-space:pre-wrap"></div>
<button id="realbtn" style="position:absolute;top:800px;left:10px;width:120px;height:40px">real</button>
<button id="covered" style="position:absolute;top:900px;left:10px;width:100px;height:30px">covered</button>
<div id="overlay" style="position:absolute;top:890px;left:0;width:200px;height:60px;background:rgba(0,0,0,.1)"></div>
<script>
  window.twinClicks = []; document.querySelectorAll('.twin').forEach(t => t.addEventListener('click', () => twinClicks.push(t.textContent)));
  // Like X's Draft.js composer: Enter is a newline that re-renders the editor, dropping focus for a moment
  const draft = document.getElementById('draft');
  draft.addEventListener('keydown', e => { if (e.key !== 'Enter') return; e.preventDefault(); document.execCommand('insertLineBreak'); draft.blur();
    requestAnimationFrame(() => draft.focus()); });
  window.realClicks = []; document.getElementById('realbtn').addEventListener('click', e => realClicks.push(e.isTrusted));
  window.coveredClicks = 0; document.getElementById('covered').addEventListener('click', () => coveredClicks++);
  // Like Google Sheets' cell editor: only trusted input counts, and only while the document has focus
  window.trusted = [];
  document.getElementById('ed').addEventListener('input', e => { if (e.isTrusted && document.hasFocus()) window.trusted.push(e.data); });
</script>
</body></html>`);

const port = await new Promise(res => { const s = net.createServer().listen(0, () => { const p = s.address().port; s.close(() => res(p)); }); });
const chromeProc = spawn(CHROME, ['--headless=new', `--remote-debugging-port=${port}`, `--user-data-dir=${join(dir, 'profile')}`,
  // A hidden tab's renderer gets the lowest CPU priority (macOS): on a busy machine its CDP calls took seconds and the
  // test failed at random hidden-tab steps. The tab stays hidden, so hidden-tab behaviour is still what's tested
  '--no-first-run', '--no-default-browser-check', '--disable-renderer-backgrounding', '--hide-scrollbars', '--window-size=800,600', 'about:blank'], { stdio: 'ignore' });
let ws, cleaned = false;
const cleanup = () => {
  if (cleaned) return; cleaned = true;
  try { ws?.close(); } catch {}
  chromeProc.kill('SIGKILL');
  try { rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }); } catch {}
};
process.on('exit', cleanup);
// Killed by a timeout: still take Chrome and its temp profile down
for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, () => { cleanup(); process.exit(1); });

const png = b64 => { const b = Buffer.from(b64, 'base64'); return { w: b.readUInt32BE(16), h: b.readUInt32BE(20) }; };

try {
  let ver;
  // Chrome can take several seconds to open its DevTools port (CI runners, a busy machine)
  for (let i = 0; i < 300 && !ver; i++) {
    try { ver = await (await fetch(`http://127.0.0.1:${port}/json/version`)).json(); } catch { await new Promise(r => setTimeout(r, 100)); }
  }
  if (!ver?.webSocketDebuggerUrl) throw new Error(`Chrome never opened its DevTools port ${port} (CHROME=${CHROME})`);
  ws = new WebSocket(ver.webSocketDebuggerUrl);
  await new Promise((res, rej) => { ws.onopen = res; ws.onerror = rej; });
  let seq = 0; const waiting = new Map();
  // CDP events go to the stubbed chrome.debugger.onEvent listeners, with the tab their session belongs to
  const eventListeners = [];
  ws.onmessage = ev => {
    const m = JSON.parse(ev.data);
    if (m.id && waiting.has(m.id)) { const { res, rej } = waiting.get(m.id); waiting.delete(m.id); m.error ? rej(new Error(m.error.message)) : res(m.result); }
    else if (m.method && m.sessionId) {
      const tab = Number(Object.keys(sessions).find(k => sessions[k] === m.sessionId));
      if (tab) eventListeners.forEach(fn => fn({ tabId: tab }, m.method, m.params));
    }
  };
  const send = (method, params = {}, sessionId) => new Promise((res, rej) => {
    const id = ++seq; waiting.set(id, { res, rej }); ws.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }));
  });
  const sessions = {};
  for (const [tab, background] of [[1, false], [2, true]]) {
    const { targetId } = await send('Target.createTarget', { url: 'file://' + page, background });
    sessions[tab] = (await send('Target.attachToTarget', { targetId, flatten: true })).sessionId;
    await send('Runtime.enable', {}, sessions[tab]);
  }
  const evaluate = (tab, expr) => send('Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise: true }, sessions[tab]).then(r => r.result.value);
  // Up to 30s for each page to finish parsing (slow CI runners)
  for (const tab of [1, 2]) for (let i = 0; i < 300 && (await evaluate(tab, "location.protocol + document.readyState").catch(() => '')) !== 'file:complete'; i++) await new Promise(r => setTimeout(r, 100));
  assert.strictEqual(await evaluate(1, 'document.visibilityState'), 'visible');
  assert.strictEqual(await evaluate(2, 'document.visibilityState'), 'hidden', 'background target must be hidden for this test to mean anything');

  const detachListeners = [];
  let detaches = 0, fakeUrl = null;
  globalThis.chrome = {
    scripting: { executeScript: async ({ target, func, args }) => [{ result: await evaluate(target.tabId, `(${func})(...${JSON.stringify(args || [])})`) }] },
    debugger: {
      attach: async () => {}, detach: async () => { detaches++; },
      sendCommand: ({ tabId }, method, params) => send(method, params || {}, sessions[tabId]),
      onEvent: { addListener: fn => eventListeners.push(fn), removeListener: fn => eventListeners.splice(eventListeners.indexOf(fn), 1) }, onDetach: { addListener: fn => detachListeners.push(fn) },
    },
    tabs: { get: async id => ({ id, windowId: 1, active: id === 1, status: 'complete', url: fakeUrl || await evaluate(id, 'location.href') }),
      onCreated: { addListener() {}, removeListener() {} }, onUpdated: { addListener() {}, removeListener() {} } },
    storage: { local: { get: async () => ({}), set: async () => {} } },
    windows: { get: async id => ({ id, state: 'normal', focused: true }) },
  };
  const { screenshotTab } = await import('./src/capture.js');
  const { setViewport, getViewportOverride } = await import('./src/viewport.js');
  const { doAction } = await import('./src/actions.js');
  const { runScript } = await import('./src/script.js');
  const shot = async (tab, p) => { const r = await screenshotTab(tab, { format: 'png', ...p }); assert.ifError(r.error); return { ...r, ...png(r.data) }; };
  const scrolls = tab => evaluate(tab, '({ y: scrollY, shell: document.getElementById("shell").scrollTop })');

  // Crops: visible tab, element on screen → straight off the frame, nothing scrolls
  await evaluate(1, 'scrollTo(0, 0)');
  let r = await shot(1, { selector: '#hero' });
  assert.deepStrictEqual([r.w, r.h], [300, 80]);
  assert.deepStrictEqual(await scrolls(1), { y: 0, shell: 0 });

  // Element far below the window fold (visible tab) and inside a scroll container (hidden tab): offscreen, scroll restored
  r = await shot(1, { selector: '#far' });
  assert.deepStrictEqual([r.w, r.h], [200, 100]);
  assert.deepStrictEqual(await scrolls(1), { y: 0, shell: 0 });
  await evaluate(2, 'scrollTo(0, 50)');
  r = await shot(2, { ref: 'ref_7' });
  assert.deepStrictEqual([r.w, r.h], [150, 40]);
  assert.deepStrictEqual(await scrolls(2), { y: 50, shell: 0 }, 'container and window scroll restored');
  r = await shot(2, { clip: { x: 10, y: 20, width: 100, height: 50 } });
  assert.deepStrictEqual([r.w, r.h], [100, 50]);
  assert.match((await screenshotTab(2, { selector: '#nope' })).error, /selector not found/);
  assert.match((await screenshotTab(2, { clip: { x: 0, y: 0, width: 0, height: 10 } })).error, /empty/);

  // Full page: 20000px in 8000px tiles
  r = await shot(2, { fullPage: true });
  assert.deepStrictEqual([r.pageHeight, r.tileY, r.tileHeight, r.truncated, r.h], [20000, 0, 8000, true, 8000]);
  r = await shot(2, { fullPage: true, tileY: 16000 });
  assert.deepStrictEqual([r.tileY, r.tileHeight, r.truncated, r.h], [16000, 4000, false, 4000]);
  assert.match((await screenshotTab(2, { fullPage: true, tileY: 20000 })).error, /past the page height/);

  // Viewport emulation on the hidden tab: innerWidth and screenshot size follow it; reset restores
  const original = await evaluate(1, 'innerWidth');
  for (const [w, h, dpr] of [[390, 844, 1], [768, 1024, 2], [1440, 900, 1]]) {
    const v = await setViewport(2, { width: w, height: h, dpr });
    assert.ifError(v.error);
    assert.deepStrictEqual([v.measured.width, v.measured.height, v.measured.dpr], [w, h, dpr]);
    assert.strictEqual(await evaluate(2, 'innerWidth'), w);
    r = await shot(2, {});
    assert.deepStrictEqual([r.w, r.h], [w * dpr, h * dpr], `hidden viewport ${w}x${h}@${dpr}`);
    assert.deepStrictEqual(r.viewport, { width: w, height: h, dpr, mobile: false });
  }
  r = await shot(2, { selector: '#hero' });
  assert.deepStrictEqual([r.w, r.h], [300, 80], 'crop under emulation');
  const m = await setViewport(2, { width: 390, height: 844, mobile: true });
  assert.strictEqual(m.measured.touch, true);
  assert.deepStrictEqual((await setViewport(2, {})).viewport, { width: 390, height: 844, dpr: 1, mobile: true }, 'status');
  assert.match((await setViewport(2, { width: 50, height: 50 })).error, /100\.\.7680/);
  // Oversized requests are refused before the browser renders them (a 40000px viewport plus a screenshot crashed Edge)
  assert.match((await setViewport(2, { width: 40000, height: 40000 })).error, /100\.\.7680/);
  assert.match((await screenshotTab(2, { clip: { x: 0, y: 0, width: 40000, height: 100 } })).error, /too large for one image/);
  assert.match((await screenshotTab(2, { selector: 'body' })).error, /capture area \d+x20000 CSS px at dpr \d+ is too large/);
  // Visible tab: the plain capture path follows the override too
  await setViewport(1, { width: 1440, height: 900 });
  r = await shot(1, {});
  assert.deepStrictEqual([r.w, r.h], [1440, 900], 'visible viewport 1440x900');
  for (const tab of [1, 2]) {
    const before = detaches;
    const reset = await setViewport(tab, { reset: true });
    assert.strictEqual(reset.viewport, null);
    assert.strictEqual(getViewportOverride(tab), null);
    assert(detaches > before, 'reset releases the pinned session');
  }
  // Checked on the visible tab: a hidden headless target keeps its last layout size until it is shown again
  // (in Edge the hidden tab's innerWidth is back right after reset)
  assert.strictEqual(await evaluate(1, 'innerWidth'), original);
  assert.strictEqual(await evaluate(2, 'navigator.maxTouchPoints'), 0);
  // The user cancelling the infobar (onDetach) drops the override bookkeeping
  await setViewport(2, { width: 390, height: 844 });
  detachListeners.forEach(fn => fn({ tabId: 2 }));
  assert.strictEqual(getViewportOverride(2), null);
  await send('Emulation.clearDeviceMetricsOverride', {}, sessions[2]);

  // Keys on the hidden tab go through real CDP input (focus traversal + :focus-visible), not the DOM fallback
  await evaluate(2, 'document.getElementById("k1").focus(), 1');
  const tab = await doAction(2, { action: 'key', key: 'Tab', wait: 0 }, { source: 'native' });
  assert.strictEqual(tab.mode, 'cdp (tab hidden)');
  assert.strictEqual(await evaluate(2, 'document.activeElement.id + ":" + document.activeElement.matches(":focus-visible")'), 'k2:true');
  await doAction(2, { action: 'key', key: 'Shift+Tab', wait: 0 }, { source: 'native' });
  assert.strictEqual(await evaluate(2, 'document.activeElement.id'), 'k1');
  // Mouse-type actions on the hidden tab still take the DOM path, and say their events were synthetic
  const sc = await doAction(2, { action: 'scroll', deltaY: 100, wait: 0 }, { source: 'native' });
  assert.strictEqual(sc.mode, 'dom-fallback (tab hidden)');
  assert.match(sc.warning, /synthetic DOM events/);
  // Typing on the hidden tab is real input with focus emulated: an editor that ignores synthetic events gets it
  const ty = await doAction(2, { action: 'type', selector: '#ed', text: 'hello', wait: 0 }, { source: 'native' });
  assert.deepStrictEqual([ty.mode, ty.warning], ['cdp (tab hidden)', undefined]);
  assert.strictEqual(await evaluate(2, 'window.trusted.join("")'), 'hello', 'trusted, focused input reached the editor');
  assert.strictEqual(await evaluate(2, 'document.getElementById("ed").textContent'), 'hello');
  // type refuses a target that isn't an editable field (no silent ok), waits for one that shows up late, and
  // warns when no input event reached the page
  const bad = await doAction(2, { action: 'type', selector: '#hero', text: 'x', wait: 0 }, { source: 'native' });
  assert.match(bad.error, /isn't an editable field.*Nothing was typed/);
  await evaluate(2, 'setTimeout(() => { const i = document.createElement("input"); i.id = "late2"; document.body.append(i); }, 800), 1');
  const late = await doAction(2, { action: 'type', selector: '#late2', text: 'ok', wait: 0 }, { source: 'native' });
  assert.ok(!late.error && !late.warning, JSON.stringify(late));
  assert.strictEqual(await evaluate(2, 'document.getElementById("late2").value'), 'ok');
  // With no editable field focused, type refuses instead of pressing keys on the page (single-key site shortcuts)
  await evaluate(2, 'window.pageKeys = 0; document.addEventListener("keydown", () => window.pageKeys++); document.activeElement.blur(), 1');
  const lost = await doAction(2, { action: 'type', text: 'e#', wait: 0 }, { source: 'native' });
  assert.match(lost.error, /no editable field has focus.*Nothing was typed/);
  assert.strictEqual(await evaluate(2, 'window.pageKeys'), 0, 'no key reached the page');
  // Enter that drops focus (a submitted form) stops the rest from landing on the page
  await evaluate(2, 'const f = document.createElement("input"); f.id = "f1"; f.addEventListener("keydown", e => { if (e.key === "Enter") f.blur(); }); document.body.append(f), 1');
  const sub = await doAction(2, { action: 'type', selector: '#f1', text: 'a\nbcd', wait: 0 }, { source: 'native' });
  assert.match(sub.error, /focus left the field after typing "a\\n"/);
  assert.strictEqual(await evaluate(2, 'document.getElementById("f1").value'), 'a');
  // A field that swallows keys (no input event) gets a warning, not a silent ok
  await evaluate(2, 'const w = document.createElement("input"); w.id = "sw"; w.addEventListener("keydown", e => e.preventDefault()); document.body.append(w), 1');
  const sw = await doAction(2, { action: 'type', selector: '#sw', text: 'zz', wait: 0 }, { source: 'native' });
  assert.match(sw.warning, /no input event reached the page/);
  // With several matches the DOM-fallback click takes the visible one on top (a modal's copy) and names it
  const tw = await doAction(2, { action: 'click', selector: '[data-testid="compose"]', wait: 0 }, { source: 'native' });
  assert.strictEqual(tw.hit, 'div#twin2[data-testid="compose"] (in dialog)');
  assert.deepStrictEqual(await evaluate(2, 'twinClicks'), ['in dialog']);
  // Multi-line typing survives an editor that re-renders on Enter and refocuses itself a moment later
  const dr = await doAction(2, { action: 'type', selector: '#draft', text: 'line1\nline2', wait: 0 }, { source: 'native' });
  assert.ok(!dr.error, JSON.stringify(dr));
  assert.strictEqual(await evaluate(2, 'document.getElementById("draft").innerText.trim()'), 'line1\nline2');
  // real=true sends real (trusted) mouse input to the hidden tab
  const rc = await doAction(2, { action: 'click', selector: '#realbtn', real: true, wait: 0 }, { source: 'native' });
  assert.strictEqual(rc.mode, 'cdp mouse (tab hidden, real)', JSON.stringify(rc));
  assert.strictEqual(rc.hit, 'button "real"');
  assert.deepStrictEqual(await evaluate(2, 'realClicks'), [true]);
  // A covered target is refused, not clicked through to whatever is on top (visible tab, and real on a hidden one)
  for (const [tab, extra] of [[1, {}], [2, { real: true }]]) {
    const cv = await doAction(tab, { action: 'click', selector: '#covered', wait: 0, ...extra }, { source: 'native' });
    assert.match(cv.error, /click refused: #covered is not what's on top at its centre \(div\b/, JSON.stringify(cv));
  }
  assert.strictEqual(await evaluate(1, 'coveredClicks') + await evaluate(2, 'coveredClicks'), 0);
  // Keystrokes carry real key codes (keydown-driven apps), clear=true replaces a field's text, Enter types "\r"
  await evaluate(2, 'window.keys = []; document.getElementById("k1").value = "old"; document.getElementById("k1").addEventListener("keydown", e => keys.push(e.code + ":" + e.keyCode)); document.getElementById("k1").addEventListener("keypress", e => keys.push("press:" + e.keyCode)); 1');
  await doAction(2, { action: 'type', selector: '#k1', text: 'B7', clear: true, wait: 0 }, { source: 'native' });
  assert.strictEqual(await evaluate(2, 'document.getElementById("k1").value'), 'B7');
  await doAction(2, { action: 'key', key: 'Enter', wait: 0 }, { source: 'native' });
  assert.deepStrictEqual(await evaluate(2, 'keys.filter(k => k !== "MetaLeft:91" && !k.startsWith("KeyA") && !k.startsWith("ControlLeft"))'),
    ['ShiftLeft:16', 'KeyB:66', 'press:66', 'Digit7:55', 'press:55', 'Enter:13', 'press:13'].filter(k => k !== 'ShiftLeft:16'));

  // run_script: last expression, top-level await/return, a promise result is settled, timeouts fire
  fakeUrl = 'https://test.local/'; // runScript only runs on http(s) pages; the file:// page stands in for one
  const run = (code, ms) => runScript(1, code, ms);
  assert.deepStrictEqual(await run('1 + 1'), { result: 2, type: 'number' });
  assert.deepStrictEqual(await run('const t = document.title; return t.length'), { result: 7, type: 'number' });
  assert.deepStrictEqual(await run('await Promise.resolve(4)'), { result: 4, type: 'number' });
  assert.deepStrictEqual(await run('Promise.resolve({ a: 1 })'), { result: { a: 1 }, type: 'object' });
  assert.deepStrictEqual(await run('({ n: [1, 2] })'), { result: { n: [1, 2] }, type: 'object' });
  assert.match((await run('Promise.reject(new Error("nope"))')).error, /nope/);
  assert.match((await run('new Promise(() => {})', 1000)).error, /timed out after 1000ms/);
  fakeUrl = null;

  // paint keeps a hidden tab rendering: a chain of frame + timer + canvas steps started there runs to the end
  await evaluate(2, `window.chain = ['start']; requestAnimationFrame(() => { chain.push('raf1'); setTimeout(() => requestAnimationFrame(() => {
    const c = document.createElement('canvas'); c.getContext('2d').fillRect(0, 0, 5, 5); c.toBlob(b => chain.push('blob ' + (b.size > 0))); }), 100); }); 1`);
  const pt = await doAction(2, { action: 'paint', ms: 1500, wait: 0 }, { source: 'native' });
  assert.deepStrictEqual([pt.ok, pt.method], [true, 'screencast'], JSON.stringify(pt));
  assert.deepStrictEqual(await evaluate(2, 'chain'), ['start', 'raf1', 'blob true']);
  // A JS dialog blocks the page: the call that hits it says so (not a bare timeout), the next call fails fast,
  // action=dialog closes it, and the page works again; then a reload goes through
  fakeUrl = 'https://test.local/';
  const dl = await runScript(1, 'alert("stuck here"); 1', 2000);
  assert.match(dl.error, /showing a alert dialog \("stuck here"\)/, JSON.stringify(dl));
  // At once, not after its 20s timeout (the ceiling leaves a busy runner 10s)
  const t0 = Date.now();
  assert.match((await runScript(1, '1 + 1', 20000)).error, /alert dialog/);
  assert.ok(Date.now() - t0 < 10000, `fails fast while the dialog is open (${Date.now() - t0}ms)`);
  const hd = await doAction(1, { action: 'dialog', accept: true, wait: 0 }, { source: 'native' });
  assert.deepStrictEqual([hd.ok, hd.dialog.type], [true, 'alert'], JSON.stringify(hd));
  assert.deepStrictEqual(await runScript(1, '1 + 1'), { result: 2, type: 'number' });
  assert.match((await doAction(1, { action: 'dialog', wait: 0 }, { source: 'native' })).error, /no dialog is open/);
  fakeUrl = null;
  const rl = await doAction(1, { action: 'reload', wait: 0 }, { source: 'native' });
  assert.ok(rl.ok && !rl.error, JSON.stringify(rl));
  console.log('capture.test OK (paint, js dialogs + reload, run_script return/await/promise/timeout, hidden-tab trusted typing, crop selector/ref/clip on visible+hidden with scroll restore, full-page tiles, viewport 390/768/1440 + mobile + reset, hidden-tab CDP keys)');
  process.exit(0);
} catch (e) {
  console.error(e);
  process.exit(1);
}
