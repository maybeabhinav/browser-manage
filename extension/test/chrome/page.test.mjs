// Run: node extension/test/chrome/page.test.mjs   (headless Chrome at process.env.CHROME, else Google Chrome's path)
// Reading, acting on, uploading to and downloading from a real page through the worker's dispatch on the chrome bridge,
// one visible tab of a test page served from 127.0.0.1 (architecture.md §4.8: BASE page.test's assertions; the in-page functions
// pageState and domAction called as extension/src/gen/page.js writes them, platform/cdp.js's withDebugger and evalValue
// by their API). Checked: read_page (interactive, all, a ref's subtree, truncation, stable refs), find, page text (scope,
// paging RD2, the textContent fallback), pageState, actions by ref (shadow DOM included) and by text (PS1 which element,
// TG1 marks released, concurrent clicks, reads that stop early on a big page), the DOM fallback and a blocked debugger
// (AC2), upload on both paths, wait_for, visible mode (V2), run_script's timeout stop, screenshot dpr, navigation waits
// and their reports (NV1), action reports with expect_* (RP2) and a JS dialog (DG1), wait_for painting a hidden tab,
// upload's report, and download (page and extension mode, HTTP errors, blob: links DL2, its argument checks). Never the
// user's browser.
import assert from 'node:assert';
import { Buffer } from 'node:buffer';
import console from 'node:console';
import { writeFileSync } from 'node:fs';
import http from 'node:http';
import { join } from 'node:path';
import process from 'node:process';
import { setTimeout as sleep } from 'node:timers/promises';
import { performance } from 'node:perf_hooks';
import { URL } from 'node:url';
import { Cdp, bridgeChrome, launchChrome, openPage, requireChrome, tempDir } from './chrome-bridge.mjs';
import { FOREIGN_FRAME } from '../harness/fake-chrome.mjs';

