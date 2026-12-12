// Run: node extension/page.test.mjs   (needs Google Chrome; CHROME=/path overrides)
// Drives the real read/actions/capture modules against a throwaway headless Chrome: chrome.scripting and
// chrome.debugger are stubbed onto one CDP connection to a local test page. Never touches the user's browser.
import assert from 'node:assert';
import { spawn } from 'node:child_process';
import { mkdtempSync, writeFileSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import net from 'node:net';
import http from 'node:http';

const CHROME = process.env.CHROME || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
if (!existsSync(CHROME)) { console.log('SKIP page.test: Chrome not found'); process.exit(0); }

const dir = mkdtempSync(join(tmpdir(), 'bm-page-test-'));
const page = join(dir, 'page.html');
writeFileSync(page, `<!doctype html><html><head><title>BM Test</title></head><body>
<h1>Test Page</h1>
<nav><a href="/home">Home</a> <a href="https://example.org/docs">Docs</a></nav>
<form id="login">
  <label for="email">Email</label> <input id="email" type="email" placeholder="you@example.com">
  <label><input id="remember" type="checkbox" checked> Remember me</label>
  <select id="team"><option>Infra</option><option selected>Apps</option></select>
  <textarea aria-label="Notes"></textarea>
  <button type="button" id="login-btn">Log in</button>
  <input id="file" type="file" multiple>
</form>
<div role="dialog"><input id="dfile" type="file" data-testid="dlgFile"></div>
<div role="button" aria-label="Refresh dashboard" id="refresh">↻</div>
<div id="open-panel" style="cursor:pointer" onclick="window.opened=(window.opened||0)+1"><span>Open panel</span></div>
<div id="stmt" style="cursor:pointer"><div><p>View <b>Statement</b></p></div></div>
<div role="button" aria-label="Panel A" id="inv"><p>Download Invoice</p></div>
<div style="display:none"><button>Secret</button></div>
<span aria-hidden="true"><button>Ghost</button></span>
<div style="visibility:hidden"><button>Invisible</button></div>
<x-card id="card"></x-card>
<article><p>This article explains how browser-manage reads pages for agents, with stable refs and no focus changes.</p>
<p>Second paragraph of the article body, long enough to count as the main content of this page for page text.</p></article>
<div id="spinner">Loading…</div>
<script>
  window.clicks = 0; window.shadowClicks = 0; window.inputs = 0; window.changes = 0; window.stmtClicks = 0;
  document.getElementById('stmt').addEventListener('click', () => window.stmtClicks++);
  document.getElementById('login-btn').addEventListener('click', () => window.clicks++);
  const f = document.getElementById('file');
  f.addEventListener('input', () => window.inputs++);
  f.addEventListener('change', () => { window.changes++; window.files = [...f.files].map(x => x.name + ':' + x.size); });
  customElements.define('x-card', class extends HTMLElement {
    constructor() { super(); const r = this.attachShadow({ mode: 'open' });
      r.innerHTML = '<button id="s">Shadow Save</button><input placeholder="Shadow input">';
      r.getElementById('s').addEventListener('click', () => window.shadowClicks++); }
  });
  // Started by the wait_for checks, not at load: these change the page height, and on a slow runner a change landing
  // between an action's hit test and its click moved the target away from the click (CI flake, macos-15)
  window.startLate = () => {
    setTimeout(() => { const d = document.createElement('div'); d.id = 'late'; d.textContent = 'Loaded later'; document.body.append(d); }, 300);
    setTimeout(() => document.getElementById('spinner').remove(), 500);
  };
</script></body></html>`);

// Local http pages (127.0.0.1 only) for navigation: navigate takes http(s) URLs, and the test page is a file
const HTML = (title, body) => `<!doctype html><html><head><title>${title}</title></head><body>${body}</body></html>`;
const ROUTES = { '/a': HTML('Page A', '<h1>Alpha</h1><p>first page</p>'), '/b': HTML('Page B', '<h1>Beta</h1><h2>Second</h2><p>second page</p>'),
  // Action reports: a dialog opener, a button that does nothing, a late status line, an alert, a checkbox, an upload
  '/ui': HTML('UI', `<h1>UI</h1><button id="open">Download</button> <button id="noop">Nothing</button> <button id="save">Save</button>
    <button id="al">Alert</button> <input id="cb" type="checkbox" aria-label="Agree"> <input id="up" type="file">
    <script>
      document.getElementById('open').onclick = () => document.body.insertAdjacentHTML('beforeend', '<div role="dialog" aria-label="Download statement"><p>Choose a format</p><button>PDF</button></div>');
      document.getElementById('save').onclick = () => setTimeout(() => document.body.insertAdjacentHTML('beforeend', '<p role="status">Saved</p>'), 1000);
      document.getElementById('al').onclick = () => alert('Are you sure?');
      document.getElementById('up').onchange = e => document.body.insertAdjacentHTML('beforeend', '<p role="status">Uploaded ' + e.target.files.length + '</p>');
    </script>`),
  // Downloads: a link to a file that needs the session cookie, a blob: link the page made, a button with no URL
  '/dl': HTML('Downloads', `<a id="lnk" href="/file">Statement PDF</a> <a id="bl">Blob file</a> <button id="nolink">No link</button>
    <script>document.getElementById('bl').href = URL.createObjectURL(new Blob(['blob-bytes'], { type: 'text/plain' }));</script>`) };
const server = http.createServer((req, res) => {
  const path = new URL(req.url, 'http://x').pathname;
  // Page A sets the session cookie; /file answers only with it (so a download proves the page's cookies went along)
  if (path === '/a') res.setHeader('set-cookie', 'sid=abc123; Path=/');
  if (path === '/file') {
    if (!/\bsid=abc123\b/.test(req.headers.cookie || '')) { res.writeHead(401, { 'content-type': 'text/plain' }); res.end('no session'); return; }
    res.writeHead(200, { 'content-type': 'application/pdf', 'content-disposition': 'attachment; filename="stmt.pdf"' });
    res.end('secret-bytes');
    return;
  }
  if (path === '/forbidden') { res.writeHead(403, { 'content-type': 'text/plain; charset=utf-8' }); res.end('Forbidden: session expired'); return; }
  // Answers after 20s: a navigation that is still loading when its timeout_ms runs out
  if (path === '/slow') { setTimeout(() => { res.writeHead(200, { 'content-type': 'text/html' }); res.end(HTML('Slow', '<h1>Slow</h1>')); }, 20000).unref(); return; }
  if (!ROUTES[path]) { res.writeHead(404); res.end('not found'); return; }
  res.writeHead(200, { 'content-type': 'text/html' });
  res.end(ROUTES[path]);
});
await new Promise(r => server.listen(0, '127.0.0.1', r));
server.unref();
const base = `http://127.0.0.1:${server.address().port}`;
// Another port is another origin, and this one sends no CORS headers: the page's fetch of it fails
const other = http.createServer((req, res) => { res.writeHead(200, { 'content-type': 'text/plain' }); res.end('cross-bytes'); });
await new Promise(r => other.listen(0, '127.0.0.1', r));
other.unref();
const base2 = `http://127.0.0.1:${other.address().port}`;

const port = await new Promise(res => { const s = net.createServer().listen(0, () => { const p = s.address().port; s.close(() => res(p)); }); });
const chrome = spawn(CHROME, ['--headless=new', `--remote-debugging-port=${port}`, `--user-data-dir=${join(dir, 'profile')}`,
  // --hide-scrollbars: Linux draws classic scrollbars that take 15px from the viewport (macOS overlays them)
  '--no-first-run', '--no-default-browser-check', '--hide-scrollbars', 'about:blank'], { stdio: 'ignore' });
let ws;
let cleaned = false;
const cleanup = () => {
  if (cleaned) return; cleaned = true;
  try { ws?.close(); } catch {}
  chrome.kill('SIGKILL');
  // Chrome may still be flushing its profile dir; leftovers in tmp are harmless
  try { rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }); } catch {}
};
process.on('exit', cleanup);
// Killed by a timeout (scripts/test.sh sends SIGTERM): still take Chrome and its temp profile down
for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, () => { cleanup(); process.exit(1); });

