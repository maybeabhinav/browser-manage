// Manual acceptance check for a browser_action change that must keep its behaviour (not run by scripts/test.sh or CI):
// 113 scenarios (every sub-action; visible, hidden, closing and dialog-opening tabs; bad arguments) run through
// actions.js against a chrome stub, with the debugger, without one (nodebugger) and refused by another extension's
// frame (foreign), once on an older tree and once on this checkout. Every difference in a result (key order included) or
// in the chrome.* call log is printed; exit 1 on one not marked as expected. Browserless, on the virtual clock.
// Usage: node scripts/compare-actions.mjs <git ref (e.g. v3.4.0) or an extension/src dir> [<new extension/src dir>]
//   ONLY=<scenario name> runs one scenario. docs/releasing.md: its last lines and the commit it ran on go in the PR.
// The stub answers by function name (page.js's and executeScript's) and the scenarios call doAction/uploadReported: a
// rename there needs this file updated too.
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const SELF = fileURLToPath(import.meta.url);
const REPO = dirname(dirname(SELF));
const VARIANTS = ['debugger', 'nodebugger', 'foreign'];

// Both trees, every variant, in child processes (each run imports its own tree's modules); exits
function compare(oldArg, newArg) {
  if (!oldArg) {
    console.error('usage: node scripts/compare-actions.mjs <git ref or extension/src dir> [<new extension/src dir>]');
    process.exit(2);
  }
  let tmp = null, oldSrc = resolve(oldArg);
  if (!existsSync(join(oldSrc, 'actions.js'))) {
    // A git ref: its extension/ into a temp dir
    tmp = mkdtempSync(join(tmpdir(), 'bm-compare-'));
    execFileSync('tar', ['-x', '-C', tmp], { input: execFileSync('git', ['-C', REPO, 'archive', '--format=tar', oldArg, 'extension'], { maxBuffer: 1 << 28 }) });
    oldSrc = join(tmp, 'extension', 'src');
  }
  const newSrc = resolve(newArg || join(REPO, 'extension', 'src'));
  // The old tree's version (its manifest.json next to src/; none: treated as current)
  let oldVersion = null;
  try { oldVersion = JSON.parse(readFileSync(join(oldSrc, '..', 'manifest.json'), 'utf8')).version; } catch {}
  const oldBefore340 = !!oldVersion && oldVersion.split('.').map(Number).reduce((c, x, i) => c || x - [3, 4, 0][i], 0) < 0;
  const run = (src, variant) => {
    const r = spawnSync(process.execPath, [SELF, '--run', src, variant], { encoding: 'utf8', maxBuffer: 1 << 28, timeout: 600_000 });
    if (r.status !== 0) { console.error(`${src} (${variant}) failed:\n${(r.stderr || String(r.error)).slice(-3000)}`); process.exit(1); }
    // Text-click marks carry a random id
    return JSON.parse(r.stdout.trim().split('\n').pop().replace(/data-bm-text-[0-9a-f]{8}/g, 'data-bm-text-X'));
  };
  let bad = 0;
  try {
    console.log(`old: ${oldArg}${tmp ? ` (${oldSrc})` : ''}${oldVersion ? `, version ${oldVersion}` : ''}\nnew: ${newSrc}`);
    for (const variant of VARIANTS) {
      const old = run(oldSrc, variant), now = run(newSrc, variant);
      for (const [name, o] of Object.entries(old)) {
        const n = now[name];
        const sameResult = JSON.stringify(o.result) === JSON.stringify(n.result) && JSON.stringify(o.keys) === JSON.stringify(n.keys);
        const sameLog = JSON.stringify(o.log) === JSON.stringify(n.log);
        // expectDiff 'calls': 3.4.0 refuses these up front, before any chrome.* call and with its own error text.
        // Expected only against a tree from before 3.4.0; from 3.4.0 on they must match like the rest
        const expected = oldBefore340 && o.expectDiff === 'calls';
        if (o.elapsed !== n.elapsed && !expected) console.log(`== TIMING ${variant} / ${name}: old ${o.elapsed}ms new ${n.elapsed}ms`);
        if (sameResult && (sameLog || expected)) continue;
        if (!expected) bad++;
        console.log(`== ${variant} / ${name}${expected ? ' (EXPECTED: up-front validation)' : ''}`);
        if (!sameResult) console.log(`  old: ${JSON.stringify(o.result).slice(0, 1500)}\n  new: ${JSON.stringify(n.result).slice(0, 1500)}`);
        if (!sameLog) console.log(`  old log: ${JSON.stringify(o.log).slice(0, 3000)}\n  new log: ${JSON.stringify(n.log).slice(0, 3000)}`);
      }
      console.log(`${variant}: ${Object.keys(old).length} scenarios compared`);
    }
  } finally {
    if (tmp) rmSync(tmp, { recursive: true, force: true });
  }
  console.log(`unexpected differences: ${bad}`);
  process.exit(bad ? 1 : 0);
}

