// Run: node extension/test/chrome/page_fns.test.mjs   (headless Chrome at process.env.CHROME, else Google Chrome's path)
// The in-page functions as the generator writes them (extension/src/gen/page.js, and the server's sources in
// mcp-server/browser_manage/gen/page_fns.py), called by name in a real page served from 127.0.0.1 (architecture.md §2.1 page-src,
// §4.4's PS fixtures): PS1 which element click text= marks, PS2 DOM type with clear, PS3 pageEval running code once,
// W1 one matcher (lib/text.js): click text= and wait_for agree on lower-case needles and keep v3.5.0's case split on
// capitals, every server function parsing in a page and the five Sheets functions behaving as BASE's snippets (D7,
// called through page_fns.js_call), and PV3 (no page function writes to the page's console). Also: download's page
// fetch reads a body only up to its cap [R7-J-4], and a modified Enter never submits a form on the DOM path [R7-T-3].
// Never the user's browser: a throwaway headless Chrome.
import assert from 'node:assert';
import console from 'node:console';
import { spawnSync } from 'node:child_process';
import { Buffer } from 'node:buffer';
import { existsSync } from 'node:fs';
import http from 'node:http';
import { dirname, join, resolve } from 'node:path';
import process from 'node:process';
import { URL, fileURLToPath, pathToFileURL } from 'node:url';
import { Cdp, launchChrome, openPage, requireChrome, tempDir, until } from './chrome-bridge.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, '../../..');
// BM_PAGE_JS=/path: another generated page.js (e.g. a 3.5.0 checkout's extension/src/page.js, to compare)
const GEN_PAGE = process.env.BM_PAGE_JS || join(ROOT, 'extension/src/gen/page.js');
const PAGE_FNS = join(ROOT, 'mcp-server/browser_manage/gen/page_fns.py');
const PYTHON = process.env.PYTHON || 'python3';

const HTML = (title, body) => `<!doctype html><html><head><title>${title}</title></head><body>${body}
<script>window.__fixtureReady = true;</script></body></html>`;
const PAGES = {
  // PS1: "Save draft" comes first, then a hidden "Save", then the visible one; a hidden exact twin before a visible one
  '/': HTML('Page fns', `
<div id="bar"><button id="sd">Save draft</button> <span style="display:none"><button id="sh">Save</button></span> <button id="sv">Save</button></div>
<div id="bar2"><span style="display:none"><button id="hx">Export</button></span> <button id="vx">Export</button></div>
<div id="bar3"><span style="visibility:hidden"><button id="ha">Archive all</button></span> <button id="va">Archive all now</button></div>
<form id="f"><input id="in" value="old"> <textarea id="ta">old</textarea></form>
<div id="ce" contenteditable>old</div>
<div><button class="side" id="side-page">page</button></div>
<div role="dialog"><button class="side" id="side-dialog">dialog</button></div>
<script>window.sideClicks = []; document.querySelectorAll('.side').forEach(b => b.addEventListener('click', () => sideClicks.push(b.id)));</script>`),
  // W1: a page whose body each pair replaces
  '/w1': HTML('W1', '<p id="w1"></p>'),
  // C11: another extension's iframe in a closed shadow root past an SVG, this extension's own iframe, a page iframe;
  // chrome.dom stands in for the isolated world's, which throws for an element that can't host a shadow root
  '/frames': HTML('Frames', `<svg width="10" height="10"><circle r="4"/></svg> <div id="host"></div>
<iframe id="own" src="chrome-extension://ownextension/own.html"></iframe> <iframe id="plain" src="about:blank"></iframe>
<script>const roots = new WeakMap(); window.chrome = { dom: { openOrClosedShadowRoot: el => {
  if (!(el instanceof HTMLElement)) throw new TypeError('No matching signature'); return roots.get(el) ?? null; } } };
const host = document.getElementById('host'); const root = host.attachShadow({ mode: 'closed' }); roots.set(host, root);
const f = document.createElement('iframe'); f.id = 'foreign'; f.src = 'chrome-extension://otherextension/menu.html';
root.appendChild(f); window.foreignLeft = () => root.querySelectorAll('iframe').length;</script>`),
  // PS3: an HTML answer to code that expects JSON
  '/count': '<!doctype html><html><body><p>not json</p></body></html>',
  // D7's Sheets functions: Sheets' name box, filter toggle and cell editor, dialogs put in by __dialog(html); clicks on
  // dialog buttons and the text each paste carried are logged
  '/sheets': HTML('Sheets', `<input id="t-name-box" value="B7"> <div id="t-autofilter-toggle" aria-pressed="false">filter</div>
<div id="waffle-rich-text-editor" contenteditable>old</div> <div id="dialogs"></div>
<script>
  window.__clicks = []; window.__pastes = [];
  document.getElementById('waffle-rich-text-editor').addEventListener('paste', e => {
    e.preventDefault(); const t = e.clipboardData.getData('text/plain'); window.__pastes.push(t); document.execCommand('insertText', false, t);
  });
  window.__dialog = html => {
    window.__clicks = [];
    document.getElementById('dialogs').innerHTML = html;
    for (const b of document.querySelectorAll('#dialogs button, #dialogs .modal-dialog-title-close')) {
      for (const t of ['mousedown', 'mouseup', 'click']) b.addEventListener(t, () => window.__clicks.push((b.getAttribute('name') || 'close') + ':' + t));
    }
  };
</script>`),
};

