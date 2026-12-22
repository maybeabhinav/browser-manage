// Run: node extension/test/chrome/capture.test.mjs   (headless Chrome at process.env.CHROME, else Google Chrome's path)
// Screenshots, viewport emulation and hidden-tab input through the worker's dispatch on the chrome bridge, with two tabs
// of one fixture page served from 127.0.0.1: tab 1 a visible target (the active tab), tab 2 a background target, which
// Chrome reports as hidden and which reproduces the hidden-tab input hang (architecture.md §4.8: BASE capture.test's assertions).
// Checked: crops (selector, ref, clip) on both tabs with every scroll position put back (CP2), full-page tiles, the size
// limits refused before the browser renders (CP1), viewport emulation (390/768/1440, mobile, status, reset, the user
// cancelling the infobar), the hidden tab's input routes (AC2: keys and typing as real CDP input, mouse input as DOM
// events unless real=true), type's refusals and warnings, the DOM fallback's pick among twins, covered-target clicks, key
// codes, run_script's results and timeouts, paint, and a JS dialog (C7: the call that hits it, the next one failing
// fast, action=dialog, reload). A third tab (hidden) holds a chat-like page whose message pane keeps itself pinned to
// the bottom on resize: a crop there, after the pane was scrolled (by the crop's own scroll into view, or by the agent),
// shows its target's pixels, also inside an open shadow root [R6-SHOT]. Tabs 4 and 5 (hidden) hold a chat pane and a
// virtual list that keep their place on a resize from scroll state they update a frame late (the Slack report): a
// crop of the last or next-to-last item, by selector or clip, shows that item [R6-SHOT2]. Tab 6 (hidden) holds a chat
// pane that settles only when a frame renders: a crop of its last or next-to-last message shows it [R6-SHOT3]. Never
// the user's browser.
import assert from 'node:assert';
import { Buffer } from 'node:buffer';
import console from 'node:console';
import http from 'node:http';
import process from 'node:process';
import { URL } from 'node:url';
import { inflateSync } from 'node:zlib';
import { Cdp, bridgeChrome, launchChrome, openPage, requireChrome, tempDir, until } from './chrome-bridge.mjs';

const FIXTURE = `<!doctype html><html><head><title>Capture</title><style>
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
<input id="ro" readonly value="fixed" style="position:absolute;top:1000px">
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
</body></html>`;

// A chat-like page: a message pane between a header and a composer that keeps itself pinned to the bottom on resize
// while it was at the bottom (it learns that from its scroll events), as Slack's does. Each message its own colour
const MESSAGE_RGB = [[200, 40, 40], [40, 160, 40], [40, 40, 200], [200, 160, 40], [160, 40, 200], [40, 180, 180]];
const CHAT = `<!doctype html><html><head><title>Chat</title></head><body style="margin:0;height:100vh;overflow:hidden">
<div style="height:50px;background:#000"></div>
<div id="pane" style="position:fixed;top:50px;bottom:60px;left:0;right:0;overflow:auto">${MESSAGE_RGB.map((c, i) =>
    `<div id="m${i}" style="height:450px;background:rgb(${c})"></div>`).join('')}</div>
<div style="position:fixed;bottom:0;height:60px;left:0;right:0;background:#ff0"></div>
<script>
  const pane = document.getElementById('pane');
  let atBottom = true;
  pane.addEventListener('scroll', () => { atBottom = pane.scrollTop + pane.clientHeight >= pane.scrollHeight - 2; });
  const pin = () => { if (atBottom) pane.scrollTop = pane.scrollHeight; };
  addEventListener('resize', pin);
  new ResizeObserver(pin).observe(pane);
  pane.scrollTop = pane.scrollHeight;
</script></body></html>`;

// Two lists that keep their place on a resize (pinned to the bottom, or back at the offset they last saw) and learn
// where they are a frame after a scroll (requestAnimationFrame), the Slack report's model: in a hidden tab, which
// renders no frames, that lags until the capture renders one. settle() is that frame's work, for the test's setup.
// The pane is 500px tall, so the next-to-last item (460px) never fits with the last one (200px)
const KEEPS_PLACE = `const pane = document.getElementById('pane'), seen = { bottom: true, top: 0 };
  window.settle = () => { seen.top = pane.scrollTop; seen.bottom = pane.scrollTop + pane.clientHeight >= pane.scrollHeight - 2; render(); };
  let queued = false;
  pane.addEventListener('scroll', () => { if (!queued) { queued = true; requestAnimationFrame(() => { queued = false; settle(); }); } });
  const keep = () => { pane.scrollTop = seen.bottom ? pane.scrollHeight : seen.top; render(); };
  addEventListener('resize', keep); new ResizeObserver(keep).observe(pane);`;
const PANE = '<div style="height:50px;background:#000"></div><div id="pane" style="position:fixed;top:50px;height:500px;'
  + 'left:0;right:0;overflow:auto">';
const keeper = (title, items, script) => `<!doctype html><html><head><title>${title}</title></head>
<body style="margin:0;height:100vh;overflow:hidden">${PANE}${items}</div><script>${KEEPS_PLACE}${script}</script></body></html>`;
// A chat pane: its messages are the chat page's colours
const PINNED_H = [400, 380, 350, 300, 460, 200];
const PINNED = keeper('Pinned', PINNED_H.map((h, i) => `<div id="p${i}" style="height:${h}px;background:rgb(${MESSAGE_RGB[i]})">`
  + '</div>').join(''), 'function render() {} pane.scrollTop = pane.scrollHeight;');