if (process.argv[2] !== '--run') compare(process.argv[2], process.argv[3]);

// --- Child: every scenario on one tree (SRC, an extension/src dir) and one variant; prints one JSON line ---
const [, , , SRC, VARIANT = 'debugger'] = process.argv;
const { useVirtualClock } = await import(pathToFileURL(join(REPO, 'extension', 'virtual-clock.mjs')).href);
useVirtualClock({ maxMs: 60 * 60_000 });

const log = [];
const eventFns = [], detachFns = [], updatedFns = [], createdFns = [];
const emit = (tabId, method, params = {}) => eventFns.slice().forEach(fn => fn({ tabId }, method, params));
let S; // scenario config
let current = null; // the scenario's own tab
const tabs = new Map();
const tabOf = id => tabs.get(id);
const kind = e => {
  const m = /^\((?:async )?function (\w+)/.exec(e);
  if (m) return m[1] + (m[1] === 'domAction' && e.includes('"action":"focus"') ? ':focus' : '');
  if (e === 'document.visibilityState') return 'visibility';
  if (e.includes('__bmInputs.n = 0')) return 'resetInputCounter';
  if (e.includes('window.__bmInputs ? window.__bmInputs.n : -1')) return 'inputCount';
  if (e.includes("setAttribute('data-bm-typing'")) return 'markEditor';
  if (e.includes("querySelector('[data-bm-typing]')")) return 'inEditor';
  if (e.includes("removeAttribute('data-bm-typing')")) return 'clearEditorMark';
  if (e.includes('return !!a &&')) return 'activeEditable';
  return 'other:' + e.slice(0, 40);
};
const pageAnswer = (k, tabId) => {
  const t = tabOf(tabId);
  const a = S.page || {};
  switch (k) {
    case 'visibility': return t.active ? 'visible' : 'hidden';
    case 'selectorCenter': return 'center' in a ? a.center : { x: 10.4, y: 20.6, onTop: true, top: 'button' };
    case 'focusForTyping': return a.focus ?? { found: true, focused: true, editable: true, active: 'input#a' };
    case 'domAction': return a.dom ?? 'ok';
    case 'domAction:focus': return a.keyFocus ?? 'ok';
    case 'describePoint': return 'button "hit"';
    case 'activeEditable': return a.activeEditable ?? true;
    case 'markEditor': return true;
    case 'inEditor': return a.inEditor ?? true;
    case 'resetInputCounter': return 0;
    case 'inputCount': return a.inputCount ?? 3;
    case 'clearEditorMark': return undefined;
    default: return undefined;
  }
};
const navigate = (tabId, url) => {
  const t = tabOf(tabId);
  t.url = url; t.title = 'T ' + url; t.loadingUntil = Date.now() + (S.loadMs ?? 500);
  updatedFns.forEach(fn => fn(tabId, { status: 'loading', url }));
};
const record = (...x) => log.push(x.join(' '));
const dbg = {
  attach: async ({ tabId }) => { record('attach', tabId); if (VARIANT === 'foreign') throw new Error('Cannot access a chrome-extension:// URL of different extension'); },
  // Only the scenario's own tab: an earlier scenario's idle detach firing meanwhile is timing, not behaviour
  detach: async ({ tabId }) => { if (tabId === current) record('detach', tabId); },
  sendCommand: async ({ tabId }, method, params = {}) => {
    const k = method === 'Runtime.evaluate' ? kind(params.expression) : '';
    record('cdp', method, k, method.startsWith('Input.') ? JSON.stringify(params) : '');
    if (method === 'Runtime.evaluate') {
      if (k === 'uploadTarget') return { result: { type: 'object', objectId: 'o1' } };
      if (S.evalThrows === k) return { result: {}, exceptionDetails: { text: 'Uncaught', exception: { description: 'TypeError: boom\n at x' } } };
      return { result: { value: pageAnswer(k, tabId) } };
    }
    if (method === 'Runtime.callFunctionOn') return { result: { value: { target: 'input#f' } } };
    if (method.startsWith('Input.')) {
      S.inputs = (S.inputs || 0) + 1;
      if (S.dialogOnInput === S.inputs) {
        emit(tabId, 'Page.javascriptDialogOpening', { type: 'alert', message: 'Sure?' });
        return new Promise(() => {}); // blocked behind the dialog
      }
      if (S.navOnInput === S.inputs) navigate(tabId, 'https://example.com/next');
      if (S.closeOnInput === S.inputs) tabs.delete(tabId);
      if (S.hangInput === S.inputs) return new Promise(() => {});
    }
    if (method === 'Page.handleJavaScriptDialog') { emit(tabId, 'Page.javascriptDialogClosed'); return {}; }
    if (method === 'Page.reload') { navigate(tabId, tabOf(tabId).url); return {}; }
    if (method === 'Page.captureScreenshot') return { data: '' };
    return {};
  },
  onEvent: { addListener: fn => eventFns.push(fn), removeListener: fn => { const i = eventFns.indexOf(fn); if (i >= 0) eventFns.splice(i, 1); } },
  onDetach: { addListener: fn => detachFns.push(fn) },
  getTargets: async () => [],
};
const listen = arr => ({ addListener: fn => arr.push(fn), removeListener: fn => { const i = arr.indexOf(fn); if (i >= 0) arr.splice(i, 1); } });
globalThis.chrome = {
  ...(VARIANT === 'nodebugger' ? {} : { debugger: dbg }),
  tabs: {
    get: async id => {
      const t = tabOf(id);
      if (!t) throw new Error(`No tab with id: ${id}.`);
      return { id, windowId: 1, active: t.active, url: t.url, title: t.title, status: Date.now() < (t.loadingUntil || 0) ? 'loading' : 'complete' };
    },
    update: async (id, props) => { record('tabs.update', JSON.stringify(props)); if (props.url) navigate(id, props.url); return { id, windowId: 1 }; },
    goBack: async () => { record('goBack'); throw new Error('Cannot find a next page in history.'); },
    goForward: async () => { record('goForward'); throw new Error('Cannot find a next page in history.'); },
    onCreated: listen(createdFns), onUpdated: listen(updatedFns), onRemoved: listen([]),
  },
  windows: { get: async id => ({ id, focused: true }), update: async () => { record('windows.update'); return {}; } },
  scripting: {
    executeScript: async ({ target, world, func, args }) => {
      const name = func.name === 'func' ? 'historyGo' : func.name;
      // domAction reads deltaX as `|| 0` and deltaY as `?? 600`: log what it would use
      const eff = a => Object.fromEntries(Object.entries({ ...a, deltaX: a.deltaX || 0, deltaY: a.deltaY ?? 600, wait: a.wait ?? 400 }).sort());
      const shown = name === 'domAction' ? [eff(args[0])] : args;
      record('exec', name, world || 'ISOLATED', name === 'markByText' ? '' : JSON.stringify(shown ?? null));
      if (VARIANT === 'nodebugger' && S.execThrows === name) throw new Error('Cannot access contents of the page');
      const t = tabOf(target.tabId);
      if (!t) throw new Error(`No tab with id: ${target.tabId}.`);
      switch (name) {
        case 'pageState': {
          S.snaps = (S.snaps || 0) + 1;
          const after = S.snaps > 1 && S.changes;
          return [{ result: { url: t.url, title: t.title, dialogs: [], notes: after ? ['alert "Saved"'] : [], target: null, focus: null, elements: after ? 11 : 10, text: 100 } }];
        }
        case 'domSize': return [{ result: [10, 100] }];
        case 'markByText': return [{ result: S.mark === undefined ? { selector: `[${args[1]}]`, matches: 2 } : S.mark }];
        case 'unmarkText': return [{ result: undefined }];
        case 'domAction': return [{ result: (S.page || {}).dom ?? 'ok' }];
        case 'waitProbe': return [{ result: S.probe ?? { text: true, selector: true } }];
        case 'historyGo': if (S.historyOk) navigate(target.tabId, 'https://example.com/prev'); return [{ result: !!S.historyOk }];
        case 'setInputFiles': return [{ result: 'ok' }];
        default: return [{ result: undefined }];
      }
    },
  },
  storage: { local: { get: async () => ({}), set: async () => {} }, session: { get: async () => ({}), set: async () => {} } },
};

const { doAction, uploadReported } = await import(pathToFileURL(join(SRC, 'actions.js')).href);
const native = { source: 'native' };
let nextTab = 100;
const SCENARIOS = [
  ['click selector visible', { tab: { active: true }, p: { action: 'click', selector: '#b', wait: 0 } }],
  ['click ref visible changes', { tab: { active: true }, changes: true, p: { action: 'click', ref: 'ref_12', wait: 0 } }],
  ['click not on top', { tab: { active: true }, page: { center: { x: 1, y: 2, onTop: false, top: 'div "cover"' } }, p: { action: 'click', selector: '#b', wait: 0 } }],
  ['click ref not on top', { tab: { active: true }, page: { center: { x: 1, y: 2, onTop: false, top: 'div' } }, p: { action: 'click', ref: 7, wait: 0 } }],
  ['click selector missing', { tab: { active: true }, page: { center: null }, p: { action: 'click', selector: '#nope', wait: 0 } }],
  ['click xy visible', { tab: { active: true }, p: { action: 'click', x: 5, y: 6, wait: 0, double: true, button: 'right' } }],
  ['click x only', { tab: { active: true }, p: { action: 'click', x: 5, wait: 0 }, expectDiff: 'calls' }],
  ['click empty selector', { tab: { active: true }, p: { action: 'click', selector: '', wait: 0 } }],
  ['click empty selector hidden', { tab: { active: false }, page: { dom: 'nothing clickable there' }, p: { action: 'click', selector: '', wait: 0 } }],
  ['click text', { tab: { active: true }, p: { action: 'click', text: 'Save', wait: 0 } }],
  ['click text one match', { tab: { active: true }, mark: { selector: '[data-bm-text-x]', matches: 1 }, p: { action: 'click', text: 'Save', wait: 0 } }],
  ['click text not found', { tab: { active: true }, mark: { error: 'no element with text "Zed"' }, p: { action: 'click', text: 'Zed', wait: 0 } }],
  ['click text null', { tab: { active: true }, mark: null, p: { action: 'click', text: 'Zed', wait: 0 } }],
  ['click text not on top', { tab: { active: true }, page: { center: { x: 1, y: 2, onTop: false, top: 'div' } }, p: { action: 'click', text: 'Save', wait: 0 } }],
  ['click no target', { tab: { active: true }, p: { action: 'click', wait: 0 }, expectDiff: 'calls' }],
  ['click blank text', { tab: { active: true }, p: { action: 'click', text: '  ', wait: 0 }, expectDiff: 'calls' }],
  ['click hidden nothing changed', { tab: { active: false }, page: { dom: { ok: true, hit: 'button#b' } }, p: { action: 'click', selector: '#b', wait: 0 } }],
  ['click hidden changed', { tab: { active: false }, changes: true, p: { action: 'click', selector: '#b', wait: 0 } }],
  ['click hidden dom no element', { tab: { active: false }, page: { dom: 'no element' }, p: { action: 'click', selector: '#b', wait: 0 } }],
  ['click hidden dom no element ref', { tab: { active: false }, page: { dom: 'no element' }, p: { action: 'click', ref: 3, wait: 0 } }],
  ['click hidden real', { tab: { active: false }, p: { action: 'click', selector: '#b', real: true, wait: 0 } }],
  ['click hidden text', { tab: { active: false }, p: { action: 'click', text: 'Save', wait: 0 } }],
  ['click default wait', { tab: { active: true }, p: { action: 'click', selector: '#b' } }],
  ['click report false', { tab: { active: true }, p: { action: 'click', selector: '#b', wait: 0, report: false } }],
  ['click opens alert', { tab: { active: true }, dialogOnInput: 2, p: { action: 'click', selector: '#b', wait: 0 } }],
  ['click navigates', { tab: { active: true }, navOnInput: 3, p: { action: 'click', selector: '#b', wait: 0 } }],
  ['click navigates expect', { tab: { active: true }, navOnInput: 3, p: { action: 'click', selector: '#b', wait: 0, expectText: 'Done', timeoutMs: 3000 } }],
  ['click closes tab', { tab: { active: true }, closeOnInput: 3, p: { action: 'click', selector: '#b', wait: 0 } }],
  ['click expect met', { tab: { active: true }, changes: true, p: { action: 'click', selector: '#b', wait: 0, expectText: 'Saved' } }],
  ['click expect not met', { tab: { active: true }, probe: { text: false }, p: { action: 'click', selector: '#b', wait: 0, expectText: 'Never', timeoutMs: 1000 } }],
  ['click expect gone not met', { tab: { active: true }, probe: { selector: true }, p: { action: 'click', selector: '#b', wait: 0, expectSelector: '.x', expectGone: true, timeoutMs: 1000 } }],
  ['click alert expect', { tab: { active: true }, dialogOnInput: 2, p: { action: 'click', selector: '#b', wait: 0, expectText: 'Done' } }],
  ['dialog none', { tab: { active: true }, p: { action: 'dialog', accept: true } }],
  ['click alert then dialog', { tab: { active: true }, dialogOnInput: 2, p: { action: 'click', selector: '#b', wait: 0 }, then: { action: 'dialog', accept: false, text: 'hi' } }],
  ['click hang hidden real', { tab: { active: false }, hangInput: 2, p: { action: 'click', selector: '#b', real: true, wait: 0 } }],
  ['scroll visible default', { tab: { active: true }, p: { action: 'scroll', wait: 0 } }],
  ['scroll visible selector', { tab: { active: true }, p: { action: 'scroll', selector: '#list', deltaX: 5, deltaY: -100, wait: 0 } }],
  ['scroll visible missing', { tab: { active: true }, page: { center: null }, p: { action: 'scroll', selector: '#list', wait: 0 } }],
  ['scroll hidden', { tab: { active: false }, p: { action: 'scroll', deltaY: 100, wait: 0 } }],
  ['type visible selector', { tab: { active: true }, p: { action: 'type', selector: '#a', text: 'hi', wait: 0 } }],
  ['type visible clear', { tab: { active: true }, p: { action: 'type', selector: '#a', text: 'x', clear: true, wait: 0 } }],
  ['type hidden', { tab: { active: false }, p: { action: 'type', selector: '#a', text: 'h\ni', wait: 0 } }],
  ['type no focus', { tab: { active: true }, page: { activeEditable: false }, p: { action: 'type', text: 'e#', wait: 0 } }],
  ['type not editable', { tab: { active: true }, page: { focus: { found: true, focused: true, editable: false, active: 'div' } }, p: { action: 'type', selector: '#d', text: 'x', wait: 0 } }],
  ['type not focused', { tab: { active: false }, page: { focus: { found: true, focused: false, editable: true, active: 'body' } }, p: { action: 'type', selector: '#d', text: 'x', wait: 0 } }],
  ['type not found ref', { tab: { active: true }, page: { focus: { found: false } }, p: { action: 'type', ref: 9, text: 'x', wait: 0 } }],
  ['type focus lost', { tab: { active: true }, page: { inEditor: false }, p: { action: 'type', selector: '#a', text: 'a\nbc', wait: 0 } }],
  ['type no input', { tab: { active: true }, page: { inputCount: 0 }, p: { action: 'type', selector: '#a', text: 'zz', wait: 0 } }],
  ['type emoji newline only', { tab: { active: true }, page: { inputCount: 0 }, p: { action: 'type', text: '\n', wait: 0 } }],
  ['type emoji', { tab: { active: true }, p: { action: 'type', text: 'é😀', wait: 0 } }],
  ['type no text', { tab: { active: true }, p: { action: 'type', selector: '#a', wait: 0 }, expectDiff: 'calls' }],
  ['type hang hidden', { tab: { active: false }, hangInput: 2, p: { action: 'type', selector: '#a', text: 'abc', wait: 0 } }],
  ['type alert mid', { tab: { active: true }, dialogOnInput: 3, p: { action: 'type', selector: '#a', text: 'abc', wait: 0 } }],
  ['type eval throws', { tab: { active: true }, evalThrows: 'activeEditable', p: { action: 'type', text: 'abc', wait: 0 } }],
  ['key enter', { tab: { active: true }, p: { action: 'key', key: 'Enter', wait: 0 } }],
  ['key selector', { tab: { active: true }, p: { action: 'key', key: 'Shift+Tab', selector: '#q', wait: 0 } }],
  ['key focus fails', { tab: { active: true }, page: { keyFocus: 'no element' }, p: { action: 'key', key: 'a', selector: '#q', wait: 0 } }],
  ['key hidden', { tab: { active: false }, p: { action: 'key', key: 'Meta+a', wait: 0 } }],
  ['key bad', { tab: { active: true }, p: { action: 'key', key: 'Escp' } }],
  ['key none', { tab: { active: true }, p: { action: 'key' } }],
  ['bad x', { tab: { active: true }, p: { action: 'click', x: -1, y: 2 } }],
  ['bad deltaY', { tab: { active: true }, p: { action: 'scroll', deltaY: Infinity } }],
  ['bad wait', { tab: { active: true }, p: { action: 'click', x: 1, y: 2, wait: 1e9 } }],
  ['bad ref', { tab: { active: true }, p: { action: 'click', ref: 'abc' } }],
  ['bad tabId', { tabId: '5', tab: { active: true }, p: { action: 'click', x: 1, y: 2 } }],
  ['unknown action', { tab: { active: true }, p: { action: 'hover' }, expectDiff: 'calls' }],
  ['navigate', { tab: { active: true }, p: { action: 'navigate', url: 'https://example.com/a' } }],
  ['navigate hidden', { tab: { active: false }, p: { action: 'navigate', url: 'https://example.com/a', paint: false } }],
  ['navigate none', { tab: { active: true }, p: { action: 'navigate', url: 'https://example.com/a', waitUntil: 'none' } }],
  ['navigate slow', { tab: { active: true }, loadMs: 5000, p: { action: 'navigate', url: 'https://example.com/slow', timeoutMs: 1000 } }],
  ['navigate expect', { tab: { active: true }, p: { action: 'navigate', url: 'https://example.com/a', expectUrl: '/a' } }],
  ['navigate expect closed', { tab: { active: true }, probe: { error: 'x' }, p: { action: 'navigate', url: 'https://example.com/a', expectText: 'x', timeoutMs: 1000 } }],
  ['navigate bad url', { tab: { active: true }, p: { action: 'navigate', url: 'ftp://x' }, expectDiff: 'calls' }],
  ['back history', { tab: { active: true }, historyOk: true, p: { action: 'back' } }],
  ['forward none', { tab: { active: true }, p: { action: 'forward' } }],
  ['reload', { tab: { active: true }, p: { action: 'reload', hard: true } }],
  ['paint pump', { tab: { active: false }, p: { action: 'paint', method: 'pump', ms: 120 } }],
  ['paint screencast', { tab: { active: false }, p: { action: 'paint', ms: 1e9 } }],
  ['activate refused', { tab: { active: false }, p: { action: 'activate' } }],
  ['activate', { tab: { active: false }, p: { action: 'activate', allowFocus: true } }],
  ['visible on/off', { tab: { active: false }, p: { action: 'visible', ms: 1000 }, then: { action: 'visible', ms: 0 } }],
  ['upload', { tab: { active: true }, upload: { selector: '#f', paths: ['/x/a.txt'], files: [{ name: 'a.txt', b64: '' }], expectText: 'Uploaded' } }],
  ['upload bad', { tab: { active: true }, upload: { paths: ['/x/a.txt'] } }],
  ['X click x only hidden', { tab: { active: false }, p: { action: 'click', x: 5, wait: 0 }, expectDiff: 'calls' }],
  ['X click xy hidden', { tab: { active: false }, p: { action: 'click', x: 5, y: 6, wait: 0 } }],
  ['X click xy hidden real', { tab: { active: false }, p: { action: 'click', x: 5, y: 6, real: true, wait: 0 } }],
  ['X unknown with bad x', { tab: { active: true }, p: { action: 'hover', x: -1 }, expectDiff: 'calls' }],
  ['X wait and bad url', { tab: { active: true }, p: { action: 'navigate', url: 'ftp://x', wait: 1e9 } }],
  ['X scroll ref hidden', { tab: { active: false }, p: { action: 'scroll', ref: 4, wait: 0 } }],
  ['X scroll xy visible', { tab: { active: true }, p: { action: 'scroll', x: 50, y: 60, deltaX: 0, deltaY: 0, wait: 0 } }],
  ['X scroll deltaY null', { tab: { active: true }, p: { action: 'scroll', deltaY: null, deltaX: null, wait: null } }],
  ['X key empty selector', { tab: { active: true }, p: { action: 'key', key: 'a', selector: '', wait: 0 } }],
  ['X type number text', { tab: { active: true }, p: { action: 'type', selector: '#a', text: 5, wait: 0 }, expectDiff: 'calls' }],
  ['X type empty text', { tab: { active: true }, p: { action: 'type', selector: '#a', text: '', wait: 0 } }],
  ['X type hidden clear', { tab: { active: false }, p: { action: 'type', selector: '#a', text: 'ab', clear: true, wait: 0 } }],
  ['X click selector and text', { tab: { active: true }, p: { action: 'click', selector: '#b', text: 'Save', wait: 0 } }],
  ['X click ref and selector', { tab: { active: true }, p: { action: 'click', selector: '#b', ref: 9, wait: 0 } }],
  ['X click alert then reload', { tab: { active: true }, dialogOnInput: 2, p: { action: 'click', selector: '#b', wait: 0 }, then: { action: 'reload' } }],
  ['X click alert then click', { tab: { active: true }, dialogOnInput: 2, p: { action: 'click', selector: '#b', wait: 0 }, then: { action: 'click', selector: '#b', wait: 0 } }],
  ['X type alert then type', { tab: { active: true }, dialogOnInput: 3, p: { action: 'type', text: 'ab', wait: 0 }, then: { action: 'type', text: 'c', wait: 0 } }],
  ['X click navigates none', { tab: { active: true }, navOnInput: 3, p: { action: 'click', selector: '#b', wait: 0, waitUntil: 'none' } }],
  ['X key navigates', { tab: { active: true }, navOnInput: 2, p: { action: 'key', key: 'Enter', wait: 0, expectUrl: 'next' } }],
  ['X key navigates slow', { tab: { active: true }, navOnInput: 2, loadMs: 9000, p: { action: 'key', key: 'Enter', wait: 0, timeoutMs: 2000 } }],
  ['X visible then click hidden', { tab: { active: false }, p: { action: 'visible', ms: 5000 }, then: { action: 'click', selector: '#b', wait: 0 } }],
  ['X upload ref', { tab: { active: true }, upload: { ref: 5, paths: ['/x/a.txt'], report: false } }],
  ['X upload tab closed', { tab: { active: true }, upload: { selector: '#f', paths: ['/x/a.txt'], timeoutMs: 1 } }],
  ['X navigate expect not met', { tab: { active: true }, probe: { text: false, selector: false, url: false }, p: { action: 'navigate', url: 'https://example.com/a', expectText: 'x', expectSelector: '#y', expectUrl: 'zz', timeoutMs: 1000 } }],
  ['X dialog prompt no dialog', { tab: { active: true }, p: { action: 'dialog', accept: true, text: 5 } }],
  ['X back none', { tab: { active: true }, p: { action: 'back' } }],
  ['X reload none', { tab: { active: true }, p: { action: 'reload', waitUntil: 'none' } }],
  ['X paint visible tab', { tab: { active: true }, p: { action: 'paint', ms: 0 } }],
  ['X click hidden default wait', { tab: { active: false }, p: { action: 'click', selector: '#b' } }],
  ['X action undefined', { tab: { active: true }, p: {}, expectDiff: 'calls' }],
];
const only = process.env.ONLY;
const out = {};
for (const [name, cfg] of SCENARIOS) {
  if (only && name !== only) continue;
  S = { ...cfg };
  const tabId = nextTab++;
  current = tabId;
  tabs.set(tabId, { active: cfg.tab.active, url: 'https://example.com/', title: 'Home' });
  log.length = 0;
  let r;
  const t0 = Date.now();
  try {
    r = cfg.upload ? await uploadReported(tabId, cfg.upload) : await doAction(cfg.tabId ?? tabId, cfg.p, native);
    if (cfg.then) r = [r, await doAction(tabId, cfg.then, native)];
  } catch (e) {
    r = { THREW: e.message };
  }
  const elapsed = Date.now() - t0;
  await new Promise(res => setTimeout(res, 50));
  out[name] = { elapsed, result: r, keys: r && typeof r === 'object' && !Array.isArray(r) ? Object.keys(r) : null, log: [...log], expectDiff: cfg.expectDiff || null };
}
process.stdout.write(JSON.stringify(out) + '\n', () => process.exit(0));