// R7-J-4: bodies sent in chunks without a Content-Length, each STREAM_TOTAL bytes of 'x' ({ status, type } by path);
// streamed[path]: what the server sent of it before the page stopped reading (the socket closed) or it ended
const STREAM_TOTAL = 16 * 1024 * 1024;
const STREAM_CHUNK = 64 * 1024;
const STREAMS = { '/stream/big': [200, 'application/octet-stream'], '/stream/err': [404, 'text/plain'] };
const streamed = {}, streamDone = {};
function stream(res, path) {
  const [status, type] = STREAMS[path];
  res.writeHead(status, { 'content-type': type, 'cache-control': 'no-store' });
  const chunk = Buffer.alloc(STREAM_CHUNK, 'x');
  streamed[path] = 0;
  streamDone[path] = false;
  res.on('close', () => { streamDone[path] = true; });
  const pump = () => {
    while (!res.destroyed && streamed[path] < STREAM_TOTAL) {
      streamed[path] += STREAM_CHUNK;
      if (!res.write(chunk)) { res.once('drain', pump); return; }
    }
    res.end();
  };
  pump();
}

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

requireChrome('page_fns.test');
const hits = {}, gvizAsks = [];
const server = http.createServer((req, res) => {
  const path = new URL(req.url, 'http://x').pathname;
  hits[path] = (hits[path] || 0) + 1;
  // Sheets' gviz CSV endpoint: answers what it was asked, so the test sees the range and gid that reached it
  const gviz = path.match(/^\/spreadsheets\/d\/([\w-]+)\/gviz\/tq$/);
  if (gviz) {
    const q = new URL(req.url, 'http://x').searchParams;
    gvizAsks.push({ sheet: gviz[1], tqx: q.get('tqx'), headers: q.get('headers'), gid: q.get('gid'), range: q.get('range'), t: q.get('t') });
    res.writeHead(200, { 'content-type': 'text/csv' });
    res.end(`"csv:${q.get('range')}:${q.get('gid') ?? '-'}"`);
    return;
  }
  if (path in STREAMS) { stream(res, path); return; }
  if (!(path in PAGES)) { res.writeHead(404); res.end('not found'); return; }
  res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
  res.end(PAGES[path]);
});
await new Promise(r => server.listen(0, '127.0.0.1', r));
server.unref();
const base = `http://127.0.0.1:${server.address().port}`;