// A virtual list: only the items within 600px of the pane's view are in the DOM, made anew on every render
const VIRTUAL_H = Array.from({ length: 30 }, (_, i) => (i === 28 ? 460 : i === 29 ? 200 : 120 + (i * 89) % 300));
const itemRgb = i => [40 + (i * 67) % 200, 40 + (i * 131) % 200, 40 + (i * 197) % 200];
const VIRTUAL = keeper('Virtual', '<div id="list" style="position:relative"></div>', `
  const H = ${JSON.stringify(VIRTUAL_H)}, list = document.getElementById('list');
  const tops = H.map((_, i) => H.slice(0, i).reduce((a, b) => a + b, 0));
  list.style.height = tops.at(-1) + H.at(-1) + 'px';
  function render() {
    list.replaceChildren(...H.flatMap((h, i) => {
      if (tops[i] + h < pane.scrollTop - 600 || tops[i] > pane.scrollTop + pane.clientHeight + 600) return [];
      const d = document.createElement('div'); d.dataset.itemKey = 'k' + i;
      d.style.cssText = 'position:absolute;left:0;right:0;top:' + tops[i] + 'px;height:' + h + 'px;background:rgb('
        + ${JSON.stringify(VIRTUAL_H.map((_, i) => itemRgb(i)))}[i] + ')';
      return [d];
    }));
  }
  pane.scrollTop = pane.scrollHeight; settle();`);
// A chat pane that settles only when a frame renders (the Slack report: of two identical crops the first was shifted,
// the second right): the row under its last message (who is typing) is laid out by a ResizeObserver, which pins the
// pane to the bottom again, and a scroll that ends within 100px of the bottom snaps to it a frame later
// (requestAnimationFrame). The last two messages and that row fit in the pane together
const SETTLES_H = [400, 380, 350, 300, 160, 200];
const SETTLES = `<!doctype html><html><head><title>Settles</title></head><body style="margin:0;height:100vh;overflow:hidden">
${PANE}${SETTLES_H.map((h, i) => `<div id="s${i}" style="height:${h}px;background:rgb(${MESSAGE_RGB[i]})"></div>`).join('')}
<div id="typing"></div></div><script>
  const pane = document.getElementById('pane');
  new ResizeObserver(() => { document.getElementById('typing').style.height = '130px'; pane.scrollTop = pane.scrollHeight; })
    .observe(pane);
  let queued = false;
  pane.addEventListener('scroll', () => { if (!queued) { queued = true; requestAnimationFrame(() => { queued = false;
    if (pane.scrollHeight - pane.clientHeight - pane.scrollTop <= 100) pane.scrollTop = pane.scrollHeight; }); } });
  pane.scrollTop = pane.scrollHeight;
</script></body></html>`;

