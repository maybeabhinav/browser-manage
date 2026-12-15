// Run: node extension/test/chrome/parity.test.mjs   (headless Chrome at process.env.CHROME, else Google Chrome's path)
// The real-browser parity sweep (architecture.md §4.4, AC3): every field browser_action's input sub-actions honour (contract
// sub_actions.json `honors`) is driven through the action pipeline on three channels against one fixture page, and
// must change the page the same way on each, or be excused by its `domLimits` reason on the channel that can't:
//   cdpVisible  debugger present, background tab in visible mode (frames streamed, the tab never focused)
//   cdpHidden   debugger present, background tab: mouse input takes the DOM path, keys and text go in as CDP input
//   dom         no chrome.debugger at all: every input is synthetic DOM events through chrome.scripting
// The fixture exposes each effect: the clicked element (and isTrusted), double and context clicks, the mouse buttons
// pressed, a keydown log with modifiers, field values, submits, window and box scroll positions. Each case runs on a new
// document. Each channel runs in a child process of its own (the debugger's presence is fixed when the worker's
// modules load), all against one Chrome. Also checked: each channel really took its route (mode and Input.* commands,
// AC2), FO2 (nothing focused the tab), PV3 (the worker's console never carries typed or page text).
// The pipeline: BM_DISPATCH=/path/module.js[#export] (default export name `dispatch`); else src/dispatch.js (src/worker.js
// imported first).
import assert from 'node:assert';
import console from 'node:console';
import { spawn } from 'node:child_process';
import { existsSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import process from 'node:process';
import { clearTimeout, setTimeout } from 'node:timers';
import { setTimeout as sleep } from 'node:timers/promises';
import { performance } from 'node:perf_hooks';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { Cdp, bridgeChrome, launchChrome, openPage, requireChrome, tempDir } from './chrome-bridge.mjs';
import { SUB_ACTIONS, VISIBLE_MS_MAX } from '../../src/gen/contract.js';

const HERE = dirname(fileURLToPath(import.meta.url));
const EXT = resolve(HERE, '../..');
const CHANNELS = ['cdpVisible', 'cdpHidden', 'dom'];
const VARIANT = { cdpVisible: 'present', cdpHidden: 'present', dom: 'none' };
// Markers that must never reach a log line (PV3): one typed into a field, one only on the page
const TYPED_MARK = 'pv3-typed-7f3a', PAGE_MARK = 'pv3-page-5e1c', CAPTURE_PROBE = 'pv3-console-capture-probe';
// Ceilings (a busy runner is slow): an effect shows up within EFFECT_MS; a channel's run ends within CHILD_MS; the
// worker's start within WORKER_START_MS
const EFFECT_MS = 3000, STABLE_MS = 150, CHILD_MS = 150000, WORKER_START_MS = 15000, WAIT = 600;

// The fixture: nothing at the default wheel point (400,300) but the page itself
const FIXTURE = `<!doctype html><html><head><title>Parity</title><style>
  body { margin: 0; width: 4000px; height: 6000px; font: 14px sans-serif; }
  .a { position: absolute; } button { width: 110px; height: 30px; }
  .box { width: 260px; height: 140px; overflow: auto; border: 1px solid #888; } .tall { height: 3000px; }
</style></head><body>
<button id="b1" class="a" style="left:20px;top:20px">One</button>
<button id="b2" class="a" style="left:150px;top:20px" data-bm-ref="901">Two</button>
<button id="b3" class="a" style="left:280px;top:20px">Three</button>
<div class="a" style="left:20px;top:70px"><button id="sd">Save draft</button> <span style="display:none"><button id="sh">Save</button></span>
  <button id="sv">Save</button></div>
<form id="form" class="a" style="left:20px;top:120px"><input id="f1"> <input id="f2" data-bm-ref="902"> <input id="f3" value="old">
  <button id="go" type="submit">Go</button><br><textarea id="ta"></textarea></form>
<div id="ce" class="a" contenteditable style="left:20px;top:220px;width:200px;height:24px">old</div>
<div id="box" class="a box" style="left:20px;top:420px" data-bm-ref="903"><div class="tall">box</div></div>
<div id="box2" class="a box" style="left:320px;top:420px"><div class="tall">box2</div></div>
<p class="a" style="left:20px;top:600px">${PAGE_MARK}</p>
<script>
  const L = { clicks: [], dbl: [], ctx: [], downs: [], keys: [], submits: 0 };
  addEventListener('click', e => L.clicks.push({ id: e.target.id, trusted: e.isTrusted }), true);
  addEventListener('dblclick', e => L.dbl.push(e.target.id), true);
  addEventListener('contextmenu', e => { L.ctx.push(e.target.id); e.preventDefault(); }, true);
  addEventListener('mousedown', e => L.downs.push({ id: e.target.id, button: e.button }), true);
  addEventListener('keydown', e => L.keys.push({ key: e.key, shift: e.shiftKey, ctrl: e.ctrlKey, alt: e.altKey, meta: e.metaKey,
    target: e.target.id }), true);
  document.getElementById('form').addEventListener('submit', e => { e.preventDefault(); L.submits++; });
  const v = id => document.getElementById(id);
  window.__effect = () => ({ ...L, values: { f1: v('f1').value, f2: v('f2').value, f3: v('f3').value, ta: v('ta').value },
    ce: v('ce').textContent, scroll: { x: scrollX, y: scrollY }, box: v('box').scrollTop, box2: v('box2').scrollTop });
  window.__center = id => { const r = v(id).getBoundingClientRect(); return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) }; };
  window.__fixtureReady = true;
</script></body></html>`;

// Projections of the fixture's effect
const clickIds = e => e.clicks.map(c => c.id);
const keyLog = e => e.keys.map(k => ({ key: k.key, mods: ['shift', 'ctrl', 'alt', 'meta'].filter(m => k[m]).join('+'), target: k.target }));
const key = (k, target, mods = '') => ({ key: k, mods, target });
const center = id => `window.__center(${JSON.stringify(id)})`;

// One case: the sub-action, the honoured fields it exercises, its payload (pre: a value read off the fresh page
// first), the projection of the effect and the effect every honouring channel must show (want: undefined = the same on
// every channel, and check(value) true), the least time the call may take (wait)
const CASES = [
  { name: 'click by selector', sub: 'click', fields: ['selector'], payload: () => ({ selector: '#b1' }), pick: clickIds, want: ['b1'] },
  { name: 'click by ref', sub: 'click', fields: ['ref'], payload: () => ({ ref: 'ref_901' }), pick: clickIds, want: ['b2'] },
  { name: 'click by text: exact over partial, visible over hidden (PS1)', sub: 'click', fields: ['text'],
    payload: () => ({ text: 'Save' }), pick: clickIds, want: ['sv'] },
  { name: 'click by text: only a longer text holds it', sub: 'click', fields: ['text'], payload: () => ({ text: 'save dra' }),
    pick: clickIds, want: ['sd'] },
  { name: 'click at x,y', sub: 'click', fields: ['x', 'y'], pre: center('b3'), payload: c => ({ x: c.x, y: c.y }), pick: clickIds, want: ['b3'] },
  { name: 'click button=right', sub: 'click', fields: ['button'], payload: () => ({ selector: '#b1', button: 'right' }),
    pick: e => ({ ctx: e.ctx, downs: e.downs.map(d => d.button) }), want: { ctx: ['b1'], downs: [2] } },
  { name: 'click double=true', sub: 'click', fields: ['double'], payload: () => ({ selector: '#b1', double: true }),
    pick: e => ({ clicks: clickIds(e), dbl: e.dbl }), want: { clicks: ['b1'], dbl: ['b1'] } },
  { name: 'click real=true is trusted input', sub: 'click', fields: ['real'], payload: () => ({ selector: '#b1', real: true }),
    pick: e => e.clicks.map(c => [c.id, c.trusted]), want: [['b1', true]] },
  { name: 'click wait', sub: 'click', fields: ['wait'], payload: () => ({ selector: '#b1', wait: WAIT }), pick: clickIds, want: ['b1'], minMs: WAIT },
  { name: 'type by selector', sub: 'type', fields: ['selector', 'text'], payload: () => ({ selector: '#f1', text: 'hello world' }),
    pick: e => e.values.f1, want: 'hello world' },
  { name: 'type by ref', sub: 'type', fields: ['ref', 'text'], payload: () => ({ ref: 902, text: 'abc' }), pick: e => e.values.f2, want: 'abc' },
  { name: 'type text beyond ASCII', sub: 'type', fields: ['text'], payload: () => ({ selector: '#ta', text: `Grüße ✓ ${TYPED_MARK}` }),
    pick: e => e.values.ta, want: `Grüße ✓ ${TYPED_MARK}` },
  { name: 'type text with a newline into a textarea', sub: 'type', fields: ['text'], payload: () => ({ selector: '#ta', text: 'one\ntwo' }),
    pick: e => e.values.ta, want: 'one\ntwo' },
  { name: 'type clear=true replaces a field (PS2)', sub: 'type', fields: ['clear'], payload: () => ({ selector: '#f3', text: 'new', clear: true }),
    pick: e => e.values.f3, want: 'new' },
  { name: 'type clear=true replaces a contenteditable (PS2)', sub: 'type', fields: ['clear'],
    payload: () => ({ selector: '#ce', text: 'new', clear: true }), pick: e => e.ce, want: 'new' },
  { name: 'type without clear keeps what the field held', sub: 'type', fields: ['clear'], payload: () => ({ selector: '#f3', text: 'new' }),
    pick: e => e.values.f3, check: v => typeof v === 'string' && v.includes('old') && v.includes('new') },
  { name: 'type wait', sub: 'type', fields: ['wait'], payload: () => ({ selector: '#f1', text: 'x', wait: WAIT }), pick: e => e.values.f1,
    want: 'x', minMs: WAIT },
  { name: 'key Enter submits the form', sub: 'key', fields: ['key', 'selector'], payload: () => ({ selector: '#f1', key: 'Enter' }),
    pick: e => ({ keys: keyLog(e), submits: e.submits }), want: { keys: [key('Enter', 'f1')], submits: 1 } },
  { name: 'key Escape', sub: 'key', fields: ['key', 'selector'], payload: () => ({ selector: '#f2', key: 'Escape' }), pick: keyLog,
    want: [key('Escape', 'f2')] },
  { name: 'key with a modifier: Shift+Tab', sub: 'key', fields: ['key'], payload: () => ({ selector: '#f2', key: 'Shift+Tab' }),
    pick: keyLog, want: [key('Tab', 'f2', 'shift')] },
  { name: 'key by ref', sub: 'key', fields: ['ref'], payload: () => ({ ref: 'ref_902', key: 'Escape' }), pick: keyLog, want: [key('Escape', 'f2')] },
  { name: 'key wait', sub: 'key', fields: ['wait'], payload: () => ({ selector: '#f1', key: 'Escape', wait: WAIT }), pick: keyLog,
    want: [key('Escape', 'f1')], minMs: WAIT },
  { name: 'scroll deltaY', sub: 'scroll', fields: ['deltaY'], payload: () => ({ deltaY: 300 }), pick: e => e.scroll, want: { x: 0, y: 300 } },
  { name: 'scroll deltaX', sub: 'scroll', fields: ['deltaX'], payload: () => ({ deltaX: 200, deltaY: 0 }), pick: e => e.scroll,
    want: { x: 200, y: 0 } },
  { name: 'scroll by selector moves that box', sub: 'scroll', fields: ['selector'], payload: () => ({ selector: '#box', deltaY: 150 }),
    pick: e => e.box, want: 150 },
  { name: 'scroll by ref moves that box', sub: 'scroll', fields: ['ref'], payload: () => ({ ref: 903, deltaY: 150 }), pick: e => e.box, want: 150 },
  { name: 'scroll at x,y moves the box under the point', sub: 'scroll', fields: ['x', 'y'], pre: center('box2'),
    payload: c => ({ x: c.x, y: c.y, deltaY: 120 }), pick: e => ({ box2: e.box2, y: e.scroll.y }), want: { box2: 120, y: 0 } },
  { name: 'scroll wait', sub: 'scroll', fields: ['wait'], payload: () => ({ deltaY: 100, wait: WAIT }), pick: e => e.scroll.y, want: 100, minMs: WAIT },
];

// The way a channel's input goes (AC2's table): the DOM without a debugger, and for mouse input on a hidden tab unless
// real=true; CDP input otherwise (visible mode makes the hidden tab's mouse input real too)
function route(channel, sub, payload) {
  if (channel === 'dom') return 'dom';
  if (channel === 'cdpVisible') return 'cdp';
  return sub === 'scroll' || (sub === 'click' && !payload.real) ? 'dom' : 'cdp';
}
// The case's fields the route does not honour (each must have its domLimits reason)
const unhonoured = (c, r) => c.fields.filter(f => !(SUB_ACTIONS[c.sub].honors[r] ?? []).includes(f));
const payloadOf = (c, pre) => ({ tabId: 1, action: c.sub, wait: 0, report: false, ...c.payload(pre) });
const same = (a, b) => { try { assert.deepStrictEqual(a, b); return true; } catch { return false; } };

// --- child: one channel's run, printed as one JSON line ---
async function loadDispatch() {
  let spec = process.env.BM_DISPATCH;
  spec ??= join(EXT, 'src/dispatch.js');
  const [path, name = 'dispatch'] = spec.split('#');
  const worker = join(EXT, 'src/worker.js');
  if (path.endsWith('/src/dispatch.js') && existsSync(worker)) await import(pathToFileURL(worker).href);
  const fn = (await import(pathToFileURL(path).href))[name];
  if (typeof fn !== 'function') throw new Error(`${path} exports no function ${name}`);
  return { dispatch: fn, module: `${path}#${name}` };
}

// Every console line the worker writes (PV3), still printed to stderr
function captureConsole() {
  const lines = [];
  for (const m of ['log', 'info', 'warn', 'error', 'debug']) {
    const orig = console[m].bind(console);
    console[m] = (...args) => { lines.push(args.map(a => (typeof a === 'string' ? a : JSON.stringify(a) ?? String(a))).join(' ')); orig(...args); };
  }
  return lines;
}

// The case's effect once it shows (or, when its fields aren't honoured here or it has no want, once it is stable)
async function readEffect(page, c, expectIt) {
  const end = Date.now() + EFFECT_MS;
  let prev = await page.eval('window.__effect()');
  for (;;) {
    if (expectIt && c.want !== undefined && same(c.pick(prev), c.want)) return prev;
    if (Date.now() > end) return prev;
    await sleep(STABLE_MS);
    const now = await page.eval('window.__effect()');
    if ((!expectIt || c.want === undefined) && same(now, prev)) return now;
    prev = now;
  }
}

// Worker start (debugger reconcile, tracking load, native identify) is over once identify reached the native port and
// the worker's chrome.* calls stopped (none for STABLE_MS) [T-4: a condition, not a fixed wait]
async function workerStarted(fake) {
  const end = performance.now() + WORKER_START_MS;
  const identified = () => fake.port.messages.some(m => m?.action === 'identify');
  for (let seen = -1; !identified() || fake.log.length !== seen;) {
    if (performance.now() > end) throw new Error(`the worker's start wasn't over after ${WORKER_START_MS}ms`);
    seen = fake.log.length;
    await sleep(STABLE_MS);
  }
}

async function child(channel) {
  const cdp = await Cdp.connect(process.env.BM_CDP_WS);
  const page = await openPage(cdp, process.env.BM_FIXTURE_URL, { background: true });
  const visibility = await page.eval('document.visibilityState');
  const bridge = bridgeChrome(cdp, page, { variant: VARIANT[channel], active: false });
  const logLines = captureConsole();
  console.log(CAPTURE_PROBE); // proves the capture sees the worker's console
  const { dispatch, module } = await loadDispatch();
  await workerStarted(bridge.fake);
  const native = { source: 'native' };
  const out = { channel, module, visibility, cases: [] };
  if (channel === 'cdpVisible') out.setup = await dispatch('action', { tabId: 1, action: 'visible', ms: VISIBLE_MS_MAX }, native);
  for (const [i, c] of CASES.entries()) {
    // A new document per case (a reload would bring back the last case's scroll positions)
    await page.goto(`${process.env.BM_FIXTURE_URL}?case=${i}`);
    const pre = c.pre ? await page.eval(c.pre) : null;
    const payload = payloadOf(c, pre);
    const from = bridge.cdpLog.length;
    const t0 = performance.now();
    let result;
    try { result = await dispatch('action', payload, native); } catch (e) { result = { threw: String(e?.stack || e) }; }
    const ms = performance.now() - t0;
    const inputs = bridge.cdpLog.slice(from).filter(m => m.startsWith('Input.')).length;
    const effect = await readEffect(page, c, unhonoured(c, route(channel, c.sub, payload)).length === 0);
    out.cases.push({ name: c.name, payload, result, ms, inputs, effect });
  }
  if (channel === 'cdpVisible') out.teardown = await dispatch('action', { tabId: 1, action: 'visible', ms: 0 }, native);
  out.focusCalls = bridge.focusCalls();
  out.logLines = logLines;
  process.stdout.write(`\nPARITY ${JSON.stringify(out)}\n`);
  cdp.close();
  process.exit(0);
}

// --- parent: Chrome, one child per channel, then the comparisons ---
function runChild(channel, env) {
  return new Promise(res => {
    const p = spawn(process.execPath, [fileURLToPath(import.meta.url), '--child', channel], { env: { ...process.env, ...env }, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '', stderr = '';
    p.stdout.on('data', d => { stdout += d; });
    p.stderr.on('data', d => { stderr += d; });
    const timer = setTimeout(() => p.kill('SIGTERM'), CHILD_MS);
    p.on('close', code => {
      clearTimeout(timer);
      const line = stdout.split('\n').find(l => l.startsWith('PARITY '));
      if (line) { res(JSON.parse(line.slice('PARITY '.length))); return; }
      res({ channel, crashed: `exit ${code}: ${stderr.trim().split('\n').slice(-8).join('\n  ')}` });
    });
  });
}

// What is wrong with one case on one channel ([] when nothing): its route, then its effect or its domLimits excuse
function judge(c, run, reference) {
  const bad = [];
  const r = route(run.channel, c.sub, run.payload);
  const limited = unhonoured(c, r);
  const res = run.result ?? {};
  if (res.threw) return [`dispatch threw: ${res.threw.split('\n')[0]}`];
  for (const f of limited) {
    const reason = SUB_ACTIONS[c.sub].domLimits[f] ?? SUB_ACTIONS[c.sub].domLimits['*'];
    if (typeof reason !== 'string' || !reason.trim()) bad.push(`${c.sub}.${f} is not honoured on the ${r} route and has no domLimits reason`);
  }
  if (limited.length) return bad; // excused: the reason is the contract's
  if (res.error) return [`error: ${res.error}`];
  const viaDom = /dom-fallback/.test(res.mode ?? '');
  if (r === 'dom' && (!viaDom || run.inputs)) bad.push(`[AC2] expected the DOM route, got mode ${JSON.stringify(res.mode)} with ${run.inputs} Input.* commands`);
  if (r === 'cdp' && (viaDom || !run.inputs)) bad.push(`[AC2] expected CDP input, got mode ${JSON.stringify(res.mode)} with ${run.inputs} Input.* commands`);
  const got = c.pick(run.effect);
  if (c.want !== undefined && !same(got, c.want)) bad.push(`effect ${JSON.stringify(got)}, want ${JSON.stringify(c.want)}`);
  if (c.want === undefined && reference && !same(got, reference.value)) {
    bad.push(`effect ${JSON.stringify(got)}, but ${reference.channel} gave ${JSON.stringify(reference.value)}`);
  }
  if (c.check && !c.check(got)) bad.push(`effect ${JSON.stringify(got)} fails the case's check`);
  if (c.minMs && !(run.ms >= c.minMs)) bad.push(`answered after ${Math.round(run.ms)}ms, before wait=${c.minMs}`);
  return bad;
}

async function parent() {
  requireChrome('parity.test');
  const dir = tempDir('bm-parity-');
  const fixture = join(dir, 'parity.html');
  writeFileSync(fixture, FIXTURE);
  const chrome = await launchChrome({ dir });
  const failures = [];
  const check = (title, problems) => {
    if (problems.length) { failures.push(title); console.log(`FAIL ${title}\n  ${problems.join('\n  ')}`); } else console.log(`ok   ${title}`);
  };
  try {
    // Every honoured field of every input sub-action has a case: a field added to the contract needs one here
    const covered = new Map();
    for (const c of CASES) for (const f of c.fields) covered.set(c.sub, new Set([...(covered.get(c.sub) ?? []), f]));
    const missing = Object.entries(SUB_ACTIONS).filter(([, s]) => s.input)
      .flatMap(([sub, s]) => [...new Set([...s.honors.cdp, ...(s.honors.dom ?? [])])].filter(f => !covered.get(sub)?.has(f)).map(f => `${sub}.${f}`));
    check('[AC3] every field an input sub-action honours (contract honors.cdp and honors.dom) has a parity case', missing.map(m => `no case for ${m}`));

    const runs = {};
    for (const channel of CHANNELS) {
      runs[channel] = await runChild(channel, { BM_CDP_WS: chrome.wsUrl, BM_FIXTURE_URL: pathToFileURL(fixture).href });
      console.log(`== ${channel}: ${runs[channel].crashed ? `CRASHED ${runs[channel].crashed}` : `${runs[channel].module}, page ${runs[channel].visibility}`}`);
    }
    check('parity: every channel ran (a child per channel against one Chrome)', CHANNELS.filter(ch => runs[ch].crashed).map(ch => `${ch}: ${runs[ch].crashed}`));
    const vis = runs.cdpVisible;
    check('parity: cdpVisible turned visible mode on and off', vis.crashed ? ['no run']
      : [...(vis.setup?.ok ? [] : [`visible: ${JSON.stringify(vis.setup)}`]), ...(vis.teardown?.ok ? [] : [`visible ms=0: ${JSON.stringify(vis.teardown)}`])]);

    for (const c of CASES) {
      const per = CHANNELS.map(ch => ({ channel: ch, run: runs[ch].cases?.find(x => x.name === c.name) }));
      // The value channels without a want must agree on: the first channel that honours the case
      const first = per.find(p => p.run && !unhonoured(c, route(p.channel, c.sub, p.run.payload)).length);
      const reference = first && { channel: first.channel, value: c.pick(first.run.effect) };
      const problems = per.flatMap(({ channel, run }) => (run ? judge(c, { ...run, channel }, reference) : ['no run']).map(p => `${channel}: ${p}`));
      check(`[AC3] ${c.sub}: ${c.name}`, problems);
    }

    check('[FO2] no channel focused the tab: no tabs.update({active}), windows.update({focused}), Page.bringToFront or Target.activateTarget',
      CHANNELS.flatMap(ch => (runs[ch].focusCalls ?? []).map(f => `${ch}: ${f}`)));
    check('[PV3] the worker\'s console never carried typed text or page text during the sweep',
      CHANNELS.flatMap(ch => [
        ...(runs[ch].logLines?.includes(CAPTURE_PROBE) ? [] : [`${ch}: the console capture saw nothing (no probe line)`]),
        ...(runs[ch].logLines ?? []).filter(l => l.includes(TYPED_MARK) || l.includes(PAGE_MARK)).map(l => `${ch}: ${l.slice(0, 200)}`)]));
  } finally {
    chrome.close();
  }
  if (failures.length) {
    console.log(`parity.test: ${failures.length} check(s) failed`);
    process.exit(1);
  }
  console.log(`parity.test OK (${CASES.length} cases x ${CHANNELS.length} channels)`);
  process.exit(0);
}

const at = process.argv.indexOf('--child');
if (at >= 0) await child(process.argv[at + 1]);
else await parent();