const dir = tempDir('bm-pagefns-');
const chrome = await launchChrome({ dir });
let cdp;
try {
  cdp = await Cdp.connect(chrome.wsUrl);
  const page = await openPage(cdp, `${base}/`, { background: false });
  // PV3: every console call any page function makes
  const consoleCalls = [];
  cdp.on((method, params, sessionId) => {
    if (sessionId === page.sessionId && method === 'Runtime.consoleAPICalled') consoleCalls.push(params.args?.map(a => a.value).join(' '));
  });
  await cdp.send('Runtime.enable', {}, page.sessionId);
  let fns = {};
  await check('extension/src/gen/page.js loads, every export a function named as exported', async () => {
    assert(existsSync(GEN_PAGE), 'no extension/src/gen/page.js: run node scripts/gen/page.mjs');
    fns = await import(pathToFileURL(GEN_PAGE).href);
    for (const [name, fn] of Object.entries(fns)) assert.strictEqual(fn?.name, name, `export ${name} is not a function named ${name}`);
  });
  const call = (name, ...args) => {
    assert.strictEqual(typeof fns[name], 'function', `extension/src/gen/page.js has no function ${name}`);
    return page.eval(`(${fns[name]})(...${JSON.stringify(args)})`);
  };
  const marked = mark => page.eval(`[...document.querySelectorAll('[${mark}]')].map(e => e.id)`);
  // markByText's mark: which elements carry it; then removed (unmarkText) so no case sees another's
  const markOf = async (text, mark) => {
    const r = await call('markByText', text, mark);
    assert(r && !r.error, `markByText(${JSON.stringify(text)}): ${JSON.stringify(r)}`);
    const ids = await marked(mark);
    await call('unmarkText', mark);
    assert.deepStrictEqual(await marked(mark), [], `unmarkText left ${mark} on the page`);
    return ids;
  };

  await check('[PS1] click text= marks the exact text over a longer one holding it ("Save" over "Save draft", which comes first)', async () => {
    assert.deepStrictEqual(await markOf('Save', 'data-ps1-a'), ['sv']);
  });
  await check('[PS1] of two exact matches, the visible one (a display:none "Save"/"Export" comes first)', async () => {
    assert.deepStrictEqual(await markOf('Export', 'data-ps1-b'), ['vx']);
  });
  await check('[PS1] of two partial matches, the visible one (the first is visibility:hidden)', async () => {
    assert.deepStrictEqual(await markOf('archive', 'data-ps1-c'), ['va']);
  });
  await check('[PS1] only a longer text holds it: that one; case and whitespace runs ignored', async () => {
    assert.deepStrictEqual(await markOf('save dra', 'data-ps1-d'), ['sd']);
    assert.deepStrictEqual(await markOf('  SAVE  ', 'data-ps1-e'), ['sv']);
  });
  await check('[PS1] no element with the text: an error, nothing marked', async () => {
    const r = await call('markByText', 'no such words here', 'data-ps1-f');
    assert(r?.error, JSON.stringify(r));
    assert.deepStrictEqual(await marked('data-ps1-f'), []);
  });
  await check('[PS1] two calls with their own marks never touch each other\'s', async () => {
    await call('markByText', 'Save', 'data-ps1-g');
    await call('markByText', 'Export', 'data-ps1-h');
    await call('unmarkText', 'data-ps1-g');
    assert.deepStrictEqual([await marked('data-ps1-g'), await marked('data-ps1-h')], [[], ['vx']]);
    await call('unmarkText', 'data-ps1-h');
  });

  const reset = () => page.eval(`document.getElementById('in').value = 'old'; document.getElementById('ta').value = 'old';
    document.getElementById('ce').textContent = 'old'; document.activeElement?.blur?.(); 1`);
  const okAnswer = r => r === 'ok' || r?.ok === true;
  for (const [what, sel, read] of [['an input', '#in', 'value'], ['a textarea', '#ta', 'value'], ['a contenteditable', '#ce', 'textContent']]) {
    await check(`[PS2] DOM type clear=true selects what ${what} holds first, so the text replaces it`, async () => {
      await reset();
      const r = await call('domAction', { action: 'type', selector: sel, text: 'new', clear: true });
      assert(okAnswer(r), JSON.stringify(r));
      assert.strictEqual(await page.eval(`document.querySelector('${sel}').${read}`), 'new');
    });
  }
  await check('[PS2] DOM type without clear keeps what the field held', async () => {
    await reset();
    assert(okAnswer(await call('domAction', { action: 'type', selector: '#in', text: 'new' })));
    const v = await page.eval("document.getElementById('in').value");
    assert(v.includes('old') && v.includes('new'), v);
  });

  const pageEval = code => call('pageEval', code);
  const value = r => { assert(r?.ok === true, JSON.stringify(r)); return JSON.parse(r.s); };
  await check('[PS3] pageEval: an expression, top-level await and top-level return each give their value', async () => {
    assert.strictEqual(value(await pageEval('6 * 7')), 42);
    assert.strictEqual(value(await pageEval('await Promise.resolve(5)')), 5);
    assert.strictEqual(value(await pageEval('const a = 2;\nreturn a * 3')), 6);
  });
  await check('[PS3] fetch().json() on an HTML page fails once: the code ran once and fetched once', async () => {
    const before = hits['/count'] || 0;
    const r = await pageEval("window.__ps3a = (window.__ps3a || 0) + 1; await fetch('/count').then(r => r.json())");
    assert(r?.ok === false && /SyntaxError|JSON/.test(r.err), JSON.stringify(r));
    assert.deepStrictEqual([await page.eval('window.__ps3a'), (hits['/count'] || 0) - before], [1, 1]);
  });
  await check('[PS3] a SyntaxError the code throws while running (JSON.parse) is not a parse error: it runs once', async () => {
    const r = await pageEval("window.__ps3b = (window.__ps3b || 0) + 1; JSON.parse('<html>')");
    assert(r?.ok === false, JSON.stringify(r));
    assert.strictEqual(await page.eval('window.__ps3b'), 1);
  });
  await check('[PS3] a rejected await is never retried as another form, whatever its message', async () => {
    const r = await pageEval("window.__ps3c = (window.__ps3c || 0) + 1; await Promise.reject(new SyntaxError('await is only valid in async functions'))");
    assert(r?.ok === false, JSON.stringify(r));
    assert.strictEqual(await page.eval('window.__ps3c'), 1);
  });
  await check('[PS3] code that doesn\'t parse is an error and runs nothing', async () => {
    const r = await pageEval('window.__ps3d = 1; }{');
    assert(r?.ok === false && /SyntaxError/.test(r.err), JSON.stringify(r));
    assert.strictEqual(await page.eval('typeof window.__ps3d'), 'undefined');
  });

  await check('[C11] countForeignFrames / dropForeignFrames: another extension\'s iframe in a closed shadow root, past an SVG; '
    + 'own and page iframes stay', async () => {
    await page.goto(`${base}/frames`);
    const own = 'chrome-extension://ownextension/';
    assert.strictEqual(await call('countForeignFrames', own), 1);
    assert.deepStrictEqual(await call('dropForeignFrames', own), ['otherextension']);
    assert.strictEqual(await call('countForeignFrames', own), 0);
    assert.deepStrictEqual(await page.eval('[...document.querySelectorAll("iframe")].map(f => f.id)'), ['own', 'plain']);
    assert.strictEqual(await page.eval('foreignLeft()'), 0);
  });

  // What wait_for's probe and click text= each say for every [page text, needle] pair: 'needle on text: wait_for W,
  // click text= C' lines
  const outcomes = async pairs => {
    await page.goto(`${base}/w1`);
    const out = [];
    for (const [text, needle] of pairs) {
      await page.eval(`document.getElementById('w1').textContent = ${JSON.stringify(text)}, 1`);
      const probe = await call('waitProbe', { text: needle });
      const mark = await call('markByText', needle, 'data-w1');
      await call('unmarkText', 'data-w1');
      out.push({ text, needle, waits: !!probe?.text, clicks: !!mark && !mark.error });
    }
    return out;
  };
  const line = o => `${JSON.stringify(o.needle)} on ${JSON.stringify(o.text)}: wait_for ${o.waits}, click text= ${o.clicks}`;
  const disagreements = async pairs => (await outcomes(pairs)).filter(o => o.waits !== o.clicks).map(line);
  await check('[W1] wait_for text and click text= match the same way (one matcher): lower-case needles, whitespace, accents', async () => {
    assert.deepStrictEqual(await disagreements([['Unsaved changes', 'saved'], ['Save   draft', 'save draft'], ['SAVE', 'save'],
      ['Résumé ready', 'résumé'], ['line one\n  line two', 'one line'], ['Open', 'opened'], ['Download Invoice', 'invoice']]), []);
  });
  // The one matcher keeps v3.5.0's deliberate case rule (a 3.5.0 cross-review fix, kept by the owner's decision):
  // wait_for / expect_text use smart case (a capital in the needle makes case count, so "Saved" is not met by
  // "Unsaved changes" and "Error" is gone from "0 errors found"); click text= (and find) always ignore case
  await check('[W1] needles with capitals: wait_for is case-sensitive (smart case), click text= ignores case', async () => {
    const want = [
      ['Unsaved changes', 'Saved', false, true], ['save', 'SAVE', false, true], ['0 errors found', 'Error', false, true],
      ['Save draft', 'Save Draft', false, true], ['Save Draft', 'Save Draft', true, true], ['Error: disk full', 'Error', true, true],
    ];
    const got = await outcomes(want.map(([text, needle]) => [text, needle]));
    assert.deepStrictEqual(got.map(line), want.map(([text, needle, waits, clicks]) => line({ text, needle, waits, clicks })));
  });

  await check('page_fns.py: every server/ function source parses in a real page as a function of its own name', async () => {
    assert(existsSync(PAGE_FNS), 'no mcp-server/browser_manage/gen/page_fns.py: run node scripts/gen/page.mjs');
    // Its str constants and the str values of its dicts and lists (SOURCES), as Python reads them
    const py = 'import json, runpy, sys\ng = runpy.run_path(sys.argv[1])\nout = []\n'
      + 'for k, v in g.items():\n'
      + '    if k.startswith("__"): continue\n'
      + '    if isinstance(v, str): out.append(v)\n'
      + '    elif isinstance(v, dict): out.extend(b for b in v.values() if isinstance(b, str))\n'
      + '    elif isinstance(v, (list, tuple)): out.extend(b for b in v if isinstance(b, str))\n'
      + 'print(json.dumps(out))';
    const r = spawnSync(PYTHON, ['-I', '-c', py, PAGE_FNS], { encoding: 'utf8' });
    assert.strictEqual(r.status, 0, r.stderr);
    const sources = Object.values(JSON.parse(r.stdout)).filter(v => /^(async\s+)?function\s*[\w$]+\s*\(/.test(v));
    assert(sources.length > 0, 'page_fns.py holds no function source');
    for (const src of sources) {
      const name = src.match(/function\s*([\w$]+)/)[1];
      assert.strictEqual(await page.eval(`(${src}).name`), name, `${name} doesn't parse as a function in the page`);
    }
  });

  // D7: the five Sheets functions, called as the server calls them (page_fns.js_call's code, evaluated in the page as
  // runScript evaluates it), against BASE's snippets' behaviour (tools/sheets.py at 3.5.0)
  const jsCalls = calls => {
    const py = 'import json, runpy, sys\ng = runpy.run_path(sys.argv[1])\n'
      + 'print(json.dumps([g["js_call"](n, *a) for n, a in json.loads(sys.argv[2])]))';
    const r = spawnSync(PYTHON, ['-I', '-c', py, PAGE_FNS, JSON.stringify(calls)], { encoding: 'utf8' });
    assert.strictEqual(r.status, 0, `js_call failed: ${r.stderr}`);
    return JSON.parse(r.stdout);
  };
  const sheets = async (name, ...args) => page.eval(jsCalls([[name, args]])[0]);
  const dialog = async (html, accept) => {
    await page.eval(`window.__dialog(${JSON.stringify(html)}), 1`);
    return { result: await sheets('sheetsDialog', accept), clicks: await page.eval('window.__clicks') };
  };
  const WARN = "This range shouldn't be changed accidentally. Edit anyway?";
  const box = (text, buttons) => `<div class="modal-dialog"><p>${text}</p>${buttons}</div>`;
  const OK = '<button name="ok">OK</button>', CANCEL = '<button name="cancel">Cancel</button>';
  const CLOSE = '<span class="modal-dialog-title-close">x</span>';
  const pressed = who => ['mousedown', 'mouseup', 'click'].map(t => `${who}:${t}`);

  await check('[D7] sheetsFilterOn: true only while the filter toggle is pressed', async () => {
    await page.goto(`${base}/sheets`);
    assert.strictEqual(await sheets('sheetsFilterOn'), false);
    await page.eval(`document.getElementById('t-autofilter-toggle').setAttribute('aria-pressed', 'true'), 1`);
    assert.strictEqual(await sheets('sheetsFilterOn'), true);
    await page.eval(`document.getElementById('t-autofilter-toggle').remove(), 1`);
    assert.strictEqual(await sheets('sheetsFilterOn'), false);
  });
  await check('[D7] sheetsNameBox: the name box\'s value as it stands', async () => {
    await page.goto(`${base}/sheets`);
    assert.strictEqual(await sheets('sheetsNameBox'), 'B7');
    await page.eval(`document.getElementById('t-name-box').value = '$c$3', 1`);
    assert.strictEqual(await sheets('sheetsNameBox'), '$c$3');
  });
  await check('[D7] sheetsDialog: no shown dialog → null; a warning is accepted (OK pressed) only when the caller allows it', async () => {
    await page.goto(`${base}/sheets`);
    assert.deepStrictEqual(await dialog(`<div class="modal-dialog" style="display:none">hidden ${OK}</div>`, true), { result: null, clicks: [] });
    let d = await dialog(`<div class="modal-dialog" style="display:none">hidden ${OK}</div>${box(WARN, OK + CANCEL)}`, true);
    assert.deepStrictEqual([d.result.warning, d.result.accepted, d.clicks], [true, true, pressed('ok')], JSON.stringify(d));
    assert(d.result.text.startsWith(WARN) && !/\s{2}|^\s|\s$/.test(d.result.text), JSON.stringify(d.result.text));
    d = await dialog(box(WARN, OK + CANCEL), false);
    assert.deepStrictEqual([d.result.warning, d.result.accepted, d.clicks], [true, false, pressed('cancel')], JSON.stringify(d));
    d = await dialog(box('THIS CELL IS PROTECTED. EDIT ANYWAY?', OK + CANCEL), true);
    assert.deepStrictEqual([d.result.warning, d.result.accepted, d.clicks], [true, true, pressed('ok')], JSON.stringify(d));
  });
  await check('[D7] sheetsDialog: any other dialog is never accepted, even when the caller allows warnings: Cancel, else OK, else close', async () => {
    await page.goto(`${base}/sheets`);
    let d = await dialog(box('There was a problem: invalid input', OK + CANCEL), true);
    assert.deepStrictEqual([d.result.warning, d.result.accepted, d.clicks], [false, false, pressed('cancel')], JSON.stringify(d));
    d = await dialog(box('There was a problem', OK), false);
    assert.deepStrictEqual([d.result.accepted, d.clicks], [false, pressed('ok')], JSON.stringify(d));
    d = await dialog(box('There was a problem', CLOSE), true);
    assert.deepStrictEqual([d.result.accepted, d.clicks], [false, pressed('close')], JSON.stringify(d));
    d = await dialog(box(`${'word '.repeat(100)}end`, CANCEL), false);
    assert.strictEqual(d.result.text.length, 300, JSON.stringify(d.result.text));
  });
  await check('[D7] sheetsPaste: the value goes into the cell editor as one paste (replacing what it held) and comes back as the editor holds it', async () => {
    await page.goto(`${base}/sheets`);
    const value = 'héllo — "x" </b> \\ ${y}';
    assert.strictEqual(await sheets('sheetsPaste', value), value);
    assert.deepStrictEqual(await page.eval('window.__pastes'), [value]);
    await sheets('sheetsPaste', 'line one\nline two');
    assert.deepStrictEqual((await page.eval('window.__pastes'))[1], 'line one\nline two');
  });
  await check('[D7] sheetsReadCells: each ref read from the gviz CSV endpoint (range, gid, a cache-busting t), as BASE\'s read-back', async () => {
    await page.goto(`${base}/sheets`);
    gvizAsks.length = 0;
    assert.deepStrictEqual(await sheets('sheetsReadCells', 'Sheet_id-1', '7', ['A1', 'B$2']), { A1: '"csv:A1:7"', 'B$2': '"csv:B$2:7"' });
    assert.deepStrictEqual(gvizAsks.map(({ t, ...a }) => (assert(/^\d+$/.test(t), `t=${t}`), a)), [
      { sheet: 'Sheet_id-1', tqx: 'out:csv', headers: '0', gid: '7', range: 'A1' },
      { sheet: 'Sheet_id-1', tqx: 'out:csv', headers: '0', gid: '7', range: 'B$2' }]);
    assert.deepStrictEqual(await sheets('sheetsReadCells', 'Sheet_id-1', null, ['C3']), { C3: '"csv:C3:-"' });
    assert.strictEqual(gvizAsks.at(-1).gid, null, 'no gid parameter without a gid');
  });

  await check('[R6-C1] of two visible copies side by side, each on top where it is, the DOM click takes the one in the open '
    + 'dialog (the page\'s copy comes first)', async () => {
    await page.goto(`${base}/`);
    const r = await call('domAction', { action: 'click', selector: '.side' });
    assert.ok(r?.ok, JSON.stringify(r));
    assert.deepStrictEqual(await page.eval('window.sideClicks'), ['side-dialog']);
  });
  await check('[R6-C2] activeEditable: a focused read-only or disabled field takes no text (type then refuses), a '
    + 'writable one does', async () => {
    const focused = async attrs => {
      await page.eval(`(() => { document.getElementById("c2")?.remove(); const f = document.createElement("input"); `
        + `f.id = "c2"; ${attrs} document.body.append(f); f.focus(); return 1; })()`);
      return call('activeEditable');
    };
    assert.deepStrictEqual([await focused('f.readOnly = true;'), await focused('f.disabled = true;'), await focused('')],
      [false, false, true]);
  });
  await check('[R6-JS-15] spoof says visible and swallows the page\'s visibilitychange until unspoof deletes it all', async () => {
    await page.eval('window.__heard = 0; document.addEventListener("visibilitychange", () => window.__heard++)');
    assert.strictEqual(await call('spoof'), 'on');
    assert.strictEqual(await call('spoof'), 'already');
    const own = 'Object.getOwnPropertyDescriptor(document, "hidden") !== undefined';
    assert.deepStrictEqual(await page.eval(`[document.visibilityState, document.hidden, ${own}]`), ['visible', false, true]);
    // The wake on spoof is the one event let through; one the browser would send later is swallowed
    const heard = await page.eval('window.__heard');
    await page.eval('document.dispatchEvent(new Event("visibilitychange"))');
    assert.strictEqual(await page.eval('window.__heard'), heard, 'a visibilitychange reached the page');
    assert.strictEqual(await call('unspoof'), 'off');
    assert.deepStrictEqual(await page.eval(`[${own}, !!window.__bmVisible]`), [false, false]);
    assert.strictEqual(await call('unspoof'), 'none');
  });
  await check('[R7-J-4] [DL2] download\'s page fetch reads a body without Content-Length only up to the cap, and an HTTP '
    + 'error\'s text only as far as the start it quotes', async () => {
    await page.goto(`${base}/`);
    const big = await call('pageDownload', `${base}/stream/big`, 1000);
    assert.deepStrictEqual([big?.status, big?.stopped, big?.tooBig > 1000 && big?.tooBig < STREAM_TOTAL], [200, true, true],
      JSON.stringify(big)?.slice(0, 300));
    const err = await call('pageDownload', `${base}/stream/err`, 1000);
    assert.deepStrictEqual([err?.status, err?.bodyStart], [404, 'x'.repeat(300)], JSON.stringify(err)?.slice(0, 300));
    await until(() => streamDone['/stream/big'] && streamDone['/stream/err'], 10_000, 'both streams closed');
    for (const path of Object.keys(STREAMS)) {
      assert.ok(streamed[path] < STREAM_TOTAL / 2, `${path}: the page read ${streamed[path]} of ${STREAM_TOTAL} bytes`);
    }
  });
  await check('[R7-T-3] DOM key: a modified Enter (Shift+Enter, Control+Enter) never submits the form; a plain one does',
    async () => {
    await page.goto(`${base}/`);
    await page.eval(`(() => { window.__t3 = { submits: 0, keys: [] }; const f = document.getElementById("f"); `
      + `f.addEventListener("submit", e => { e.preventDefault(); __t3.submits++; }); `
      + `document.getElementById("in").addEventListener("keydown", e => __t3.keys.push([e.key, e.shiftKey, e.ctrlKey])); `
      + 'return 1; })()');
    for (const key of ['Shift+Enter', 'Control+Enter']) {
      assert.strictEqual(await call('domAction', { action: 'key', selector: '#in', key }), 'ok', key);
    }
    assert.deepStrictEqual(await page.eval('window.__t3'), { submits: 0,
      keys: [['Enter', true, false], ['Enter', false, true]] }, 'a modified Enter submitted the form');
    assert.strictEqual(await call('domAction', { action: 'key', selector: '#in', key: 'Enter' }), 'ok');
    assert.strictEqual(await page.eval('window.__t3.submits'), 1, 'a plain Enter did not submit the form');
  });
  await check('[R8-F3] a web component whose own shadow content is under its centre is on top there; one under an overlay, '
    + 'or a neighbour, is not', async () => {
    await page.eval(`document.body.insertAdjacentHTML('beforeend', '<div id="wc" style="position:fixed;top:0;left:0;z-index:9;background:#fff">'
        + '<x-btn id="wc1"></x-btn> <x-btn id="wc2"></x-btn></div>');
      for (const e of document.querySelectorAll('x-btn')) {
        e.style.display = 'inline-block';
        // Two roots deep: the icon under the point is in an element of the button's own shadow root
        const inner = document.createElement('span');
        e.attachShadow({ mode: 'open' }).append(inner);
        inner.style.display = 'inline-block';
        inner.attachShadow({ mode: 'open' }).innerHTML = '<b style="display:block;width:40px;height:40px">*</b>';
      }
      const b = document.getElementById('wc2').getBoundingClientRect();
      document.getElementById('wc').insertAdjacentHTML('beforeend', '<div id="wccover" style="position:fixed;top:' + b.top + 'px;left:' + b.left
        + 'px;width:40px;height:40px"></div>'); 1`);
    try {
      const [own, covered] = [await call('selectorCenter', '#wc1'), await call('selectorCenter', '#wc2')];
      assert.deepStrictEqual([own.onTop, own.top], [true, 'b "*"'], JSON.stringify(own));
      assert.deepStrictEqual([covered.onTop, covered.top], [false, 'div'], JSON.stringify(covered));
    } finally {
      await page.eval('document.getElementById("wc").remove(); 1');
    }
  });
  await check('[R8-R2] a button inside a web component is on top when the child slotted into it is; a slot elsewhere is not', async () => {
    await page.eval(`document.body.insertAdjacentHTML('beforeend', '<x-slot id="sl" style="position:fixed;top:0;left:0;z-index:9">'
        + '<span style="display:block;width:80px;height:40px"><b style="display:block;width:80px;height:40px">Save</b></span></x-slot>');
      document.getElementById('sl').attachShadow({ mode: 'open' }).innerHTML = '<button id="slin"><slot></slot></button>'
        + '<i id="slout" style="position:fixed;top:0;left:0;width:80px;height:40px;z-index:-1"></i>'; 1`);
    try {
      assert.strictEqual((await call('selectorCenter', '#slin')).onTop, true);
      assert.strictEqual((await call('selectorCenter', '#slout')).onTop, false);
    } finally {
      await page.eval('document.getElementById("sl").remove(); 1');
    }
  });
  await check('[R8-B1] a form whose field is named parentElement never traps a climb: hit test, crop box, typing mark; nor '
    + 'does a page that replaced the getter', async () => {
    await page.eval(`document.body.insertAdjacentHTML('beforeend', '<div id="clob" style="position:fixed;top:0;left:0;z-index:9;width:200px">'
      + '<form style="height:60px;background:#eee"><input name="parentElement" id="cf" style="width:20px"></form></div>'
      + '<div id="under" style="position:fixed;top:0;left:0;width:200px;height:60px">under</div>'); 1`);
    try {
      assert.strictEqual((await call('selectorCenter', '#clob')).onTop, true, 'the form is the target\'s own content');
      assert.strictEqual((await call('selectorCenter', '#under')).onTop, false, 'the form covers it');
      assert.strictEqual((await call('cropBox', '#cf', null, true)).width > 0, true);
      await page.eval('document.getElementById("cf").focus(); 1');
      assert.strictEqual(await call('markEditor'), true);
      await call('clearEditorMark');
      await page.eval(`window.realParent = Object.getOwnPropertyDescriptor(Node.prototype, 'parentElement');
        Object.defineProperty(Node.prototype, 'parentElement', { configurable: true, get() { return this; } }); 1`);
      assert.strictEqual((await call('selectorCenter', '#under')).onTop, false);
    } finally {
      await page.eval(`if (window.realParent) Object.defineProperty(Node.prototype, 'parentElement', window.realParent);
        document.getElementById('clob').remove(); document.getElementById('under').remove(); 1`);
    }
  });
  await check('[R9-S-1] [PS1] text in a form whose field is named parentElement: markByText (click text=, download text=) marks '
    + 'the text, or its pointer-cursor box, and ends', async () => {
    await page.eval(`document.body.insertAdjacentHTML('beforeend', '<div id="tf"><form><input name="parentElement"><p id="tp">Plain clobber</p>'
      + '<p id="tq">Pointer clobber</p></form></div>'); 1`);
    try {
      assert.deepStrictEqual(await markOf('plain clobber', 'data-r9-a'), ['tp']);
      // The box is above the form, so the climb has to get past it
      await page.eval('document.getElementById("tf").style.cursor = "pointer"; 1');
      assert.deepStrictEqual(await markOf('pointer clobber', 'data-r9-b'), ['tf']);
    } finally {
      await page.eval('document.getElementById("tf").remove(); 1');
    }
  });
  await check('[R9-J1] on a page with scroll-behavior: smooth the DOM click fires at the element, scrolled into view, and the DOM '
    + 'scroll moves the window at once (and only it)', async () => {
    await page.eval(`document.documentElement.style.scrollBehavior = 'smooth'; document.body.insertAdjacentHTML('beforeend',
        '<div id="sm"><div id="smbox" style="height:300px;width:300px;overflow:auto;scroll-behavior:smooth"><div style="height:3000px"></div></div>'
        + '<div style="height:6000px"></div><button id="smb">Far</button></div>');
      document.getElementById('smb').onclick = null;
      document.getElementById('smb').addEventListener('mousedown', e => { window.smY = e.clientY; }); 1`);
    try {
      assert.strictEqual(await call('domAction', { action: 'scroll', deltaY: 120 }), 'ok');
      assert.deepStrictEqual(await page.eval('[scrollY, document.getElementById("smbox").scrollTop]'), [120, 0]);
      assert.strictEqual((await call('domAction', { action: 'click', selector: '#smb' })).ok, true);
      assert.strictEqual(await page.eval('smY > 0 && smY < innerHeight'), true, 'the click was sent where the button had been');
    } finally {
      await page.eval('document.documentElement.style.scrollBehavior = ""; document.getElementById("sm").remove(); scrollTo(0, 0); 1');
    }
  });
  // The page functions behind capture.test's [R9-J1] and [R9-J2] checks, called directly: capture.test can't run on Linux
  await check('[R9-J1] [R9-J2] [CP2] on a smooth page the hit point and a crop box in a smooth pane (one in an open shadow root '
    + 'too) are in view at once, and every scroll is put back at once', async () => {
    await page.eval(`document.documentElement.style.scrollBehavior = 'smooth';
      const pane = (id, item) => '<div id="' + id + '" style="height:200px;width:200px;overflow:auto;scroll-behavior:smooth">'
        + '<div style="height:3000px"></div><div id="' + item + '" style="height:40px">x</div><div style="height:900px"></div></div>';
      document.body.insertAdjacentHTML('afterbegin', '<div id="r9">' + pane('r9pane', 'r9item') + '<div id="r9host"></div>'
        + '<div style="height:6000px"></div><button id="r9far">Far</button></div>');
      document.getElementById('r9host').attachShadow({ mode: 'open' }).innerHTML = pane('r9deep', 'r9deepitem');
      scrollTo({ top: 0, behavior: 'instant' }); 1`);
    const tops = () => page.eval(`[scrollY, document.getElementById('r9pane').scrollTop,
      document.getElementById('r9host').shadowRoot.getElementById('r9deep').scrollTop]`);
    try {
      await call('saveScroll');
      for (const item of ['#r9item', '#r9deepitem']) {
        const b = await call('cropBox', item, null, true);
        assert.strictEqual(b.inView, true, `${item}: ${JSON.stringify(b)}`);
      }
      const c = await call('selectorCenter', '#r9far');
      assert.strictEqual(c.onTop, true, JSON.stringify(c));
      const moved = await tops();
      assert.ok(moved.every(t => t > 0), `the setup should have scrolled all three: ${moved}`);
      await call('restoreScroll');
      assert.deepStrictEqual(await tops(), [0, 0, 0]);
    } finally {
      await page.eval('document.documentElement.style.scrollBehavior = ""; document.getElementById("r9").remove(); scrollTo(0, 0); 1');
    }
  });
  await check('[PV3] no page function wrote to the page\'s console', () => {
    assert.deepStrictEqual(consoleCalls, []);
  });
} catch (e) {
  failures.push(`setup: ${e.message}`);
  console.log(`FAIL setup\n  ${e.stack}`);
} finally {
  cdp?.close();
  chrome.close();
}
if (failures.length) {
  console.log(`page_fns.test: ${failures.length} check(s) failed`);
  process.exit(1);
}
console.log('page_fns.test OK');
process.exit(0);