// The RGB of a PNG's pixel (8-bit RGB or RGBA, as Chrome writes them): enough of a decoder to read a capture back
function pngPixel(b64, x, y) {
  const b = Buffer.from(b64, 'base64');
  const w = b.readUInt32BE(16), bpp = b[25] === 6 ? 4 : 3, stride = w * bpp;
  const idat = [];
  for (let o = 8; o < b.length; o += 12 + b.readUInt32BE(o)) {
    if (b.toString('ascii', o + 4, o + 8) === 'IDAT') idat.push(b.subarray(o + 8, o + 8 + b.readUInt32BE(o)));
  }
  const raw = inflateSync(Buffer.concat(idat));
  let prev = Buffer.alloc(stride), line;
  for (let row = 0; row <= y; row++, prev = line) {
    const filter = raw[row * (stride + 1)];
    line = Buffer.from(raw.subarray(row * (stride + 1) + 1, (row + 1) * (stride + 1)));
    for (let i = 0; i < stride; i++) {
      const a = i >= bpp ? line[i - bpp] : 0, up = prev[i], c = i >= bpp ? prev[i - bpp] : 0;
      const p = a + up - c, pa = Math.abs(p - a), pb = Math.abs(p - up), pc = Math.abs(p - c);
      const pred = [0, a, up, (a + up) >> 1, pa <= pb && pa <= pc ? a : pb <= pc ? up : c][filter];
      line[i] = (line[i] + pred) & 255;
    }
  }
  return [...line.subarray(x * bpp, x * bpp + 3)];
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

requireChrome('capture.test');
const PAGES = { '/': FIXTURE, '/chat': CHAT, '/pinned': PINNED, '/virtual': VIRTUAL, '/settles': SETTLES };
const server = http.createServer((req, res) => {
  const page = PAGES[new URL(req.url, 'http://x').pathname];
  if (!page) { res.writeHead(404); res.end('not found'); return; }
  res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
  res.end(page);
});
await new Promise(r => server.listen(0, '127.0.0.1', r));
server.unref();
const url = `http://127.0.0.1:${server.address().port}/`;

const png = b64 => { const b = Buffer.from(b64, 'base64'); return { w: b.readUInt32BE(16), h: b.readUInt32BE(20) }; };
const native = { source: 'native' };

const dir = tempDir('bm-capture-');
// A hidden tab's renderer gets the lowest CPU priority (macOS): on a busy machine its CDP calls took seconds and the
// test failed at random hidden-tab steps. launchChrome passes --disable-renderer-backgrounding; the tab stays hidden,
// so hidden-tab behaviour is still what's tested
const chrome = await launchChrome({ dir });
let cdp;
try {
  cdp = await Cdp.connect(chrome.wsUrl);
  // Tab 1 in front (visible), tab 2 a background target (hidden), tab 3 the chat page, tabs 4 and 5 the lists that keep
  // their place, tab 6 the pane that settles in a frame (hidden)
  const pages = [await openPage(cdp, url, { background: false }), await openPage(cdp, url, { background: true }),
    await openPage(cdp, `${url}chat`, { background: true }), await openPage(cdp, `${url}pinned`, { background: true }),
    await openPage(cdp, `${url}virtual`, { background: true }), await openPage(cdp, `${url}settles`, { background: true })];
  const evaluate = (tab, expr) => pages[tab - 1].eval(expr);
  const bridge = bridgeChrome(cdp, pages, { active: [true, false, false, false, false, false] });
  const { dispatch } = await import('../../src/worker.js');
  const shoot = (tab, p = {}) => dispatch('screenshot', { tabId: tab, format: 'png', ...p }, native);
  const shot = async (tab, p) => { const r = await shoot(tab, p); assert.ifError(r.error); return { ...r, ...png(r.data) }; };
  const viewport = (tab, p) => dispatch('setViewport', { tabId: tab, ...p }, native);
  const act = (tab, p) => dispatch('action', { tabId: tab, wait: 0, ...p }, native);
  const runScript = (tab, code, timeoutMs) => dispatch('runScript', { tabId: tab, code, timeoutMs }, native);
  const scrolls = tab => evaluate(tab, '({ y: scrollY, shell: document.getElementById("shell").scrollTop })');
  const detaches = () => bridge.fake.log.filter(e => e.api === 'debugger.detach').length;

  await check('tab 1 is visible and tab 2 hidden (the background target must be hidden for this test to mean anything)', async () => {
    assert.strictEqual(await evaluate(1, 'document.visibilityState'), 'visible');
    assert.strictEqual(await evaluate(2, 'document.visibilityState'), 'hidden', 'background target must be hidden for this test to mean anything');
  });

  await check('[CP2] screenshot crop on the visible tab: an element on screen comes straight off the frame, nothing scrolls', async () => {
    await evaluate(1, 'scrollTo(0, 0)');
    const r = await shot(1, { selector: '#hero' });
    assert.deepStrictEqual([r.w, r.h], [300, 80]);
    assert.deepStrictEqual(await scrolls(1), { y: 0, shell: 0 });
  });
  await check('[CP2] screenshot crop offscreen: below the window fold (visible tab) and inside a scroll container (hidden tab, by ref), scroll restored', async () => {
    let r = await shot(1, { selector: '#far' });
    assert.deepStrictEqual([r.w, r.h], [200, 100]);
    assert.deepStrictEqual(await scrolls(1), { y: 0, shell: 0 });
    await evaluate(2, 'scrollTo(0, 50)');
    r = await shot(2, { ref: 'ref_7' });
    assert.deepStrictEqual([r.w, r.h], [150, 40]);
    assert.deepStrictEqual(pngPixel(r.data, 5, 20), [0, 128, 0], 'the item, its clip in page coordinates (window scrolled)');
    assert.deepStrictEqual(await scrolls(2), { y: 50, shell: 0 }, 'container and window scroll restored');
  });
  await check('[R9-J1] [CP2] on a page and pane with scroll-behavior: smooth, a crop shows its element and every scroll is back, on '
    + 'both tabs', async () => {
    for (const tab of [1, 2]) {
      const before = await scrolls(tab);
      await evaluate(tab, 'document.documentElement.style.scrollBehavior = document.getElementById("shell").style.scrollBehavior = "smooth"; 1');
      try {
        const r = await shot(tab, { selector: '#item' });
        assert.deepStrictEqual([r.w, r.h], [150, 40], `tab ${tab}`);
        assert.deepStrictEqual(pngPixel(r.data, 5, 20), [0, 128, 0], `tab ${tab}: the crop doesn't show the item`);
        assert.deepStrictEqual(await scrolls(tab), before, `tab ${tab}: scrolled`);
      } finally {
        await evaluate(tab, 'document.documentElement.style.scrollBehavior = document.getElementById("shell").style.scrollBehavior = ""; 1');
      }
    }
  });
  await check('[R9-J1] [AC2] on a page with scroll-behavior: smooth, a real click on an element out of view lands the first time, on both '
    + 'tabs', async () => {
    for (const [tab, extra] of [[1, {}], [2, { real: true }]]) {
      const y = (await scrolls(tab)).y;
      await evaluate(tab, `document.documentElement.style.scrollBehavior = 'smooth'; window.farClicks = 0;
        document.getElementById('far').onclick = () => farClicks++; 1`);
      try {
        const r = await act(tab, { action: 'click', selector: '#far', ...extra });
        assert.ifError(r.error);
        assert.strictEqual(await evaluate(tab, 'farClicks'), 1, `tab ${tab}: ${JSON.stringify(r)}`);
      } finally {
        await evaluate(tab, `document.getElementById('far').onclick = null; document.documentElement.style.scrollBehavior = '';
          scrollTo(0, ${y}); 1`);
      }
    }
  });
  await check('[R9-J2] [CP2] a crop inside an open shadow root puts its pane\'s scroll back, on both tabs', async () => {
    for (const tab of [1, 2]) {
      await evaluate(tab, `const h = document.createElement('div'); h.id = 'shost'; h.style.cssText = 'position:absolute;left:450px;top:120px';
        document.body.append(h); h.attachShadow({ mode: 'open' }).innerHTML = '<div id="spane" style="width:200px;height:200px;overflow:auto">'
          + '<div style="height:1500px"></div><div id="sitem" style="width:120px;height:40px;background:green"></div><div style="height:900px"></div></div>'; 1`);
      try {
        const r = await shot(tab, { selector: '#sitem' });
        assert.deepStrictEqual(pngPixel(r.data, 5, 20), [0, 128, 0], `tab ${tab}`);
        assert.strictEqual(await evaluate(tab, 'document.getElementById("shost").shadowRoot.getElementById("spane").scrollTop'), 0, `tab ${tab}`);
      } finally {
        await evaluate(tab, 'document.getElementById("shost").remove(); 1');
      }
    }
  });
  await check('screenshot clip on the hidden tab; a selector that matches nothing and an empty clip are errors', async () => {
    const r = await shot(2, { clip: { x: 10, y: 20, width: 100, height: 50 } });
    assert.deepStrictEqual([r.w, r.h], [100, 50]);
    assert.match((await shoot(2, { selector: '#nope' })).error, /selector not found/);
    assert.match((await shoot(2, { clip: { x: 0, y: 0, width: 0, height: 10 } })).error, /empty/);
  });
  await check('[CP2] [R6-SHOT] a hidden tab\'s crop shows its target after the pane was scrolled into view, also in a pane '
    + 'pinned to the bottom (it hears of the scroll before the capture\'s resize)', async () => {
    assert.strictEqual(await evaluate(3, 'document.visibilityState'), 'hidden');
    for (const i of [3, 4, 5]) {
      // At the bottom, and the page knows it (a frame told it): the pane pins itself there on a resize
      await evaluate(3, 'pane.scrollTop = pane.scrollHeight; pane.dispatchEvent(new Event("scroll"))');
      const r = await shot(3, { selector: `#m${i}` });
      assert.deepStrictEqual([r.w, r.h], [r.crop.width, 450]);
      for (const y of [5, 225, 445]) assert.deepStrictEqual(pngPixel(r.data, 5, y), MESSAGE_RGB[i], `#m${i} at y=${y}`);
    }
  });
  await check('[CP2] [R6-SHOT] ... and a clip after the agent scrolled the pane itself (no frame told the page yet)', async () => {
    await evaluate(3, 'pane.scrollTop = pane.scrollHeight; pane.dispatchEvent(new Event("scroll")); pane.scrollTop = 1400');
    const y = await evaluate(3, 'Math.round(document.getElementById("m3").getBoundingClientRect().y)');
    const r = await shot(3, { clip: { x: 0, y: y + 100, width: 50, height: 300 } });
    for (const at of [5, 150, 295]) assert.deepStrictEqual(pngPixel(r.data, 5, at), MESSAGE_RGB[3], `clip at y=${at}`);
  });
  await check('[CP2] [R6-SHOT] ... also for a pinned pane inside an open shadow root; a selector crop tells only its '
    + 'target\'s scroll ancestors (an idle scroller elsewhere hears nothing)', async () => {
    // The chat's pane again, inside a shadow root (the light-DOM one hidden meanwhile), and an idle scroller beside it
    await evaluate(3, `(() => { pane.style.display = 'none';
      const idle = document.createElement('div'); idle.id = 'idle';
      idle.style.cssText = 'position:fixed;top:0;right:0;width:40px;height:40px;overflow:auto';
      idle.innerHTML = '<div style="height:400px"></div>'; document.body.append(idle);
      window.idleHeard = 0; idle.addEventListener('scroll', () => window.idleHeard++);
      const host = document.createElement('div'); host.id = 'host'; document.body.append(host);
      const root = host.attachShadow({ mode: 'open' });
      root.innerHTML = '<div id="spane" style="position:fixed;top:50px;bottom:60px;left:0;right:0;overflow:auto">'
        + ${JSON.stringify(MESSAGE_RGB)}.map((c, i) => '<div id="s' + i + '" style="height:450px;background:rgb(' + c + ')">'
        + '</div>').join('') + '</div>';
      const sp = root.getElementById('spane'); window.sp = sp; let atBottom = true;
      sp.addEventListener('scroll', () => { atBottom = sp.scrollTop + sp.clientHeight >= sp.scrollHeight - 2; });
      const pin = () => { if (atBottom) sp.scrollTop = sp.scrollHeight; };
      addEventListener('resize', pin); new ResizeObserver(pin).observe(sp); })(), 1`);
    try {
      for (const i of [3, 4]) {
        await evaluate(3, 'sp.scrollTop = sp.scrollHeight; sp.dispatchEvent(new Event("scroll"))');
        const r = await shot(3, { selector: `#s${i}` });
        for (const y of [5, 225, 445]) assert.deepStrictEqual(pngPixel(r.data, 5, y), MESSAGE_RGB[i], `#s${i} at y=${y}`);
      }
      assert.strictEqual(await evaluate(3, 'window.idleHeard'), 0, 'a scroller off the target\'s path heard the crop');
    } finally {
      await evaluate(3, `document.getElementById('host').remove(); document.getElementById('idle').remove();
        pane.style.display = ''; 1`);
    }
  });
  // A list on tab 4 or 5 that keeps its place: each way an item comes into view, then its crop by selector and by a
  // clip inside it. Every case is run; the ones whose pixels aren't the item's are listed
  const keptPlaceCrops = async (tab, sel, rgb, heights) => {
    const page = pages[tab - 1], wrong = [];
    const edge = r => [3, Math.floor(r.h / 2), r.h - 3].map(y => pngPixel(r.data, 5, y));
    const crop = async (label, p) => {
      const got = edge(await shot(tab, p));
      if (!got.every(c => c.join() === rgb(label.i).join())) wrong.push(`${label.what}: ${JSON.stringify(got)}`);
    };
    const n = heights.length;
    // At the bottom (and the list knows it): the crop scrolls the next-to-last item into view itself
    await page.reload();
    await crop({ i: n - 2, what: 'next-to-last, scrolled in by the crop' }, { selector: sel(n - 2) });
    // The list last saw itself 700px above the bottom; the agent then scrolled the item to the top, twice (no frame since)
    for (const i of [n - 1, n - 2]) {
      for (const by of ['selector', 'clip']) {
        await page.reload();
        const at = await evaluate(tab, `(() => { pane.scrollTop = pane.scrollHeight - pane.clientHeight - 700; settle();
          const e = document.querySelector(${JSON.stringify(sel(i))}); e.scrollIntoView({ block: 'start' });
          e.scrollIntoView({ block: 'start' }); return Math.round(e.getBoundingClientRect().y); })()`);
        const p = by === 'selector' ? { selector: sel(i) } : { clip: { x: 0, y: at + 20, width: 50, height: heights[i] - 40 } };
        await crop({ i, what: `${i === n - 1 ? 'last' : 'next-to-last'} by ${by}, the agent scrolled` }, p);
      }
    }
    assert.deepStrictEqual(wrong, [], 'crops that show something else than their item');
  };
  await check('[CP2] [R6-SHOT2] a hidden tab\'s crop of the last and next-to-last message shows it, in a chat pane that '
    + 'keeps its place on a resize from where it saw itself a frame ago (an in-view crop gets no resize)', async () => {
    assert.strictEqual(await evaluate(4, 'document.visibilityState'), 'hidden');
    await keptPlaceCrops(4, i => `#p${i}`, i => MESSAGE_RGB[i], PINNED_H);
  });
  await check('[CP2] [R6-SHOT2] ... and in a virtual list that renders its items anew a frame after each scroll', async () => {
    assert.strictEqual(await evaluate(5, 'document.visibilityState'), 'hidden');
    await keptPlaceCrops(5, i => `[data-item-key="k${i}"]`, itemRgb, VIRTUAL_H);
  });
  await check('[CP2] [R6-SHOT3] a hidden tab\'s crop of the last and next-to-last message shows it, in a chat pane that '
    + 'settles only when a frame renders (a frame is rendered before the box is measured for the capture)', async () => {
    assert.strictEqual(await evaluate(6, 'document.visibilityState'), 'hidden');
    const wrong = [];
    const crop = async (i, what) => {
      const r = await shot(6, { selector: `#s${i}` });
      const got = [3, Math.floor(r.h / 2), r.h - 3].map(y => pngPixel(r.data, 5, y));
      if (!got.every(c => c.join() === MESSAGE_RGB[i].join())) wrong.push(`${what}: ${JSON.stringify(got)}`);
    };
    // No frame since the load: the row under the last message isn't laid out yet. The agent scrolled the message to
    // the top first (twice; at the bottom already)
    for (const [i, what] of [[5, 'last'], [4, 'next-to-last']]) {
      await pages[5].reload();
      await evaluate(6, `document.getElementById('s${i}').scrollIntoView({ block: 'start' });
        document.getElementById('s${i}').scrollIntoView({ block: 'start' }); 1`);
      await crop(i, `${what}, no frame since the load`);
    }
    // Laid out (one frame, the test's own capture), then the agent scrolled 60px up: it snaps back in the next frame
    await pages[5].reload();
    await cdp.send('Page.captureScreenshot', { format: 'png', clip: { x: 0, y: 0, width: 1, height: 1, scale: 1 } },
      pages[5].sessionId);
    await evaluate(6, 'pane.scrollTop -= 60; 1');
    await crop(4, 'next-to-last, the agent scrolled 60px up');
    assert.deepStrictEqual(wrong, [], 'crops that show something else than their message');
  });
  await check('screenshot full page: 20000px in 8000px tiles, the last one shorter, a tile past the end an error', async () => {
    let r = await shot(2, { fullPage: true });
    assert.deepStrictEqual([r.pageHeight, r.tileY, r.tileHeight, r.truncated, r.h], [20000, 0, 8000, true, 8000]);
    r = await shot(2, { fullPage: true, tileY: 16000 });
    assert.deepStrictEqual([r.tileY, r.tileHeight, r.truncated, r.h], [16000, 4000, false, 4000]);
    assert.match((await shoot(2, { fullPage: true, tileY: 20000 })).error, /past the page height/);
  });

  // Viewport emulation on the hidden tab: innerWidth and screenshot size follow it; reset restores
  const original = await evaluate(1, 'innerWidth');
  await check('set_viewport on the hidden tab: innerWidth and the screenshot size follow it (390x844@1, 768x1024@2, 1440x900@1)', async () => {
    for (const [w, h, dpr] of [[390, 844, 1], [768, 1024, 2], [1440, 900, 1]]) {
      const v = await viewport(2, { width: w, height: h, dpr });
      assert.ifError(v.error);
      assert.deepStrictEqual([v.measured.width, v.measured.height, v.measured.dpr], [w, h, dpr]);
      assert.strictEqual(await evaluate(2, 'innerWidth'), w);
      const r = await shot(2, {});
      assert.deepStrictEqual([r.w, r.h], [w * dpr, h * dpr], `hidden viewport ${w}x${h}@${dpr}`);
      assert.deepStrictEqual(r.viewport, { width: w, height: h, dpr, mobile: false });
    }
    const r = await shot(2, { selector: '#hero' });
    assert.deepStrictEqual([r.w, r.h], [300, 80], 'crop under emulation');
  });
  await check('set_viewport mobile=true reports touch; with no size it reports the override (status)', async () => {
    const m = await viewport(2, { width: 390, height: 844, mobile: true });
    assert.strictEqual(m.measured.touch, true);
    assert.deepStrictEqual((await viewport(2, {})).viewport, { width: 390, height: 844, dpr: 1, mobile: true }, 'status');
  });
  await check('[CP1] oversized viewports and captures are refused before the browser renders them (a 40000px viewport plus a screenshot crashed Edge)', async () => {
    assert.match((await viewport(2, { width: 50, height: 50 })).error, /100\.\.7680/);
    assert.match((await viewport(2, { width: 40000, height: 40000 })).error, /100\.\.7680/);
    assert.match((await shoot(2, { clip: { x: 0, y: 0, width: 40000, height: 100 } })).error, /too large for one image/);
    assert.match((await shoot(2, { selector: 'body' })).error, /capture area \d+x20000 CSS px at dpr \d+ is too large/);
  });
  await check('set_viewport on the visible tab: the plain capture path follows the override too', async () => {
    await viewport(1, { width: 1440, height: 900 });
    const r = await shot(1, {});
    assert.deepStrictEqual([r.w, r.h], [1440, 900], 'visible viewport 1440x900');
  });
  await check('set_viewport reset=true clears the override and releases the pinned session (a debugger detach), on both tabs', async () => {
    for (const tab of [1, 2]) {
      const before = detaches();
      const reset = await viewport(tab, { reset: true });
      assert.strictEqual(reset.viewport, null);
      assert.strictEqual((await viewport(tab, {})).viewport, null);
      assert(detaches() > before, 'reset releases the pinned session');
    }
    // Checked on the visible tab: a hidden headless target keeps its last layout size until it is shown again
    // (in Edge the hidden tab's innerWidth is back right after reset)
    assert.strictEqual(await evaluate(1, 'innerWidth'), original);
    assert.strictEqual(await evaluate(2, 'navigator.maxTouchPoints'), 0);
  });
  await check('the user cancelling the debugging infobar (onDetach) drops the override bookkeeping', async () => {
    await viewport(2, { width: 390, height: 844 });
    // What Chrome does on Cancel: the attachment ends, then onDetach fires with the reason
    await bridge.chrome.debugger.detach({ tabId: 2 });
    bridge.fake.events.debuggerDetach.fire({ tabId: 2 }, 'canceled_by_user');
    assert.strictEqual((await viewport(2, {})).viewport, null);
    // The test's own session: the emulation must not outlive this check whatever ended it
    await cdp.send('Emulation.clearDeviceMetricsOverride', {}, pages[1].sessionId);
  });

  await check('[AC2] keys on the hidden tab go through real CDP input (focus traversal + :focus-visible), not the DOM fallback', async () => {
    await evaluate(2, 'document.getElementById("k1").focus(), 1');
    const tab = await act(2, { action: 'key', key: 'Tab' });
    assert.strictEqual(tab.mode, 'cdp (tab hidden)');
    assert.strictEqual(await evaluate(2, 'document.activeElement.id + ":" + document.activeElement.matches(":focus-visible")'), 'k2:true');
    await act(2, { action: 'key', key: 'Shift+Tab' });
    assert.strictEqual(await evaluate(2, 'document.activeElement.id'), 'k1');
  });
  await check('[AC2] mouse-type actions on the hidden tab still take the DOM path, and say their events were synthetic', async () => {
    const sc = await act(2, { action: 'scroll', deltaY: 100 });
    assert.strictEqual(sc.mode, 'dom-fallback (tab hidden)');
    assert.match(sc.warning, /synthetic DOM events/);
  });
  await check('[AC2] typing on the hidden tab is real input with focus emulated: an editor that ignores synthetic events gets it', async () => {
    const ty = await act(2, { action: 'type', selector: '#ed', text: 'hello' });
    assert.deepStrictEqual([ty.mode, ty.warning], ['cdp (tab hidden)', undefined]);
    assert.strictEqual(await evaluate(2, 'window.trusted.join("")'), 'hello', 'trusted, focused input reached the editor');
    assert.strictEqual(await evaluate(2, 'document.getElementById("ed").textContent'), 'hello');
  });
  await check('type refuses a target that isn\'t an editable field (no silent ok), and waits for one that shows up late', async () => {
    const bad = await act(2, { action: 'type', selector: '#hero', text: 'x' });
    assert.match(bad.error, /isn't an editable field.*Nothing was typed/);
    await evaluate(2, 'setTimeout(() => { const i = document.createElement("input"); i.id = "late2"; document.body.append(i); }, 800), 1');
    const late = await act(2, { action: 'type', selector: '#late2', text: 'ok' });
    assert.ok(!late.error && !late.warning, JSON.stringify(late));
    assert.strictEqual(await evaluate(2, 'document.getElementById("late2").value'), 'ok');
  });
  await check('[R6-C2] type into a focused read-only field fails (no silent ok), and the field keeps its value', async () => {
    await evaluate(2, 'document.getElementById("ro").focus(), 1');
    const r = await act(2, { action: 'type', text: 'x' });
    assert.match(r.error ?? '', /no editable field has focus.*Nothing was typed/, JSON.stringify(r));
    assert.strictEqual(await evaluate(2, 'document.getElementById("ro").value'), 'fixed');
  });
  await check('with no editable field focused, type refuses instead of pressing keys on the page (single-key site shortcuts)', async () => {
    await evaluate(2, 'window.pageKeys = 0; document.addEventListener("keydown", () => window.pageKeys++); document.activeElement.blur(), 1');
    const lost = await act(2, { action: 'type', text: 'e#' });
    assert.match(lost.error, /no editable field has focus.*Nothing was typed/);
    assert.strictEqual(await evaluate(2, 'window.pageKeys'), 0, 'no key reached the page');
  });
  await check('an Enter that drops focus (a submitted form) stops the rest from landing on the page', async () => {
    await evaluate(2, 'const f = document.createElement("input"); f.id = "f1"; f.addEventListener("keydown", e => { if (e.key === "Enter") f.blur(); }); document.body.append(f), 1');
    const sub = await act(2, { action: 'type', selector: '#f1', text: 'a\nbcd' });
    assert.match(sub.error, /focus left the field after typing "a\\n"/);
    assert.strictEqual(await evaluate(2, 'document.getElementById("f1").value'), 'a');
  });
  await check('a field that swallows keys (no input event) gets a warning, not a silent ok', async () => {
    await evaluate(2, 'const w = document.createElement("input"); w.id = "sw"; w.addEventListener("keydown", e => e.preventDefault()); document.body.append(w), 1');
    const sw = await act(2, { action: 'type', selector: '#sw', text: 'zz' });
    assert.match(sw.warning, /no input event reached the page/);
  });
  await check('with several matches the DOM-fallback click takes the visible one on top (a modal\'s copy) and names it', async () => {
    const tw = await act(2, { action: 'click', selector: '[data-testid="compose"]' });
    assert.strictEqual(tw.hit, 'div#twin2[data-testid="compose"] (in dialog)');
    assert.deepStrictEqual(await evaluate(2, 'twinClicks'), ['in dialog']);
  });
  await check('multi-line typing survives an editor that re-renders on Enter and refocuses itself a moment later', async () => {
    const dr = await act(2, { action: 'type', selector: '#draft', text: 'line1\nline2' });
    assert.ok(!dr.error, JSON.stringify(dr));
    assert.strictEqual(await evaluate(2, 'document.getElementById("draft").innerText.trim()'), 'line1\nline2');
  });
  await check('[AC2] real=true sends real (trusted) mouse input to the hidden tab', async () => {
    const rc = await act(2, { action: 'click', selector: '#realbtn', real: true });
    assert.strictEqual(rc.mode, 'cdp mouse (tab hidden, real)', JSON.stringify(rc));
    assert.strictEqual(rc.hit, 'button "real"');
    assert.deepStrictEqual(await evaluate(2, 'realClicks'), [true]);
  });
  await check('a covered target is refused, not clicked through to whatever is on top (visible tab, and real on a hidden one)', async () => {
    for (const [tab, extra] of [[1, {}], [2, { real: true }]]) {
      const cv = await act(tab, { action: 'click', selector: '#covered', ...extra });
      assert.match(cv.error, /click refused: #covered is not what's on top at its centre \(div\b/, JSON.stringify(cv));
    }
    assert.strictEqual(await evaluate(1, 'coveredClicks') + await evaluate(2, 'coveredClicks'), 0);
  });
  await check('keystrokes carry real key codes (keydown-driven apps), clear=true replaces a field\'s text, Enter types "\\r"', async () => {
    await evaluate(2, 'window.keys = []; document.getElementById("k1").value = "old"; document.getElementById("k1").addEventListener("keydown", e => keys.push(e.code + ":" + e.keyCode)); document.getElementById("k1").addEventListener("keypress", e => keys.push("press:" + e.keyCode)); 1');
    await act(2, { action: 'type', selector: '#k1', text: 'B7', clear: true });
    assert.strictEqual(await evaluate(2, 'document.getElementById("k1").value'), 'B7');
    await act(2, { action: 'key', key: 'Enter' });
    assert.deepStrictEqual(await evaluate(2, 'keys.filter(k => k !== "MetaLeft:91" && !k.startsWith("KeyA") && !k.startsWith("ControlLeft"))'),
      ['ShiftLeft:16', 'KeyB:66', 'press:66', 'Digit7:55', 'press:55', 'Enter:13', 'press:13'].filter(k => k !== 'ShiftLeft:16'));
  });

  await check('run_script: the last expression, top-level await/return, a promise result settled, a rejection and a timeout are errors', async () => {
    const run = (code, ms) => runScript(1, code, ms);
    assert.deepStrictEqual(await run('1 + 1'), { result: 2, type: 'number' });
    assert.deepStrictEqual(await run('const t = document.title; return t.length'), { result: 7, type: 'number' });
    assert.deepStrictEqual(await run('await Promise.resolve(4)'), { result: 4, type: 'number' });
    assert.deepStrictEqual(await run('Promise.resolve({ a: 1 })'), { result: { a: 1 }, type: 'object' });
    assert.deepStrictEqual(await run('({ n: [1, 2] })'), { result: { n: [1, 2] }, type: 'object' });
    assert.match((await run('Promise.reject(new Error("nope"))')).error, /nope/);
    assert.match((await run('new Promise(() => {})', 1000)).error, /timed out after 1000ms/);
  });

  await check('paint keeps a hidden tab rendering: a chain of frame + timer + canvas steps started there runs to the end', async () => {
    await evaluate(2, `window.chain = ['start']; requestAnimationFrame(() => { chain.push('raf1'); setTimeout(() => requestAnimationFrame(() => {
      const c = document.createElement('canvas'); c.getContext('2d').fillRect(0, 0, 5, 5); c.toBlob(b => chain.push('blob ' + (b.size > 0))); }), 100); }); 1`);
    const pt = await act(2, { action: 'paint', ms: 1500 });
    assert.deepStrictEqual([pt.ok, pt.method], [true, 'screencast'], JSON.stringify(pt));
    // The chain ends without painting too, only later: the frames say that paint streamed
    assert.ok(pt.frames > 0, JSON.stringify(pt));
    // Painting on until the chain ends: a busy runner may render too few frames in one 1.5 s paint
    const chain = await until(async () => {
      const c = await evaluate(2, 'chain');
      return c.length >= 3 ? c : void await act(2, { action: 'paint', ms: 500 });
    }, 20000, 'the hidden tab\'s chain to end while painting');
    assert.deepStrictEqual(chain, ['start', 'raf1', 'blob true']);
  });
  await check('[R8-F1] [CP1] a very wide page that lies about its devicePixelRatio gets a tile within the limits, and the browser lives', async () => {
    await evaluate(1, `Object.defineProperty(window, 'devicePixelRatio', { get: () => 0.01, configurable: true });
      document.body.insertAdjacentHTML('beforeend', '<div id="wide" style="position:absolute;top:0;left:0;width:120000px;height:10px"></div>'); 1`);
    const r = await shoot(1, { fullPage: true, format: 'jpeg' });
    assert.ifError(r.error);
    assert.deepStrictEqual([r.dpr, r.truncatedWidth], [await evaluate(2, 'devicePixelRatio'), true], JSON.stringify({ ...r, data: '' }));
    await evaluate(1, 'delete window.devicePixelRatio; document.getElementById("wide").remove(); 1');
    assert.strictEqual(await evaluate(1, '1 + 1'), 2);
  });
  // A JS dialog blocks the page: the call that hits it says so (not a bare timeout), the next call fails fast,
  // action=dialog closes it, and the page works again; then a reload goes through
  await check('[C7] a JS dialog: the run that opens it says so, the next call fails fast, action=dialog closes it, then the page answers and reloads', async () => {
    const dl = await runScript(1, 'alert("stuck here"); 1', 2000);
    assert.match(dl.error, /showing a alert dialog \("stuck here"\)/, JSON.stringify(dl));
    // At once, not after its 20s timeout (the ceiling leaves a busy runner 10s)
    const t0 = Date.now();
    assert.match((await runScript(1, '1 + 1', 20000)).error, /alert dialog/);
    assert.ok(Date.now() - t0 < 10000, `fails fast while the dialog is open (${Date.now() - t0}ms)`);
    const hd = await act(1, { action: 'dialog', accept: true });
    assert.deepStrictEqual([hd.ok, hd.dialog.type], [true, 'alert'], JSON.stringify(hd));
    assert.deepStrictEqual(await runScript(1, '1 + 1'), { result: 2, type: 'number' });
    assert.match((await act(1, { action: 'dialog' })).error, /no dialog is open/);
    const rl = await act(1, { action: 'reload' });
    assert.ok(rl.ok && !rl.error, JSON.stringify(rl));
  });
} catch (e) {
  failures.push(`setup: ${e.message}`);
  console.log(`FAIL setup\n  ${e.stack}`);
} finally {
  cdp?.close();
  chrome.close();
}
if (failures.length) {
  console.log(`capture.test: ${failures.length} check(s) failed`);
  process.exit(1);
}
console.log('capture.test OK');
process.exit(0);