const HTML = (title, body) => `<!doctype html><html><head><title>${title}</title></head><body>${body}</body></html>`;
const TEST_PAGE = `<!doctype html><html><head><title>BM Test</title></head><body>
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
</script></body></html>`;
// The test page (BASE's was a file: URL; page.html, so url checks still see that name), and local pages to navigate to
const ROUTES = { '/page.html': TEST_PAGE,
  '/a': HTML('Page A', '<h1>Alpha</h1><p>first page</p>'), '/b': HTML('Page B', '<h1>Beta</h1><h2>Second</h2><p>second page</p>'),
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

const failures = [];
async function check(title, fn) {
  try {
    await fn();
    console.log(`ok   ${title}`);
  } catch (e) {
    failures.push(title);
    console.log(`FAIL ${title}\n  ${String(e?.message || e).split('\n').join('\n  ')}`);
  }
}

requireChrome('page.test');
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
  res.writeHead(200, { 'content-type': 'text/html', 'cache-control': 'no-store' });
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

const TAB = 1;
const native = { source: 'native' };
const refFor = (tree, needle) => { const l = tree.split('\n').find(x => x.includes(needle)); assert(l, `no line with ${needle}:\n${tree}`); return l.match(/\[ref=(\d+)\]/)[1]; };

const dir = tempDir('bm-page-');
const chrome = await launchChrome({ dir });
let cdp;
try {
  cdp = await Cdp.connect(chrome.wsUrl);
  const page = await openPage(cdp, `${base}/page.html`, { background: false });
  const evaluate = expr => page.eval(expr);
  // The worker's fetch is node's: download's extension mode reaches the second local server
  const bridge = bridgeChrome(cdp, page, { active: true, realFetch: true });
  const { fake } = bridge;
  // Like Chrome dropping our attachment (e.g. another extension's frame appeared): the attachment ends, onDetach fires,
  // and every attach is refused as for a foreign frame until unblocked
  const { attach } = bridge.chrome.debugger;
  let blocked = false;
  bridge.chrome.debugger.attach = async (...args) => { if (blocked) throw new Error(FOREIGN_FRAME); return attach(...args); };
  const block = async on => {
    blocked = on;
    if (!on || !fake.state.attached.has(TAB)) return;
    await bridge.chrome.debugger.detach({ tabId: TAB });
    fake.events.debuggerDetach.fire({ tabId: TAB }, 'target_closed');
  };
  // The tab in the background for fn: hidden to the worker (not active), as BASE's tabs.get said active: false
  const hidden = async fn => {
    fake.state.tabs.get(TAB).active = false;
    try { return await fn(); } finally { fake.state.tabs.get(TAB).active = true; }
  };
  const { dispatch } = await import('../../src/worker.js');
  const { domAction, pageState } = await import('../../src/gen/page.js');
  const { evalValue, withDebugger } = await import('../../src/platform/cdp.js');
  const call = (action, p = {}) => dispatch(action, { tabId: TAB, ...p }, native);
  const doAction = p => call('action', p);
  const readPage = p => call('readPage', p);
  const getPageText = p => call('getPageText', p);
  const waitFor = p => call('waitFor', p);
  const uploadFiles = p => call('uploadFiles', p);
  const download = p => call('download', p);
  const runScript = (code, timeoutMs) => call('runScript', { code, timeoutMs });
  // A page handler can run a beat after the input command returns on a slow CI runner: poll for the count, up to 5s
  // (it returns as soon as the value is there)
  const settles = async (expr, want) => {
    const end = performance.now() + 5000;
    let v;
    while ((v = await evaluate(expr)) !== want && performance.now() < end) await sleep(50);
    return v;
  };

  let t = '', all = '', loginRef, formRef, shadowRef, pt;
  await check('read_page interactive: every control named with its state, hidden ones left out, links with href, refs stable across reads', async () => {
    const r = await readPage({});
    assert.ifError(r.error);
    t = r.tree;
    for (const want of ['link "Home"', 'link "Docs"', 'textbox "Email"', 'placeholder="you@example.com"', 'checkbox "Remember me"', 'checked',
      'combobox', 'value="Apps"', 'textbox "Notes"', 'button "Log in"', 'fileinput', 'button "Refresh dashboard"', 'clickable "Open panel"',
      'button "Shadow Save"', 'textbox [ref=', 'placeholder="Shadow input"']) assert(t.includes(want), `missing ${want}:\n${t}`);
    for (const no of ['Secret', 'Ghost', 'Invisible', 'Test Page']) assert(!t.includes(no), `should not list ${no}:\n${t}`);
    assert.match(t, /link "Docs" \[ref=\d+\] href="https:\/\/example.org\/docs"/);
    assert.strictEqual(r.title, 'BM Test');
    loginRef = refFor(t, 'button "Log in"');
    shadowRef = refFor(t, 'button "Shadow Save"');
    assert.strictEqual(refFor((await readPage({})).tree, 'button "Log in"'), loginRef, 'refs must be stable across reads');
  });
  await check('read_page filter=all: headings and text, no double-listed button text, hidden still excluded', async () => {
    all = (await readPage({ filter: 'all' })).tree;
    assert(all.includes('heading "Test Page" [ref=') && all.includes('level=1'), all);
    assert(all.includes('paragraph "This article explains'), all);
    assert.strictEqual(all.split('\n').filter(l => l.includes('Log in')).length, 1, 'button text must not repeat as text lines');
    assert(!all.includes('Secret'));
  });
  await check('read_page ref subtree and truncation; an unknown ref is an error', async () => {
    formRef = refFor(all, 'form');
    const sub = (await readPage({ ref: formRef })).tree;
    assert(sub.includes('textbox "Email"') && !sub.includes('link "Home"'), sub);
    const small = await readPage({ maxChars: 120 });
    assert(small.truncated && small.chars > 120 && small.tree.length <= 120, JSON.stringify(small).slice(0, 300));
    assert.match((await readPage({ ref: 99999 })).error, /ref 99999 not found/);
  });
  await check('find: the best match first (shadow DOM included), nothing for no match, text inside a named node found as its clickable ancestor', async () => {
    const top = async q => (await call('findInPage', { query: q })).lines[0];
    assert.match(await top('login button'), /^button "Log in"/);
    assert.match(await top('email'), /^textbox "Email"/);
    assert.match(await top('shadow save'), /^button "Shadow Save"/);
    assert.match(await top('refresh'), /Refresh dashboard/);
    assert.strictEqual((await call('findInPage', { query: 'zzzz nothing' })).lines.length, 0);
    // text inside a named node (aria-label wins the name): found through the text fallback, as its clickable ancestor
    assert.match(await top('download invoice'), /^button "Download Invoice" \[ref=\d+\]/);
  });
  await check('page text: the main content by default; a selector (open shadow roots too) or a ref scopes it; innerText empty falls back to textContent', async () => {
    pt = await getPageText({ maxChars: 50000 });
    assert.strictEqual(pt.source, '<article>');
    assert(pt.text.includes('stable refs and no focus changes') && !pt.text.includes('Log in'), pt.text);
    assert.deepStrictEqual([pt.offset, pt.returned, pt.more, pt.chars], [0, pt.chars, 0, pt.text.length]);
    const small100 = await getPageText({ maxChars: 40 }); // clamped up to 100
    assert.deepStrictEqual([small100.returned, small100.more, small100.truncated], [100, pt.chars - 100, true], JSON.stringify(small100));
    let r = await getPageText({ selector: 'nav' });
    assert.deepStrictEqual([r.source, r.text], ['<nav> (selector)', 'Home Docs'], JSON.stringify(r));
    r = await getPageText({ selector: '#s' });
    assert.deepStrictEqual([r.source, r.text], ['<button#s> (selector)', 'Shadow Save'], JSON.stringify(r));
    r = await getPageText({ ref: formRef });
    assert(r.source === `<form#login> (ref ${formRef})` && r.text.includes('Email') && !r.text.includes('Test Page'), JSON.stringify(r));
    // innerText empty (visibility:hidden here; a tab that never painted in real life), textContent not: read that
    r = await getPageText({ selector: 'div[style="visibility:hidden"]' });
    assert.deepStrictEqual([r.source, r.text], ['<div> (selector) (textContent)', 'Invisible'], JSON.stringify(r));
  });
  await check('[RD2] page text pages of 1000 chars from offset 0, 1000, ... put back together are the whole text; past the end is no error; the error texts', async () => {
    await evaluate("const lg = document.createElement('div'); lg.id = 'long'; lg.textContent = Array.from({ length: 600 }, (_, i) => 'word' + i).join(' '); document.body.append(lg), 1");
    const whole = await getPageText({ selector: '#long', maxChars: 100000 });
    assert(whole.chars > 4000 && whole.more === 0, JSON.stringify({ ...whole, text: undefined }));
    let joined = '', pages = 0;
    for (let off = 0; ; off += 1000, pages++) {
      const pg = await getPageText({ selector: '#long', maxChars: 1000, offset: off });
      assert.deepStrictEqual([pg.offset, pg.chars, pg.more], [off, whole.chars, Math.max(0, whole.chars - off - 1000)]);
      joined += pg.text;
      if (!pg.more) break;
    }
    assert.strictEqual(joined, whole.text);
    assert.strictEqual(pages, Math.ceil(whole.chars / 1000) - 1);
    const r = await getPageText({ selector: '#long', offset: whole.chars + 10 });
    assert.deepStrictEqual([r.returned, r.more, r.text, r.chars], [0, 0, '', whole.chars]);
    await evaluate("document.getElementById('long').remove(), 1");
    assert.match((await getPageText({ selector: '#nope' })).error, new RegExp(`^selector not found: #nope \\(the page has ${pt.chars} chars without a selector\\)$`));
    assert.match((await getPageText({ selector: 'div[' })).error, /^bad selector/);
    assert.match((await getPageText({ ref: 99999 })).error, /ref 99999 not found/);
  });

  // pageState, the change report's snapshot: title, dialogs, notices (alerts and invalid fields before headings),
  // the target's state, interactive elements, text length
  await check('pageState: title, dialogs, notices (alerts and invalid fields before headings), the target\'s state (in a shadow root too), elements, text', async () => {
    let st = await evaluate(`(${pageState})('#remember')`);
    assert.deepStrictEqual([st.title, st.target, st.dialogs.length, st.url.endsWith('page.html')], ['BM Test', { checked: true }, 1, true], JSON.stringify(st));
    assert(st.notes.includes('heading "Test Page"') && st.elements > 10 && st.text > 100, JSON.stringify(st));
    await evaluate(`document.body.insertAdjacentHTML('beforeend', '<div role="alert" id="al">Saved!</div><input id="bad" aria-invalid="true" aria-label="Amount" aria-describedby="bad-msg"><span id="bad-msg">Too big</span>'), 1`);
    st = await evaluate(`(${pageState})('#team')`);
    assert.deepStrictEqual(st.notes.slice(0, 2), ['alert "Saved!"', 'invalid "Amount: Too big"'], JSON.stringify(st.notes));
    assert.deepStrictEqual(st.target, { value_length: 4 });
    assert.strictEqual((await evaluate(`(${pageState})('#s')`)).target !== null, true, 'the target is found inside a shadow root');
    await evaluate("['al', 'bad', 'bad-msg'].forEach(id => document.getElementById(id).remove()), 1");
  });

  await check('actions by ref on the CDP path (visible tab), shadow DOM included; click reports `at`; an unknown ref is an error', async () => {
    let r = await doAction({ action: 'click', ref: `ref_${loginRef}`, wait: 0 });
    assert(r.ok && r.at && typeof r.at.x === 'number', JSON.stringify(r));
    assert.strictEqual(await settles('window.clicks', 1), 1);
    r = await doAction({ action: 'click', ref: Number(shadowRef), wait: 0 });
    assert(r.ok, JSON.stringify(r)); assert.strictEqual(await settles('window.shadowClicks', 1), 1);
    r = await doAction({ action: 'type', ref: refFor(t, 'textbox "Email"'), text: 'a@b.co', wait: 0 });
    assert(r.ok, JSON.stringify(r)); assert.strictEqual(await evaluate("document.getElementById('email').value"), 'a@b.co');
    assert.match((await doAction({ action: 'click', ref: 424242, wait: 0 })).error, /ref 424242 not found/);
  });
  // Each text click removes its own mark afterwards, inside shadow roots too: no mark is left on the page
  const MARKS = `[document, document.getElementById('card').shadowRoot].reduce((n, root) => n + [...root.querySelectorAll('*')].filter(e => e.getAttributeNames().some(a => a.startsWith('data-bm-text'))).length, 0)`;
  await check('[TG1] click by visible text: text split across nodes (handler two levels up), shadow DOM, no such text an error; no mark left on the page', async () => {
    let r = await doAction({ action: 'click', text: 'view statement', wait: 0 });
    assert(r.ok, JSON.stringify(r)); assert.strictEqual(await settles('window.stmtClicks', 1), 1);
    assert.match((await doAction({ action: 'click', text: 'no such words here', wait: 0 })).error, /no element with text/);
    r = await doAction({ action: 'click', text: 'Shadow Save', wait: 0 });
    assert(r.ok, JSON.stringify(r)); assert.strictEqual(await settles('window.shadowClicks', 2), 2);
    r = await doAction({ action: 'click', text: 'Log in', wait: 0 });
    assert(r.ok, JSON.stringify(r)); assert.strictEqual(await settles('window.clicks', 2), 2);
    assert.strictEqual(await settles(MARKS, 0), 0);
  });
  // A common first word on a big page: each hit's ancestors are read only until their text is too long (reading
  // the whole wrapper's text for every hit took over 1s here). Measured as the text the page's getters hand out during
  // the click, not in ms on a shared runner: about 1M chars when reads stop early, 3000 hits x the wrapper's 40k chars
  // (over 100M) when they don't
  await check('click by text on a big page: each hit\'s ancestors are read only until their text is too long', async () => {
    await evaluate(`const big = document.createElement('div'); big.id = 'big'; big.innerHTML = '<div>' + Array.from({ length: 3000 }, (_, i) => '<p>the item ' + i + '</p>').join('') + '</div><span style="cursor:pointer" onclick="window.needle = 1">the needle</span>'; document.body.append(big), 1`);
    await evaluate(`window.textRead = 0; window.textGetters = [[Node.prototype, 'textContent'], [Node.prototype, 'nodeValue'],
      [CharacterData.prototype, 'data'], [Text.prototype, 'wholeText'], [HTMLElement.prototype, 'innerText']].map(([o, k]) => {
      const d = Object.getOwnPropertyDescriptor(o, k);
      Object.defineProperty(o, k, { ...d, get() { const v = d.get.call(this); if (typeof v === 'string') window.textRead += v.length; return v; } });
      return [o, k, d];
    }), 1`);
    const r = await doAction({ action: 'click', text: 'the needle', wait: 0 });
    const textRead = await evaluate('window.textGetters.forEach(([o, k, d]) => Object.defineProperty(o, k, d)), window.textRead');
    assert(r.ok && textRead > 0 && textRead < 12e6, JSON.stringify({ ...r, textRead }));
    assert.strictEqual(await evaluate('window.needle'), 1);
    await evaluate("document.getElementById('big').remove(), 1");
  });
  // Which element a text click picks: the exact text over a longer one holding it ("Save" over "Save draft", which comes
  // first), and of two exact matches the visible one (a hidden "Save" comes first)
  await check('[PS1] click text= picks the exact text over a longer one holding it, the visible one of two exact matches; only a longer text holds it: that one', async () => {
    await evaluate(`document.body.insertAdjacentHTML('beforeend', '<div id="savebar"><button id="sd">Save draft</button><div style="display:none"><button id="sh">Save</button></div> <button id="sv">Save</button></div>');
      window.saveHits = []; for (const b of document.querySelectorAll('#savebar button')) b.addEventListener('click', () => window.saveHits.push(b.id)); 1`);
    let r = await doAction({ action: 'click', text: 'Save', wait: 0 });
    assert(r.ok, JSON.stringify(r));
    assert.strictEqual(await settles("window.saveHits.join(',')", 'sv'), 'sv');
    // Only a longer text holds it: that one
    r = await doAction({ action: 'click', text: 'save dra', wait: 0 });
    assert(r.ok, JSON.stringify(r));
    assert.strictEqual(await settles("window.saveHits.join(',')", 'sv,sd'), 'sv,sd');
    await evaluate("document.getElementById('savebar').remove(), 1");
  });
  await check('a click with no target at all, or one that resolves to <body>, is refused instead of an ok for nothing', async () => {
    assert.match((await doAction({ action: 'click', wait: 0 })).error, /click needs a target/);
    assert.match(await evaluate(`document.activeElement.blur(), (${domAction})(${JSON.stringify({ action: 'click', x: 1, y: 2000 })})`), /no element|nothing clickable/);
  });
  await check('[AC2] the DOM fallback resolves refs inside shadow roots too; a blocked debugger clicks through it and says so', async () => {
    assert.deepStrictEqual(await evaluate(`(${domAction})(${JSON.stringify({ action: 'click', selector: `[data-bm-ref="${shadowRef}"]` })})`), { ok: true, hit: 'button#s' });
    assert.strictEqual(await settles('window.shadowClicks', 3), 3);
    await block(true);
    let r;
    try { r = await doAction({ action: 'click', ref: loginRef, wait: 0 }); } finally { await block(false); }
    assert(r.ok && /debugger blocked/.test(r.mode), JSON.stringify(r)); assert.strictEqual(await settles('window.clicks', 3), 3);
  });
  // Concurrent text clicks on one tab each click their own element (one mark per call; a shared mark sent both
  // clicks to the element marked last). Hidden tab, so each click is one DOM step and the two can't interleave
  await check('[TG1] concurrent text clicks on one tab each click their own element, and leave no mark', async () => {
    const before = await evaluate('[window.stmtClicks, window.opened || 0, window.clicks]');
    await hidden(async () => {
      const both = await Promise.all(['view statement', 'Open panel', 'Log in', 'Log in'].map(text => doAction({ action: 'click', text, wait: 0 })));
      assert(both.every(x => x.ok), JSON.stringify(both));
    });
    assert.deepStrictEqual(await evaluate('[window.stmtClicks, window.opened || 0, window.clicks]'), [before[0] + 1, before[1] + 1, before[2] + 2]);
    assert.strictEqual(await settles(MARKS, 0), 0);
  });

  const f1 = join(dir, 'a.txt'), f2 = join(dir, 'b.csv');
  writeFileSync(f1, 'hello'); writeFileSync(f2, 'x,y\n1,2\n');
  await check('upload: the debugger path with real paths, then the in-page fallback with base64 when the debugger is blocked (too large for it: an error)', async () => {
    let r = await uploadFiles({ ref: refFor(t, 'fileinput'), paths: [f1, f2] });
    assert(r.ok && r.mode === 'debugger', JSON.stringify(r));
    assert.deepStrictEqual(await evaluate('window.files'), ['a.txt:5', 'b.csv:8']);
    assert.strictEqual(await evaluate('window.changes'), 1); assert(await evaluate('window.inputs') >= 1);
    await block(true);
    try {
      r = await uploadFiles({ selector: '#file', paths: [f1], files: [{ name: 'c.txt', type: 'text/plain', b64: Buffer.from('fallback!').toString('base64') }] });
      assert(r.ok && /in-page/.test(r.mode), JSON.stringify(r));
      assert.deepStrictEqual(await evaluate('window.files'), ['c.txt:9']); assert.strictEqual(await evaluate('window.changes'), 2);
      assert.match((await uploadFiles({ selector: '#file', paths: [f1] })).error, /too large for the in-page fallback/);
    } finally {
      await block(false);
    }
    assert.match((await uploadFiles({ selector: '#email', paths: [f1] })).error, /not a file input/);
  });
  await check('upload: of several matching file inputs the one in the open dialog gets the file, and the result names it; no match an error', async () => {
    const r = await uploadFiles({ selector: 'input[type=file]', paths: [f1] });
    assert.deepStrictEqual([r.ok, r.target, r.matches], [true, 'input[data-testid="dlgFile"] (in dialog)', 2], JSON.stringify(r));
    assert.strictEqual(await evaluate("document.getElementById('dfile').files.length"), 1);
    assert.match((await uploadFiles({ selector: '#nope', paths: [f1] })).error, /no element matches #nope/);
  });
  await check('upload: an invalid selector says so, on both paths (not CDP\'s "Object id doesn\'t reference a Node")', async () => {
    assert.match((await uploadFiles({ selector: '##f', paths: [f1] })).error, /^bad selector: .*'##f' is not a valid selector/);
    await block(true);
    let r;
    try {
      r = await uploadFiles({ selector: '##f', paths: [f1], files: [{ name: 'c.txt', type: 'text/plain', b64: 'eA==' }] });
    } finally {
      await block(false);
    }
    assert.match(r.error, /^bad selector: .*'##f' is not a valid selector/, JSON.stringify(r));
  });

  await check('wait_for: a selector that appears, one that goes, text with url_contains; its own timeout, not the 10s default; no condition an error', async () => {
    // From here the page adds #late at 0.3s and removes #spinner at 0.5s
    assert.deepStrictEqual(await evaluate("[!!document.getElementById('late'), !!document.getElementById('spinner')]"), [false, true]);
    await evaluate('window.startLate(), 1');
    let r = await waitFor({ selector: '#late', timeoutMs: 5000 }); assert(r.ok, JSON.stringify(r));
    r = await waitFor({ selector: '#spinner', gone: true, timeoutMs: 5000 }); assert(r.ok, JSON.stringify(r));
    r = await waitFor({ text: 'Loaded later', urlContains: 'page.html' }); assert(r.ok && r.matched.includes('url'), JSON.stringify(r));
    // Ends at its own 600ms, not the 10s default: the ceiling leaves a busy runner 5s
    const t0 = Date.now();
    r = await waitFor({ selector: '#never', timeoutMs: 600 });
    assert(/timed out after 600ms/.test(r.error) && Date.now() - t0 < 6000, JSON.stringify({ ...r, ms: Date.now() - t0 }));
    assert.match((await waitFor({})).error, /needs selector/);
  });

  await check('[V2] visible mode: the live page is told it is visible (spoof installed), a second call extends, ms=0 removes it', async () => {
    let r = await doAction({ action: 'visible', ms: 5000 });
    assert(r.ok && r.visible && r.page === 'on', JSON.stringify(r));
    assert.strictEqual(await evaluate("!!window.__bmVisible && document.visibilityState + '/' + document.hidden"), 'visible/false');
    assert((await doAction({ action: 'visible', ms: 5000 })).extended);
    r = await doAction({ action: 'visible', ms: 0 });
    assert(r.ok && r.visible === false && r.stopped, JSON.stringify(r));
    assert.strictEqual(await evaluate('typeof window.__bmVisible'), 'undefined');
    assert.match((await doAction({ action: 'visible', ms: 0 })).note, /was not on/);
  });

  // run_script timeout: a script still running is really stopped (Runtime.terminateExecution), so the page answers
  // again; one that only awaits is left alone
  await check('run_script timeout: a script still running is stopped and the page answers again; one that only awaits is left alone; bigint', async () => {
    let r = await runScript('while (true) {}', 1000);
    assert.match(r.error, /timed out after 1000ms; it was still running and has been stopped/, JSON.stringify(r));
    assert.strictEqual(await Promise.race([evaluate('1 + 1'), sleep(3000).then(() => 'page still hung')]), 2);
    r = await runScript('await new Promise(() => {})', 1000);
    assert.match(r.error, /timed out after 1000ms; it was waiting/, JSON.stringify(r));
    assert.deepStrictEqual(await runScript('6 * 7', 2000), { result: 42, type: 'number' });
    assert.deepStrictEqual(await runScript('1n + 2n', 2000), { result: '3n', type: 'bigint', unserializable: true });
  });

  await check('evalValue in a real page: a throwing expression rejects with the page\'s error; a value comes back', async () => {
    await assert.rejects(withDebugger(TAB, cmd => evalValue(cmd, 'null.x')), /^Error: page script failed: TypeError: Cannot read properties of null/);
    assert.strictEqual(await withDebugger(TAB, cmd => evalValue(cmd, '2 + 3')), 5);
  });

  await check('screenshots report dpr', async () => {
    const r = await call('screenshot', {});
    assert(r.data && typeof r.dpr === 'number', JSON.stringify({ ...r, data: r.data && r.data.length }));
  });

  // Navigation waits: navigate between two local pages waits for the load and the DOM to settle, says where the tab
  // ended up, and reports the url and title change and what the new page shows
  await check('[NV1] navigate waits for the load and the DOM to settle, says where the tab ended up, and reports the url, title and what appeared', async () => {
    let r = await doAction({ action: 'navigate', url: `${base}/a` });
    assert.deepStrictEqual([r.ok, r.action, r.tab_id, r.url, r.title, r.ready], [true, 'navigate', TAB, `${base}/a`, 'Page A', 'complete'], JSON.stringify(r));
    // At least the 500ms quiet period; the 2s cap is pinned on the virtual clock (services-paint.test), so here only a
    // ceiling a busy runner can't reach (the cap, plus a last 1.5s probe, plus 2.5s)
    assert(r.settled_ms >= 400 && r.settled_ms < 6000 && r.painted === false, JSON.stringify(r));
    assert.deepStrictEqual(r.changed.url, { from: `${base}/page.html`, to: `${base}/a` });
    assert.deepStrictEqual(r.changed.title, { from: 'BM Test', to: 'Page A' });
    assert.deepStrictEqual(r.changed.appeared, ['heading "Alpha"'], JSON.stringify(r.changed));
    r = await doAction({ action: 'navigate', url: `${base}/b` });
    assert.deepStrictEqual(r.changed, { url: { from: `${base}/a`, to: `${base}/b` }, title: { from: 'Page A', to: 'Page B' }, appeared: ['heading "Beta"', 'heading "Second"'] });
  });
  await check('back and forward go through the page\'s history when the browser refuses (history intervention); with nothing to go to the browser\'s error stands', async () => {
    let r = await doAction({ action: 'back' });
    assert.deepStrictEqual([r.ok, r.url, r.ready, r.changed.url], [true, `${base}/a`, 'complete', { from: `${base}/b`, to: `${base}/a` }], JSON.stringify(r));
    // forward takes the same way round; with really nothing to go to (no later entry; no earlier one once the history
    // is cleared) the browser's own error stands and the tab stays where it is
    r = await doAction({ action: 'forward' });
    assert.deepStrictEqual([r.ok, r.url, r.changed.url], [true, `${base}/b`, { from: `${base}/a`, to: `${base}/b` }], JSON.stringify(r));
    assert.deepStrictEqual(await doAction({ action: 'forward' }), { error: 'Cannot find a next page in history.' });
    await cdp.send('Page.resetNavigationHistory', {}, page.sessionId);
    assert.strictEqual(await evaluate('navigation.canGoBack'), false, 'the history was cleared');
    assert.deepStrictEqual(await doAction({ action: 'back' }), { error: 'Cannot find a next page in history.' });
    assert.strictEqual(await evaluate('location.href'), `${base}/b`);
  });
  await check('navigate report=false: no snapshots, no changed', async () => {
    const r = await doAction({ action: 'navigate', url: `${base}/b`, report: false });
    assert.deepStrictEqual([r.ok, r.title, 'changed' in r], [true, 'Page B', false], JSON.stringify(r));
  });
  await check('a hidden tab gets screencast frames while it settles; paint=false never attaches just to paint', async () => {
    await hidden(async () => {
      let r = await doAction({ action: 'navigate', url: `${base}/a` });
      assert.deepStrictEqual([r.ok, r.title, r.painted], [true, 'Page A', true], JSON.stringify(r));
      r = await doAction({ action: 'navigate', url: `${base}/b`, paint: false });
      assert.deepStrictEqual([r.ok, r.title, r.painted], [true, 'Page B', false], JSON.stringify(r));
    });
  });
  // Still loading when timeout_ms runs out: ready 'loading' and a warning, not an error. Back after its 1s, not the 20s
  // load or the 15s default timeout (the ceiling leaves a busy runner 7s)
  await check('[NV1] still loading when timeout_ms runs out: ready loading and a warning, not an error, after its own 1s', async () => {
    const tSlow = Date.now();
    let r = await doAction({ action: 'navigate', url: `${base}/slow`, timeoutMs: 1000 });
    assert.deepStrictEqual([r.ok, r.ready, r.loading, /still loading/.test(r.warning), r.changed.unknown], [true, 'loading', true, true, 'the page is still loading'], JSON.stringify(r));
    assert(Date.now() - tSlow < 8000, `slow navigate took ${Date.now() - tSlow}ms`);
    r = await doAction({ action: 'navigate', url: `${base}/a` });
    assert.strictEqual(r.title, 'Page A', JSON.stringify(r));
  });

  // Action reports: what a click changed, expect_*, a JS dialog ending the wait, the nothing-changed warning
  await check('action report: what a click changed (a dialog, its elements and text; focus on the clicked button is no news), a checkbox\'s state', async () => {
    let r = await doAction({ action: 'navigate', url: `${base}/ui` });
    assert.strictEqual(r.title, 'UI', JSON.stringify(r));
    r = await doAction({ action: 'click', selector: '#open', wait: 0 });
    assert.deepStrictEqual([r.ok, r.action, r.title, r.ready], [true, 'click', 'UI', 'complete'], JSON.stringify(r));
    // Focus on the clicked button itself is no news; the dialog's PDF button and its text are
    assert.deepStrictEqual([r.changed.dialog_opened, r.changed.elements, r.changed.focus, r.changed.text > 20], [['Download statement'], 1, undefined, true], JSON.stringify(r.changed));
    r = await doAction({ action: 'click', selector: '#cb', wait: 0 });
    assert.strictEqual(r.changed.target, 'checked false→true', JSON.stringify(r.changed));
  });
  await check('expect_text: the click waits for text that comes later (1s after the click)', async () => {
    const r = await doAction({ action: 'click', selector: '#save', wait: 0, expectText: 'Saved' });
    assert.deepStrictEqual([r.ok, r.expect.met, r.expect.matched, r.changed.appeared], [true, true, 'text "Saved"', ['status "Saved"']], JSON.stringify(r));
    // "Saved" comes 1s after the click: the expectation waited for it (the bound leaves 0.8s from the click to the wait's start)
    assert(r.expect.waited_ms >= 200, JSON.stringify(r.expect));
  });
  await check('[RP2] an expectation not met: an error that says the click went through, with what changed (nothing) and what the last poll saw, after its own 1s', async () => {
    const tNo = Date.now();
    let r = await doAction({ action: 'click', selector: '#noop', wait: 0, expectText: 'Never', timeoutMs: 1000 });
    assert.strictEqual(r.error, 'click done, but expect_text "Never" did not appear within 1000ms. The click was sent; don\'t repeat it blindly.');
    assert.deepStrictEqual([r.changed, r.expect, r.title, r.url], [{ nothing: true }, { met: false, last: { text: false } }, 'UI', `${base}/ui`], JSON.stringify(r));
    // Its own 1s, not the 15s default timeout (the ceiling leaves a busy runner 7s)
    assert(Date.now() - tNo < 8000, `expect timeout took ${Date.now() - tNo}ms`);
    r = await doAction({ action: 'click', selector: '#noop', wait: 0, expectSelector: '[role=dialog]', expectGone: true, timeoutMs: 1000 });
    assert.match(r.error, /^click done, but expect_selector "\[role=dialog\]" did not disappear within 1000ms/, JSON.stringify(r));
  });
  await check('a DOM-fallback click (hidden tab) that changed nothing says so, instead of the synthetic-events warning', async () => {
    await hidden(async () => {
      const r = await doAction({ action: 'click', selector: '#noop', wait: 0 });
      assert.deepStrictEqual([r.ok, r.mode, r.changed], [true, 'dom-fallback (tab hidden)', { nothing: true }], JSON.stringify(r));
      assert.match(r.warning, /^no visible change detected: if the click should have changed the page, retry with real=true or action=visible first/);
    });
  });
  await check('[DG1] alert(): the click returns as soon as the dialog opens (not after the 8s command timeout), reported as js_dialog; with an expectation, an error naming it', async () => {
    const tAl = Date.now();
    let r = await doAction({ action: 'click', selector: '#al', wait: 0 });
    assert(Date.now() - tAl < 6000, `alert click took ${Date.now() - tAl}ms`);
    assert.deepStrictEqual([r.ok, r.changed.js_dialog], [true, { type: 'alert', message: 'Are you sure?' }], JSON.stringify(r));
    assert.match(r.warning, /opened a alert dialog \("Are you sure\?"\)/);
    // With an expectation: an error naming the dialog, at once
    r = await doAction({ action: 'dialog', accept: true });
    assert(r.ok && r.accepted === true && r.dialog.type === 'alert', JSON.stringify(r));
    r = await doAction({ action: 'click', selector: '#al', wait: 0, expectText: 'Done' });
    assert.match(r.error, /^click done, but it opened a alert dialog \("Are you sure\?"\) that blocks the page/, JSON.stringify(r));
    assert.deepStrictEqual(r.changed.js_dialog, { type: 'alert', message: 'Are you sure?' });
    assert((await doAction({ action: 'dialog', accept: true })).ok);
  });
  await check('wait_for on a hidden tab pumps a frame per poll (paint=false: none); on the visible one it doesn\'t', async () => {
    let r = await waitFor({ text: 'Not there', timeoutMs: 500 });
    assert.deepStrictEqual([/timed out/.test(r.error), r.painted], [true, false], JSON.stringify(r));
    await hidden(async () => {
      r = await waitFor({ text: 'Not there', timeoutMs: 500 });
      assert.deepStrictEqual([/timed out/.test(r.error), r.painted], [true, true], JSON.stringify(r));
      r = await waitFor({ text: 'Not there', timeoutMs: 500, paint: false });
      assert.strictEqual(r.painted, false);
    });
  });

  await check('upload\'s report: the change report and expect_* as browser_action\'s; the old keys stay, no action or tab_id', async () => {
    const r = await uploadFiles({ selector: '#up', paths: [f1], expectText: 'Uploaded 1' });
    assert.deepStrictEqual([r.ok, r.uploaded, r.mode, r.expect.met, r.changed.appeared], [true, 1, 'debugger', true, ['status "Uploaded 1"']], JSON.stringify(r));
    assert.match(r.changed.target, /^value 0→\d+ chars$/);
    assert(!('action' in r) && !('tab_id' in r), JSON.stringify(r));
  });

  // download: page mode carries the page's cookies; a selector or text finds the link; a cross-origin URL without CORS
  // falls back to the extension's own fetch; HTTP 403 is an error with the body's start; a blob: link works
  const body = x => Buffer.from(x.b64, 'base64').toString();
  await check('download page mode carries the page\'s cookies (by url, selector or text); a cross-origin URL without CORS falls back to the extension\'s fetch; 403 an error with the body\'s start', async () => {
    let r = await doAction({ action: 'navigate', url: `${base}/dl` });
    assert.strictEqual(r.title, 'Downloads', JSON.stringify(r));
    for (const p of [{ url: '/file' }, { selector: '#lnk' }, { text: 'statement pdf' }]) {
      r = await download(p);
      assert.deepStrictEqual([r.mode, r.status, r.mime, r.url, r.disposition, r.bytes, body(r)],
        ['page', 200, 'application/pdf', `${base}/file`, 'attachment; filename="stmt.pdf"', 12, 'secret-bytes'], JSON.stringify(p) + ' ' + JSON.stringify(r));
    }
    r = await download({ url: `${base2}/x` });
    assert.deepStrictEqual([r.mode, r.status, body(r)], ['extension', 200, 'cross-bytes'], JSON.stringify(r));
    r = await download({ url: '/forbidden' });
    assert.deepStrictEqual(r, { error: `GET ${base}/forbidden returned 403; nothing written`, status: 403, bodyStart: 'Forbidden: session expired' });
  });
  await check('[DL2] download of a blob: link the page made works in page mode; a button with no URL, a missing selector and bad arguments are errors', async () => {
    const r = await download({ selector: '#bl' });
    assert.deepStrictEqual([r.mode, r.mime, body(r), /^blob:/.test(r.url)], ['page', 'text/plain', 'blob-bytes', true], JSON.stringify(r));
    assert.match((await download({ selector: '#nolink' })).error, /^#nolink \(<button>\) has no URL to fetch .* browser_read_network request_id=/);
    assert.match((await download({ selector: '#gone' })).error, /^selector not found: #gone/);
    assert.match((await download({})).error, /needs url, selector, ref or text/);
    assert.match((await download({ url: '/file', selector: '#lnk' })).error, /exactly one of url, selector, ref, text \(got url and selector\)/);
  });
} catch (e) {
  failures.push(`setup: ${e.message}`);
  console.log(`FAIL setup\n  ${e.stack}`);
} finally {
  cdp?.close();
  chrome.close();
}
if (failures.length) {
  console.log(`page.test: ${failures.length} check(s) failed`);
  process.exit(1);
}
console.log('page.test OK');
process.exit(0);