try {
  let target;
  // Chrome can take several seconds to open its DevTools port (CI runners, a busy machine)
  for (let i = 0; i < 300 && !target; i++) {
    try { target = await (await fetch(`http://127.0.0.1:${port}/json/new?file://${page}`, { method: 'PUT' })).json(); }
    catch { await new Promise(r => setTimeout(r, 100)); }
  }
  if (!target?.webSocketDebuggerUrl) throw new Error(`Chrome never opened its DevTools port ${port} (CHROME=${CHROME})`);
  ws = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((res, rej) => { ws.onopen = res; ws.onerror = rej; });
  let seq = 0; const waiting = new Map();
  // CDP events go to the stubbed chrome.debugger.onEvent listeners (dialogs, screencast frames); the main frame's
  // start/stop of loading is the tab's status, like chrome.tabs reports it
  const eventListeners = [];
  let navLoading = false, dialogOpen = false, lastTab = { url: '', title: '' };
  ws.onmessage = ev => {
    const m = JSON.parse(ev.data);
    if (m.id && waiting.has(m.id)) { const { res, rej } = waiting.get(m.id); waiting.delete(m.id); m.error ? rej(new Error(m.error.message)) : res(m.result); return; }
    if (!m.method) return;
    if (m.params?.frameId === target.id && m.method === 'Page.frameStartedLoading') navLoading = true;
    if (m.params?.frameId === target.id && m.method === 'Page.frameStoppedLoading') navLoading = false;
    if (m.method === 'Page.javascriptDialogOpening') dialogOpen = true;
    if (m.method === 'Page.javascriptDialogClosed') dialogOpen = false;
    eventListeners.forEach(fn => fn({ tabId: 1 }, m.method, m.params));
  };
  const send = (method, params = {}) => new Promise((res, rej) => { const id = ++seq; waiting.set(id, { res, rej }); ws.send(JSON.stringify({ id, method, params })); });
  const evaluate = async expr => (await send('Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise: true })).result.value;
  // A page handler can run a beat after the input command returns on a slow CI runner: poll for the count, up to 5s
  // (it returns as soon as the value is there)
  const settles = async (expr, want) => {
    const end = performance.now() + 5000;
    let v;
    while ((v = await evaluate(expr)) !== want && performance.now() < end) await new Promise(r => setTimeout(r, 50));
    return v;
  };
  // Up to 30s for the test page itself to finish parsing: the target starts on about:blank (already 'complete'),
  // and a slow CI runner read the page half-built at 5s
  for (let i = 0; i < 300 && (await evaluate("location.protocol + document.readyState").catch(() => '')) !== 'file:complete'; i++) await new Promise(r => setTimeout(r, 100));
  await send('Page.enable');

  const TAB = 1;
  let blockDebugger = false;
  const detachListeners = [];
  // Like Chrome dropping our attachment (e.g. another extension's frame appeared): cdp.js forgets the session
  const block = on => { blockDebugger = on; if (on) detachListeners.forEach(fn => fn({ tabId: TAB })); };
  const noop = () => ({ addListener() {}, removeListener() {} });
  globalThis.chrome = {
    scripting: { executeScript: async ({ func, args }) => [{ result: await evaluate(`(${func})(...${JSON.stringify(args || [])})`) }] },
    debugger: {
      attach: async () => { if (blockDebugger) throw new Error('Cannot access a chrome-extension:// URL of different extension'); },
      detach: async () => {}, sendCommand: (_t, method, params) => send(method, params),
      onEvent: { addListener: fn => eventListeners.push(fn), removeListener: fn => eventListeners.splice(eventListeners.indexOf(fn), 1) },
      onDetach: { addListener: fn => detachListeners.push(fn) },
    },
    tabs: {
      // While a navigation is pending the old page may not answer an evaluate until it commits, and a JS dialog blocks
      // it: no page call then (chrome.tabs.get itself never waits on the page)
      get: async id => ({ id, windowId: 1, active: true, ...(dialogOpen ? lastTab : navLoading ? { url: lastTab.url, title: lastTab.title, status: 'loading' }
        : await evaluate('({ url: location.href, title: document.title, rs: document.readyState })')
          .then(x => (lastTab = { url: x.url, title: x.title, status: x.rs === 'complete' ? 'complete' : 'loading' }), () => ({ ...lastTab, status: 'loading' }))) }),
      // Like chrome.tabs.update: the navigation starts, the call doesn't wait for it
      update: async (_id, props) => { if (props.url) { navLoading = true; send('Page.navigate', { url: props.url }).catch(() => {}); } return {}; },
      // Edge's answer on a tab nobody clicked in (history intervention): back then goes through the page's history.go
      goBack: async () => { throw new Error('Cannot find a next page in history.'); },
      goForward: async () => { throw new Error('Cannot find a next page in history.'); },
      onCreated: noop(), onUpdated: noop(),
    },
    windows: { get: async id => ({ id, state: 'normal', focused: true }) },
    storage: { local: { get: async () => ({}), set: async () => {} } },
  };
  const { readPage, findInPage, getPageText, waitFor } = await import('./src/read.js');
  const { uploadFiles } = await import('./src/upload.js');
  const { doAction } = await import('./src/actions.js');
  const { screenshotTab } = await import('./src/capture.js');
  const { domAction } = await import('./src/page.js');
  const native = { source: 'native' };
  const refFor = (tree, needle) => { const l = tree.split('\n').find(x => x.includes(needle)); assert(l, `no line with ${needle}:\n${tree}`); return l.match(/\[ref=(\d+)\]/)[1]; };

  // read_page, interactive
  let r = await readPage(TAB, {});
  assert.ifError(r.error);
  const t = r.tree;
  for (const want of ['link "Home"', 'link "Docs"', 'textbox "Email"', 'placeholder="you@example.com"', 'checkbox "Remember me"', 'checked',
    'combobox', 'value="Apps"', 'textbox "Notes"', 'button "Log in"', 'fileinput', 'button "Refresh dashboard"', 'clickable "Open panel"',
    'button "Shadow Save"', 'textbox [ref=', 'placeholder="Shadow input"']) assert(t.includes(want), `missing ${want}:\n${t}`);
  for (const no of ['Secret', 'Ghost', 'Invisible', 'Test Page']) assert(!t.includes(no), `should not list ${no}:\n${t}`);
  assert.match(t, /link "Docs" \[ref=\d+\] href="https:\/\/example.org\/docs"/);
  assert.strictEqual(r.title, 'BM Test');
  const loginRef = refFor(t, 'button "Log in"');
  assert.strictEqual(refFor((await readPage(TAB, {})).tree, 'button "Log in"'), loginRef, 'refs must be stable across reads');

  // filter=all: headings/text, no double-listed button text, hidden still excluded
  const all = (await readPage(TAB, { filter: 'all' })).tree;
  assert(all.includes('heading "Test Page" [ref=') && all.includes('level=1'), all);
  assert(all.includes('paragraph "This article explains'), all);
  assert.strictEqual(all.split('\n').filter(l => l.includes('Log in')).length, 1, 'button text must not repeat as text lines');
  assert(!all.includes('Secret'));

  // ref subtree + truncation
  const formRef = refFor(all, 'form');
  const sub = (await readPage(TAB, { ref: formRef })).tree;
  assert(sub.includes('textbox "Email"') && !sub.includes('link "Home"'), sub);
  const small = await readPage(TAB, { maxChars: 120 });
  assert(small.truncated && small.chars > 120 && small.tree.length <= 120, JSON.stringify(small).slice(0, 300));
  assert.match((await readPage(TAB, { ref: 99999 })).error, /ref 99999 not found/);

  // find
  const top = async q => (await findInPage(TAB, q)).lines[0];
  assert.match(await top('login button'), /^button "Log in"/);
  assert.match(await top('email'), /^textbox "Email"/);
  assert.match(await top('shadow save'), /^button "Shadow Save"/);
  assert.match(await top('refresh'), /Refresh dashboard/);
  assert.strictEqual((await findInPage(TAB, 'zzzz nothing')).lines.length, 0);
  // text inside a named node (aria-label wins the name): found through the text fallback, as its clickable ancestor
  assert.match(await top('download invoice'), /^button "Download Invoice" \[ref=\d+\]/);

  // page text: the main content by default; a selector (open shadow roots too) or a ref scopes it
  const pt = await getPageText(TAB, { maxChars: 50000 });
  assert.strictEqual(pt.source, '<article>');
  assert(pt.text.includes('stable refs and no focus changes') && !pt.text.includes('Log in'), pt.text);
  assert.deepStrictEqual([pt.offset, pt.returned, pt.more, pt.chars], [0, pt.chars, 0, pt.text.length]);
  const small100 = await getPageText(TAB, { maxChars: 40 }); // clamped up to 100
  assert.deepStrictEqual([small100.returned, small100.more, small100.truncated], [100, pt.chars - 100, true], JSON.stringify(small100));
  r = await getPageText(TAB, { selector: 'nav' });
  assert.deepStrictEqual([r.source, r.text], ['<nav> (selector)', 'Home Docs'], JSON.stringify(r));
  r = await getPageText(TAB, { selector: '#s' });
  assert.deepStrictEqual([r.source, r.text], ['<button#s> (selector)', 'Shadow Save'], JSON.stringify(r));
  r = await getPageText(TAB, { ref: formRef });
  assert(r.source === `<form#login> (ref ${formRef})` && r.text.includes('Email') && !r.text.includes('Test Page'), JSON.stringify(r));
  // innerText empty (visibility:hidden here; a tab that never painted in real life), textContent not: read that
  r = await getPageText(TAB, { selector: 'div[style="visibility:hidden"]' });
  assert.deepStrictEqual([r.source, r.text], ['<div> (selector) (textContent)', 'Invisible'], JSON.stringify(r));
  // Pages of 1000 chars from offset 0, 1000, ... put back together are the whole text; past the end is no error
  await evaluate("const lg = document.createElement('div'); lg.id = 'long'; lg.textContent = Array.from({ length: 600 }, (_, i) => 'word' + i).join(' '); document.body.append(lg), 1");
  const whole = await getPageText(TAB, { selector: '#long', maxChars: 100000 });
  assert(whole.chars > 4000 && whole.more === 0, JSON.stringify({ ...whole, text: undefined }));
  let joined = '', pages = 0;
  for (let off = 0; ; off += 1000, pages++) {
    const pg = await getPageText(TAB, { selector: '#long', maxChars: 1000, offset: off });
    assert.deepStrictEqual([pg.offset, pg.chars, pg.more], [off, whole.chars, Math.max(0, whole.chars - off - 1000)]);
    joined += pg.text;
    if (!pg.more) break;
  }
  assert.strictEqual(joined, whole.text);
  assert.strictEqual(pages, Math.ceil(whole.chars / 1000) - 1);
  r = await getPageText(TAB, { selector: '#long', offset: whole.chars + 10 });
  assert.deepStrictEqual([r.returned, r.more, r.text, r.chars], [0, 0, '', whole.chars]);
  await evaluate("document.getElementById('long').remove(), 1");
  assert.match((await getPageText(TAB, { selector: '#nope' })).error, new RegExp(`^selector not found: #nope \\(the page has ${pt.chars} chars without a selector\\)$`));
  assert.match((await getPageText(TAB, { selector: 'div[' })).error, /^bad selector/);
  assert.match((await getPageText(TAB, { ref: 99999 })).error, /ref 99999 not found/);

  // pageState, the change report's snapshot: title, dialogs, notices (alerts and invalid fields before headings),
  // the target's state, interactive elements, text length
  const { pageState } = await import('./src/page.js');
  let st = await evaluate(`(${pageState})('#remember')`);
  assert.deepStrictEqual([st.title, st.target, st.dialogs.length, st.url.endsWith('page.html')], ['BM Test', { checked: true }, 1, true], JSON.stringify(st));
  assert(st.notes.includes('heading "Test Page"') && st.elements > 10 && st.text > 100, JSON.stringify(st));
  await evaluate(`document.body.insertAdjacentHTML('beforeend', '<div role="alert" id="al">Saved!</div><input id="bad" aria-invalid="true" aria-label="Amount" aria-describedby="bad-msg"><span id="bad-msg">Too big</span>'), 1`);
  st = await evaluate(`(${pageState})('#team')`);
  assert.deepStrictEqual(st.notes.slice(0, 2), ['alert "Saved!"', 'invalid "Amount: Too big"'], JSON.stringify(st.notes));
  assert.deepStrictEqual(st.target, { value_length: 4 });
  assert.strictEqual((await evaluate(`(${pageState})('#s')`)).target !== null, true, 'the target is found inside a shadow root');
  await evaluate("['al', 'bad', 'bad-msg'].forEach(id => document.getElementById(id).remove()), 1");

  // actions by ref: CDP path (visible headless tab), shadow DOM included; click reports `at`
  r = await doAction(TAB, { action: 'click', ref: `ref_${loginRef}`, wait: 0 }, native);
  assert(r.ok && r.at && typeof r.at.x === 'number', JSON.stringify(r));
  assert.strictEqual(await settles('window.clicks', 1), 1);
  const shadowRef = refFor(t, 'button "Shadow Save"');
  r = await doAction(TAB, { action: 'click', ref: Number(shadowRef), wait: 0 }, native);
  assert(r.ok, JSON.stringify(r)); assert.strictEqual(await settles('window.shadowClicks', 1), 1);
  r = await doAction(TAB, { action: 'type', ref: refFor(t, 'textbox "Email"'), text: 'a@b.co', wait: 0 }, native);
  assert(r.ok, JSON.stringify(r)); assert.strictEqual(await evaluate("document.getElementById('email').value"), 'a@b.co');
  assert.match((await doAction(TAB, { action: 'click', ref: 424242, wait: 0 }, native)).error, /ref 424242 not found/);
  // click by visible text: text split across nodes, handler on a pointer-cursor div two levels up
  r = await doAction(TAB, { action: 'click', text: 'view statement', wait: 0 }, native);
  assert(r.ok, JSON.stringify(r)); assert.strictEqual(await settles('window.stmtClicks', 1), 1);
  assert.match((await doAction(TAB, { action: 'click', text: 'no such words here', wait: 0 }, native)).error, /no element with text/);
  // Each text click removes its own mark afterwards, inside shadow roots too: no mark is left on the page
  const MARKS = `[document, document.getElementById('card').shadowRoot].reduce((n, root) => n + [...root.querySelectorAll('*')].filter(e => e.getAttributeNames().some(a => a.startsWith('data-bm-text'))).length, 0)`;
  r = await doAction(TAB, { action: 'click', text: 'Shadow Save', wait: 0 }, native);
  assert(r.ok, JSON.stringify(r)); assert.strictEqual(await settles('window.shadowClicks', 2), 2);
  r = await doAction(TAB, { action: 'click', text: 'Log in', wait: 0 }, native);
  assert(r.ok, JSON.stringify(r)); assert.strictEqual(await settles('window.clicks', 2), 2);
  assert.strictEqual(await settles(MARKS, 0), 0);
  // A common first word on a big page: each hit's ancestors are read only until their text is too long (reading
  // the whole wrapper's text for every hit took over 1s here). Measured as the text the page's getters hand out during
  // the click, not in ms on a shared runner: about 1M chars when reads stop early, 3000 hits x the wrapper's 40k chars
  // (over 100M) when they don't
  await evaluate(`const big = document.createElement('div'); big.id = 'big'; big.innerHTML = '<div>' + Array.from({ length: 3000 }, (_, i) => '<p>the item ' + i + '</p>').join('') + '</div><span style="cursor:pointer" onclick="window.needle = 1">the needle</span>'; document.body.append(big), 1`);
  await evaluate(`window.textRead = 0; window.textGetters = [[Node.prototype, 'textContent'], [Node.prototype, 'nodeValue'],
    [CharacterData.prototype, 'data'], [Text.prototype, 'wholeText'], [HTMLElement.prototype, 'innerText']].map(([o, k]) => {
    const d = Object.getOwnPropertyDescriptor(o, k);
    Object.defineProperty(o, k, { ...d, get() { const v = d.get.call(this); if (typeof v === 'string') window.textRead += v.length; return v; } });
    return [o, k, d];
  }), 1`);
  r = await doAction(TAB, { action: 'click', text: 'the needle', wait: 0 }, native);
  const textRead = await evaluate('window.textGetters.forEach(([o, k, d]) => Object.defineProperty(o, k, d)), window.textRead');
  assert(r.ok && textRead > 0 && textRead < 12e6, JSON.stringify({ ...r, textRead }));
  assert.strictEqual(await evaluate('window.needle'), 1);
  await evaluate("document.getElementById('big').remove(), 1");
  // Which element a text click picks: the exact text over a longer one holding it ("Save" over "Save draft", which comes
  // first), and of two exact matches the visible one (a hidden "Save" comes first)
  await evaluate(`document.body.insertAdjacentHTML('beforeend', '<div id="savebar"><button id="sd">Save draft</button><div style="display:none"><button id="sh">Save</button></div> <button id="sv">Save</button></div>');
    window.saveHits = []; for (const b of document.querySelectorAll('#savebar button')) b.addEventListener('click', () => window.saveHits.push(b.id)); 1`);
  r = await doAction(TAB, { action: 'click', text: 'Save', wait: 0 }, native);
  assert(r.ok, JSON.stringify(r));
  assert.strictEqual(await settles("window.saveHits.join(',')", 'sv'), 'sv');
  // Only a longer text holds it: that one
  r = await doAction(TAB, { action: 'click', text: 'save dra', wait: 0 }, native);
  assert(r.ok, JSON.stringify(r));
  assert.strictEqual(await settles("window.saveHits.join(',')", 'sv,sd'), 'sv,sd');
  await evaluate("document.getElementById('savebar').remove(), 1");
  // no target at all, or one that resolves to <body>: refused instead of an ok for nothing
  assert.match((await doAction(TAB, { action: 'click', wait: 0 }, native)).error, /click needs a target/);
  assert.match(await evaluate(`document.activeElement.blur(), (${domAction})(${JSON.stringify({ action: 'click', x: 1, y: 2000 })})`), /no element|nothing clickable/);
  // DOM fallback (hidden tabs / blocked debugger) resolves refs inside shadow roots too
  assert.deepStrictEqual(await evaluate(`(${domAction})(${JSON.stringify({ action: 'click', selector: `[data-bm-ref="${shadowRef}"]` })})`), { ok: true, hit: 'button#s' });
  assert.strictEqual(await settles('window.shadowClicks', 3), 3);
  r = await (async () => { block(true); try { return await doAction(TAB, { action: 'click', ref: loginRef, wait: 0 }, native); } finally { block(false); } })();
  assert(r.ok && /debugger blocked/.test(r.mode), JSON.stringify(r)); assert.strictEqual(await settles('window.clicks', 3), 3);
  // Concurrent text clicks on one tab each click their own element (one mark per call; a shared mark sent both
  // clicks to the element marked last). Hidden tab, so each click is one DOM step and the two can't interleave
  const getTab = globalThis.chrome.tabs.get;
  globalThis.chrome.tabs.get = async id => ({ ...(await getTab(id)), active: false });
  const before = await evaluate('[window.stmtClicks, window.opened || 0, window.clicks]');
  try {
    const both = await Promise.all(['view statement', 'Open panel', 'Log in', 'Log in'].map(text => doAction(TAB, { action: 'click', text, wait: 0 }, native)));
    assert(both.every(x => x.ok), JSON.stringify(both));
  } finally {
    globalThis.chrome.tabs.get = getTab;
  }
  assert.deepStrictEqual(await evaluate('[window.stmtClicks, window.opened || 0, window.clicks]'), [before[0] + 1, before[1] + 1, before[2] + 2]);
  assert.strictEqual(await settles(MARKS, 0), 0);

  // upload: debugger path with real paths, then the in-page fallback with base64 when the debugger is blocked
  const fileRef = refFor(t, 'fileinput');
  const f1 = join(dir, 'a.txt'), f2 = join(dir, 'b.csv');
  writeFileSync(f1, 'hello'); writeFileSync(f2, 'x,y\n1,2\n');
  r = await uploadFiles(TAB, { ref: fileRef, paths: [f1, f2] });
  assert(r.ok && r.mode === 'debugger', JSON.stringify(r));
  assert.deepStrictEqual(await evaluate('window.files'), ['a.txt:5', 'b.csv:8']);
  assert.strictEqual(await evaluate('window.changes'), 1); assert(await evaluate('window.inputs') >= 1);
  block(true);
  r = await uploadFiles(TAB, { selector: '#file', paths: [f1], files: [{ name: 'c.txt', type: 'text/plain', b64: Buffer.from('fallback!').toString('base64') }] });
  assert(r.ok && /in-page/.test(r.mode), JSON.stringify(r));
  assert.deepStrictEqual(await evaluate('window.files'), ['c.txt:9']); assert.strictEqual(await evaluate('window.changes'), 2);
  assert.match((await uploadFiles(TAB, { selector: '#file', paths: [f1] })).error, /too large for the in-page fallback/);
  block(false);
  assert.match((await uploadFiles(TAB, { selector: '#email', paths: [f1] })).error, /not a file input/);
  // Several file inputs match: the one in the open dialog gets the file, and the result names it
  r = await uploadFiles(TAB, { selector: 'input[type=file]', paths: [f1] });
  assert.deepStrictEqual([r.ok, r.target, r.matches], [true, 'input[data-testid="dlgFile"] (in dialog)', 2], JSON.stringify(r));
  assert.strictEqual(await evaluate("document.getElementById('dfile').files.length"), 1);
  assert.match((await uploadFiles(TAB, { selector: '#nope', paths: [f1] })).error, /no element matches #nope/);
  // An invalid selector says so, on both paths (not CDP's "Object id doesn't reference a Node")
  assert.match((await uploadFiles(TAB, { selector: '##f', paths: [f1] })).error, /^bad selector: .*'##f' is not a valid selector/);
  block(true);
  r = await uploadFiles(TAB, { selector: '##f', paths: [f1], files: [{ name: 'c.txt', type: 'text/plain', b64: 'eA==' }] });
  block(false);
  assert.match(r.error, /^bad selector: .*'##f' is not a valid selector/, JSON.stringify(r));

  // wait_for (from here the page adds #late at 0.3s and removes #spinner at 0.5s)
  assert.deepStrictEqual(await evaluate("[!!document.getElementById('late'), !!document.getElementById('spinner')]"), [false, true]);
  await evaluate('window.startLate(), 1');
  r = await waitFor(TAB, { selector: '#late', timeoutMs: 5000 }); assert(r.ok, JSON.stringify(r));
  r = await waitFor(TAB, { selector: '#spinner', gone: true, timeoutMs: 5000 }); assert(r.ok, JSON.stringify(r));
  r = await waitFor(TAB, { text: 'Loaded later', urlContains: 'page.html' }); assert(r.ok && r.matched.includes('url'), JSON.stringify(r));
  // Ends at its own 600ms, not the 10s default: the ceiling leaves a busy runner 5s
  const t0 = Date.now();
  r = await waitFor(TAB, { selector: '#never', timeoutMs: 600 });
  assert(/timed out after 600ms/.test(r.error) && Date.now() - t0 < 6000, JSON.stringify({ ...r, ms: Date.now() - t0 }));
  assert.match((await waitFor(TAB, {})).error, /needs selector/);

  // visible mode: the live page is told it is visible (spoof installed), a second call extends, ms=0 removes it
  const { setVisible } = await import('./src/visible.js');
  r = await setVisible(TAB, { ms: 5000 });
  assert(r.ok && r.visible && r.page === 'on', JSON.stringify(r));
  assert.strictEqual(await evaluate("!!window.__bmVisible && document.visibilityState + '/' + document.hidden"), 'visible/false');
  assert((await setVisible(TAB, { ms: 5000 })).extended);
  r = await setVisible(TAB, { ms: 0 });
  assert(r.ok && r.visible === false && r.stopped, JSON.stringify(r));
  assert.strictEqual(await evaluate('typeof window.__bmVisible'), 'undefined');
  assert.match((await setVisible(TAB, { ms: 0 })).note, /was not on/);

  // run_script timeout: a script still running is really stopped (Runtime.terminateExecution), so the page answers
  // again; one that only awaits is left alone. runScript only runs on http(s) tabs, and the test page is a file: URL
  const { runScript } = await import('./src/script.js');
  const realGet = globalThis.chrome.tabs.get;
  globalThis.chrome.tabs.get = async id => ({ ...(await realGet(id)), url: 'https://bm.test/' });
  try {
    r = await runScript(TAB, 'while (true) {}', 1000);
    assert.match(r.error, /timed out after 1000ms; it was still running and has been stopped/, JSON.stringify(r));
    assert.strictEqual(await Promise.race([evaluate('1 + 1'), new Promise(res => setTimeout(() => res('page still hung'), 3000))]), 2);
    r = await runScript(TAB, 'await new Promise(() => {})', 1000);
    assert.match(r.error, /timed out after 1000ms; it was waiting/, JSON.stringify(r));
    assert.deepStrictEqual(await runScript(TAB, '6 * 7', 2000), { result: 42, type: 'number' });
    assert.deepStrictEqual(await runScript(TAB, '1n + 2n', 2000), { result: '3n', type: 'bigint', unserializable: true });
  } finally {
    globalThis.chrome.tabs.get = realGet;
  }

  // evalValue in a real page: a throwing expression rejects with the page's error
  const { withDebugger, evalValue } = await import('./src/cdp.js');
  await assert.rejects(withDebugger(TAB, cmd => evalValue(cmd, 'null.x')), /^Error: page script failed: TypeError: Cannot read properties of null/);
  assert.strictEqual(await withDebugger(TAB, cmd => evalValue(cmd, '2 + 3')), 5);

  // screenshots report dpr
  r = await screenshotTab(TAB, {});
  assert(r.data && typeof r.dpr === 'number', JSON.stringify({ ...r, data: r.data && r.data.length }));

  // Navigation waits: navigate between two local pages waits for the load and the DOM to settle, says where the tab
  // ended up, and reports the url and title change and what the new page shows
  r = await doAction(TAB, { action: 'navigate', url: `${base}/a` }, native);
  assert.deepStrictEqual([r.ok, r.action, r.tab_id, r.url, r.title, r.ready], [true, 'navigate', TAB, `${base}/a`, 'Page A', 'complete'], JSON.stringify(r));
  // At least the 500ms quiet period; the 2s cap is pinned on the virtual clock (actions.test), so here only a ceiling a
  // busy runner can't reach (the cap, plus a last 1.5s probe, plus 2.5s)
  assert(r.settled_ms >= 400 && r.settled_ms < 6000 && r.painted === false, JSON.stringify(r));
  assert.deepStrictEqual(r.changed.url, { from: `file://${page}`, to: `${base}/a` });
  assert.deepStrictEqual(r.changed.title, { from: 'BM Test', to: 'Page A' });
  assert.deepStrictEqual(r.changed.appeared, ['heading "Alpha"'], JSON.stringify(r.changed));
  r = await doAction(TAB, { action: 'navigate', url: `${base}/b` }, native);
  assert.deepStrictEqual(r.changed, { url: { from: `${base}/a`, to: `${base}/b` }, title: { from: 'Page A', to: 'Page B' }, appeared: ['heading "Beta"', 'heading "Second"'] });
  r = await doAction(TAB, { action: 'back' }, native);
  assert.deepStrictEqual([r.ok, r.url, r.ready, r.changed.url], [true, `${base}/a`, 'complete', { from: `${base}/b`, to: `${base}/a` }], JSON.stringify(r));
  // forward takes the same way round; with really nothing to go to (no later entry; no earlier one once the history
  // is cleared) the browser's own error stands and the tab stays where it is
  r = await doAction(TAB, { action: 'forward' }, native);
  assert.deepStrictEqual([r.ok, r.url, r.changed.url], [true, `${base}/b`, { from: `${base}/a`, to: `${base}/b` }], JSON.stringify(r));
  assert.deepStrictEqual(await doAction(TAB, { action: 'forward' }, native), { error: 'Cannot find a next page in history.' });
  await send('Page.resetNavigationHistory');
  assert.strictEqual(await evaluate('navigation.canGoBack'), false, 'the history was cleared');
  assert.deepStrictEqual(await doAction(TAB, { action: 'back' }, native), { error: 'Cannot find a next page in history.' });
  assert.strictEqual(await evaluate('location.href'), `${base}/b`);
  // report=false: no snapshots, no changed
  r = await doAction(TAB, { action: 'navigate', url: `${base}/b`, report: false }, native);
  assert.deepStrictEqual([r.ok, r.title, 'changed' in r], [true, 'Page B', false], JSON.stringify(r));
  // A hidden tab gets screencast frames while it settles; paint=false never attaches just to paint
  globalThis.chrome.tabs.get = async id => ({ ...(await getTab(id)), active: false });
  try {
    r = await doAction(TAB, { action: 'navigate', url: `${base}/a` }, native);
    assert.deepStrictEqual([r.ok, r.title, r.painted], [true, 'Page A', true], JSON.stringify(r));
    r = await doAction(TAB, { action: 'navigate', url: `${base}/b`, paint: false }, native);
    assert.deepStrictEqual([r.ok, r.title, r.painted], [true, 'Page B', false], JSON.stringify(r));
  } finally {
    globalThis.chrome.tabs.get = getTab;
  }
  // Still loading when timeout_ms runs out: ready 'loading' and a warning, not an error. Back after its 1s, not the 20s
  // load or the 15s default timeout (the ceiling leaves a busy runner 7s)
  const tSlow = Date.now();
  r = await doAction(TAB, { action: 'navigate', url: `${base}/slow`, timeoutMs: 1000 }, native);
  assert.deepStrictEqual([r.ok, r.ready, r.loading, /still loading/.test(r.warning), r.changed.unknown], [true, 'loading', true, true, 'the page is still loading'], JSON.stringify(r));
  assert(Date.now() - tSlow < 8000, `slow navigate took ${Date.now() - tSlow}ms`);
  r = await doAction(TAB, { action: 'navigate', url: `${base}/a` }, native);
  assert.strictEqual(r.title, 'Page A', JSON.stringify(r));

  // Action reports: what a click changed, expect_*, a JS dialog ending the wait, the nothing-changed warning
  r = await doAction(TAB, { action: 'navigate', url: `${base}/ui` }, native);
  assert.strictEqual(r.title, 'UI', JSON.stringify(r));
  r = await doAction(TAB, { action: 'click', selector: '#open', wait: 0 }, native);
  assert.deepStrictEqual([r.ok, r.action, r.title, r.ready], [true, 'click', 'UI', 'complete'], JSON.stringify(r));
  // Focus on the clicked button itself is no news; the dialog's PDF button and its text are
  assert.deepStrictEqual([r.changed.dialog_opened, r.changed.elements, r.changed.focus, r.changed.text > 20], [['Download statement'], 1, undefined, true], JSON.stringify(r.changed));
  r = await doAction(TAB, { action: 'click', selector: '#cb', wait: 0 }, native);
  assert.strictEqual(r.changed.target, 'checked false→true', JSON.stringify(r.changed));
  r = await doAction(TAB, { action: 'click', selector: '#save', wait: 0, expectText: 'Saved' }, native);
  assert.deepStrictEqual([r.ok, r.expect.met, r.expect.matched, r.changed.appeared], [true, true, 'text "Saved"', ['status "Saved"']], JSON.stringify(r));
  // "Saved" comes 1s after the click: the expectation waited for it (the bound leaves 0.8s from the click to the wait's start)
  assert(r.expect.waited_ms >= 200, JSON.stringify(r.expect));
  // Not met: an error that says the click went through, with what changed (nothing) and what the last poll saw
  const tNo = Date.now();
  r = await doAction(TAB, { action: 'click', selector: '#noop', wait: 0, expectText: 'Never', timeoutMs: 1000 }, native);
  assert.strictEqual(r.error, 'click done, but expect_text "Never" did not appear within 1000ms. The click was sent; don\'t repeat it blindly.');
  assert.deepStrictEqual([r.changed, r.expect, r.title, r.url], [{ nothing: true }, { met: false, last: { text: false } }, 'UI', `${base}/ui`], JSON.stringify(r));
  // Its own 1s, not the 15s default timeout (the ceiling leaves a busy runner 7s)
  assert(Date.now() - tNo < 8000, `expect timeout took ${Date.now() - tNo}ms`);
  r = await doAction(TAB, { action: 'click', selector: '#noop', wait: 0, expectSelector: '[role=dialog]', expectGone: true, timeoutMs: 1000 }, native);
  assert.match(r.error, /^click done, but expect_selector "\[role=dialog\]" did not disappear within 1000ms/, JSON.stringify(r));
  // A DOM-fallback click (hidden tab) that changed nothing says so, instead of the synthetic-events warning
  globalThis.chrome.tabs.get = async id => ({ ...(await getTab(id)), active: false });
  try {
    r = await doAction(TAB, { action: 'click', selector: '#noop', wait: 0 }, native);
    assert.deepStrictEqual([r.ok, r.mode, r.changed], [true, 'dom-fallback (tab hidden)', { nothing: true }], JSON.stringify(r));
    assert.match(r.warning, /^no visible change detected: if the click should have changed the page, retry with real=true or action=visible first/);
  } finally {
    globalThis.chrome.tabs.get = getTab;
  }
  // alert(): the click returns as soon as the dialog opens (not after the 8s command timeout), reported as js_dialog
  const tAl = Date.now();
  r = await doAction(TAB, { action: 'click', selector: '#al', wait: 0 }, native);
  assert(Date.now() - tAl < 6000, `alert click took ${Date.now() - tAl}ms`);
  assert.deepStrictEqual([r.ok, r.changed.js_dialog], [true, { type: 'alert', message: 'Are you sure?' }], JSON.stringify(r));
  assert.match(r.warning, /opened a alert dialog \("Are you sure\?"\)/);
  // With an expectation: an error naming the dialog, at once
  r = await doAction(TAB, { action: 'dialog', accept: true }, native);
  assert(r.ok && r.accepted === true && r.dialog.type === 'alert', JSON.stringify(r));
  r = await doAction(TAB, { action: 'click', selector: '#al', wait: 0, expectText: 'Done' }, native);
  assert.match(r.error, /^click done, but it opened a alert dialog \("Are you sure\?"\) that blocks the page/, JSON.stringify(r));
  assert.deepStrictEqual(r.changed.js_dialog, { type: 'alert', message: 'Are you sure?' });
  assert((await doAction(TAB, { action: 'dialog', accept: true }, native)).ok);
  // wait_for on a hidden tab pumps a frame per poll; on the visible one it doesn't
  r = await waitFor(TAB, { text: 'Not there', timeoutMs: 500 });
  assert.deepStrictEqual([/timed out/.test(r.error), r.painted], [true, false], JSON.stringify(r));
  globalThis.chrome.tabs.get = async id => ({ ...(await getTab(id)), active: false });
  try {
    r = await waitFor(TAB, { text: 'Not there', timeoutMs: 500 });
    assert.deepStrictEqual([/timed out/.test(r.error), r.painted], [true, true], JSON.stringify(r));
    r = await waitFor(TAB, { text: 'Not there', timeoutMs: 500, paint: false });
    assert.strictEqual(r.painted, false);
  } finally {
    globalThis.chrome.tabs.get = getTab;
  }

  // upload: the same report and expect_*; the old keys stay
  const { uploadReported } = await import('./src/actions.js');
  r = await uploadReported(TAB, { selector: '#up', paths: [f1], expectText: 'Uploaded 1' });
  assert.deepStrictEqual([r.ok, r.uploaded, r.mode, r.expect.met, r.changed.appeared], [true, 1, 'debugger', true, ['status "Uploaded 1"']], JSON.stringify(r));
  assert.match(r.changed.target, /^value 0→\d+ chars$/);
  assert(!('action' in r) && !('tab_id' in r), JSON.stringify(r));

  // download: page mode carries the page's cookies; a selector or text finds the link; a cross-origin URL without CORS
  // falls back to the extension's own fetch; HTTP 403 is an error with the body's start; a blob: link works
  const { download } = await import('./src/download.js');
  r = await doAction(TAB, { action: 'navigate', url: `${base}/dl` }, native);
  assert.strictEqual(r.title, 'Downloads', JSON.stringify(r));
  const body = x => Buffer.from(x.b64, 'base64').toString();
  for (const p of [{ url: '/file' }, { selector: '#lnk' }, { text: 'statement pdf' }]) {
    r = await download(TAB, p);
    assert.deepStrictEqual([r.mode, r.status, r.mime, r.url, r.disposition, r.bytes, body(r)],
      ['page', 200, 'application/pdf', `${base}/file`, 'attachment; filename="stmt.pdf"', 12, 'secret-bytes'], JSON.stringify(p) + ' ' + JSON.stringify(r));
  }
  r = await download(TAB, { url: `${base2}/x` });
  assert.deepStrictEqual([r.mode, r.status, body(r)], ['extension', 200, 'cross-bytes'], JSON.stringify(r));
  r = await download(TAB, { url: '/forbidden' });
  assert.deepStrictEqual(r, { error: `GET ${base}/forbidden returned 403; nothing written`, status: 403, bodyStart: 'Forbidden: session expired' });
  r = await download(TAB, { selector: '#bl' });
  assert.deepStrictEqual([r.mode, r.mime, body(r), /^blob:/.test(r.url)], ['page', 'text/plain', 'blob-bytes', true], JSON.stringify(r));
  assert.match((await download(TAB, { selector: '#nolink' })).error, /^#nolink \(<button>\) has no URL to fetch .* browser_read_network request_id=/);
  assert.match((await download(TAB, { selector: '#gone' })).error, /^selector not found: #gone/);
  assert.match((await download(TAB, {})).error, /needs url, selector, ref or text/);
  assert.match((await download(TAB, { url: '/file', selector: '#lnk' })).error, /exactly one of url, selector, ref, text \(got url and selector\)/);

  console.log('page.test OK (read_page, find, page text scope/paging/fallback, pageState, ref actions incl. shadow DOM + fallback, click by text, upload x2, wait_for, visible mode, run_script timeout stop, dpr, navigation waits + report, action reports + expect + js dialog, wait_for paint, upload report, download page/extension/403/blob)');
} catch (e) {
  console.error(e);
  process.exitCode = 1;
} finally {
  cleanup();
}
process.exit(process.exitCode ?? 0);
