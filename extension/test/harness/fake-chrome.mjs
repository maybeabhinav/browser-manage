// FakeChrome (architecture.md §4.1): a stateful chrome.* for component tests and extension goldens, no browser needed.
// - State: windows, tabs (url, title, status, active, discarded, groups), tab groups, storage.local/.session, debugger
//   attachments; tab loads finish loadMs after a navigation (on the virtual clock when one is installed).
// - Pages: a page function is answered by its name, whether it arrives as chrome.scripting.executeScript's func or as
//   a pageCall() expression in Runtime.evaluate (`(function name(...) {...})(args)`); a few raw expressions BASE
//   evaluates have names of their own (EXPRESSIONS). world.page overrides the defaults (DEFAULT_PAGE) per name.
// - CDP: Runtime.evaluate / callFunctionOn go to the page answers; other methods answer from world.cdp, else DEFAULT_CDP.
// - Answers are data, so a world is JSON (goldens store it): a plain value, or {$seq: [a, b, ...]} (one per call, the
//   last repeating), {$error: "text"} (the call rejects), {$hang: true} (never settles), {$byTab: {tabId: answer}},
//   {$merge: {...}} (the default answer with these fields over it), {$throw: "text"} (the page function throws).
//   A page answer keyed "name:sub" (domAction:focus) wins over "name" when the first argument's action is sub.
// - Reactions: world.onInput {"<n>": "dialog" | "navigate" | "close" | "hang"} for the nth Input.* command;
//   world.emitOn {"<CDP method>": [[event, params], ...]} fires debugger events after that command; a truthy historyGo
//   answer navigates the tab to world.historyTo.
// - hold(name) / release(name, n): calls to that API or CDP method wait until released, for interleaving tests.
// - log: every call as {api, args?, method?, fn?, mutating}; mutatingCalls() is what goldens compare.
// Usage: const fake = createFakeChrome(world).install(); ... then import the modules under test.
import { Buffer } from 'node:buffer';
import process from 'node:process';
import { setImmediate, setTimeout as nodeSetTimeout } from 'node:timers';
import { URL } from 'node:url';

// A 4x4 red JPEG: what a capture answers by default
export const TINY_JPEG = '/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAgGBgcGBQgHBwcJCQgKDBQNDAsLDBkSEw8UHRofHh0aHBwgJC4nICIsIxwcKDcpLDAxNDQ0Hyc5PTgyPC4zNDL/'
  + '2wBDAQkJCQwLDBgNDRgyIRwhMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjL/wAARCAAEAAQDASIAAhEBAxEB/8QA'
  + 'FQABAQAAAAAAAAAAAAAAAAAAAAf/xAAUEAEAAAAAAAAAAAAAAAAAAAAA/8QAFQEBAQAAAAAAAAAAAAAAAAAABgf/xAAUEQEAAAAAAAAAAAAAAAAAAAAA/9oA'
  + 'DAMBAAIRAxEAPwCdABFV/9k=';

export const FOREIGN_FRAME = 'Cannot access a chrome-extension:// URL of different extension';

// Raw expressions BASE evaluates that are not page functions: their answer names
export const EXPRESSIONS = [
  [/^document\.visibilityState$/, 'visibility'],
  [/^location\.hostname$/, 'hostname'],
  [/^\(\{ vis: document\.visibilityState/, 'viewportInfo'],
  [/^\(\{ width: innerWidth, height: innerHeight, dpr: devicePixelRatio, touch/, 'measure'],
  [/^new Promise\(r => \{ const c = new MessageChannel/, 'taskProbe'],
  [/^0$/, 'busyProbe'],
  [/^\(\(\) => \{\s*if \(window\.__bmVisible\) return 'already'/, 'spoof'],
];

// Page functions that only read the page; every other page function (and raw expression) counts as mutating
export const READ_ONLY_PAGE = new Set([
  'pageState', 'domSize', 'snapshotPage', 'pageText', 'waitProbe', 'linkTarget', 'describePoint', 'activeEditable', 'inEditor',
  'inputCount', 'uploadTarget', 'describeUploadTarget', 'visibility', 'hostname', 'viewportInfo', 'measure', 'taskProbe', 'busyProbe',
  'countForeignFrames',
]);

// Chrome API calls that change the browser (goldens compare these in order)
export const MUTATING_API = new Set([
  'tabs.create', 'tabs.update', 'tabs.remove', 'tabs.reload', 'tabs.group', 'tabs.ungroup', 'tabs.goBack', 'tabs.goForward',
  'windows.update', 'tabGroups.update', 'debugger.attach', 'debugger.detach', 'storage.local.set', 'storage.local.remove',
  'storage.session.set', 'runtime.reload',
]);
// CDP methods that change the page or the tab
export const MUTATING_CDP = /^(Input\.|Emulation\.|DOM\.setFileInputFiles$|Runtime\.terminateExecution$|Page\.(reload|navigate|handleJavaScriptDialog|startScreencast|stopScreencast|setWebLifecycleState|addScriptToEvaluateOnNewDocument|removeScriptToEvaluateOnNewDocument)$|Network\.(enable|disable)$|Log\.(enable|disable)$)/;

// Default page answers by name: (ctx) => value, ctx = { tab, args, fake }
export const DEFAULT_PAGE = {
  visibility: ({ tab }) => (tab.active ? 'visible' : 'hidden'),
  hostname: ({ tab }) => { try { return new URL(tab.url).hostname; } catch { return ''; } },
  viewportInfo: ({ tab }) => ({ vis: tab.active ? 'visible' : 'hidden', dpr: 1, iw: 1280, ih: 800 }),
  measure: () => ({ width: 1280, height: 800, dpr: 1, touch: false }),
  taskProbe: () => true,
  busyProbe: () => 0,
  spoof: () => 'on',
  unspoof: () => 'off',
  pageState: ({ tab }) => ({ url: tab.url, title: tab.title, dialogs: [], notes: [], target: null, focus: null, elements: 10, text: 100 }),
  domSize: () => [10, 100],
  selectorCenter: () => ({ x: 10.4, y: 20.6, onTop: true, top: 'button' }),
  focusForTyping: () => ({ found: true, focused: true, editable: true, active: 'input#a' }),
  domAction: ({ args }) => (args[0]?.action === 'focus' ? 'ok' : args[0]?.action === 'click' ? { ok: true, hit: 'button#b' } : 'ok'),
  describePoint: () => 'button "hit"',
  activeEditable: () => true,
  markEditor: () => true,
  inEditor: () => true,
  clearEditorMark: () => undefined,
  resetInputCounter: () => 0,
  inputCount: () => 3,
  markByText: ({ args }) => ({ selector: `[${args[1]}]`, matches: 1 }),
  unmarkText: () => undefined,
  historyGo: () => false,
  waitProbe: () => ({ selector: true, text: true }),
  snapshotPage: ({ tab, args }) => (args[0]?.mode === 'find'
    ? { url: tab.url, matches: 1, lines: ['button "Go" [ref=1]'] }
    : { url: tab.url, title: tab.title, scroll: { y: 0, height: 900, viewport: 900 }, nodes: 1, tree: 'button "Go" [ref=1]', chars: 19, truncated: false }),
  pageText: ({ tab }) => ({ url: tab.url, title: tab.title, source: 'main', chars: 5, offset: 0, returned: 5, more: 0, text: 'hello' }),
  linkTarget: ({ tab }) => ({ url: new URL('/file.txt', tab.url).href, tag: 'a' }),
  saveScroll: () => true,
  restoreScroll: () => true,
  cropBox: () => ({ x: 0, y: 0, width: 100, height: 50, sx: 0, sy: 0, inView: true }),
  uploadTarget: () => ({ $remote: 'upload-input' }),
  describeUploadTarget: () => ({ target: 'input#f' }),
  setInputFiles: () => 'ok',
  pageEval: () => ({ ok: true, s: '1', t: 'number' }),
  pageDownload: () => ({ status: 200, mime: 'text/plain', url: 'https://example.com/file.txt', disposition: null, bytes: 5, b64: 'aGVsbG8=' }),
  scriptEval: () => 2,
  callFunction: () => ({}),
};

// Default CDP answers by method (Runtime.evaluate and callFunctionOn are page answers)
export const DEFAULT_CDP = {
  'Page.captureScreenshot': () => ({ data: TINY_JPEG }),
  'Page.getLayoutMetrics': () => ({
    cssContentSize: { x: 0, y: 0, width: 1280, height: 2000 }, cssVisualViewport: { pageX: 0, pageY: 0, clientWidth: 1280, clientHeight: 800 },
  }),
  'Page.getNavigationHistory': () => ({ currentIndex: 0, entries: [] }),
  'Page.addScriptToEvaluateOnNewDocument': () => ({ identifier: '1' }),
  'Performance.getMetrics': () => ({ metrics: [{ name: 'JSHeapUsedSize', value: 52428800 }] }),
  'Network.getResponseBody': () => ({ body: 'hello', base64Encoded: false }),
};

const NOT_ATTACHED = tabId => `Debugger is not attached to the tab with id: ${tabId}.`;
const noTab = id => new Error(`No tab with id: ${id}.`);

function listeners() {
  const fns = [];
  return {
    fns,
    addListener: fn => { fns.push(fn); },
    removeListener: fn => { const i = fns.indexOf(fn); if (i >= 0) fns.splice(i, 1); },
    hasListener: fn => fns.includes(fn),
    fire: (...args) => fns.slice().map(fn => fn(...args)),
  };
}

const clone = v => (v === undefined ? undefined : JSON.parse(JSON.stringify(v)));

// The name a Runtime.evaluate expression answers to: a pageCall's function name, or a known raw expression's
export function expressionName(expression) {
  const m = /^\(?(?:async\s+)?function\s*([\w$]+)\s*\(/.exec(expression);
  if (m) return m[1];
  const raw = EXPRESSIONS.find(([re]) => re.test(expression));
  return raw ? raw[1] : null;
}

// A pageCall's arguments, parsed back (a positional `undefined` stays one)
export function expressionArgs(expression) {
  const m = /\}\)\((.*)\)$/s.exec(expression);
  if (!m || !m[1].trim()) return [];
  try { return JSON.parse(`[${m[1].replace(/(^|, )undefined(?=,|$)/g, '$1null')}]`); } catch { return null; }
}

export function createFakeChrome(world = {}) {
  const variant = world.debugger ?? 'present';
  const now = () => Date.now();
  const log = [];
  const holds = new Map(); // name -> { waiting: [resolve], open: bool }
  const counters = {};
  let inputs = 0, uuid = 0, nextTabId = 1000, nextGroupId = 500;
  const state = {
    windows: new Map((world.windows ?? [{ id: 1, focused: true }]).map(w => [w.id, { type: 'normal', state: 'normal', focused: false, ...w }])),
    tabs: new Map(),
    groups: new Map((world.groups ?? []).map(g => [g.id, { color: 'blue', title: '', collapsed: false, ...g }])),
    storage: { local: clone(world.storage?.local ?? {}), session: clone(world.storage?.session ?? {}) },
    attached: new Set(world.attached ?? []),
    otherDebugger: new Set(world.otherDebugger ?? []),
    dialogs: new Map(),
    reloaded: 0,
  };
  for (const [i, t] of (world.tabs ?? []).entries()) addTab({ index: i, ...t });

  function addTab(t) {
    const tab = {
      windowId: 1, url: '', title: '', active: false, status: 'complete', discarded: false, pinned: false, groupId: -1,
      autoDiscardable: true, lastAccessed: 0, ...t, loadingUntil: t.status === 'loading' ? now() + (world.loadMs ?? 500) : 0,
    };
    state.tabs.set(tab.id, tab);
    return tab;
  }
  // The tab as chrome.tabs.get answers it (status 'loading' until its load time passed)
  const view = t => {
    const { loadingUntil, ...rest } = t;
    const status = t.status === 'unloaded' ? 'unloaded' : now() < loadingUntil ? 'loading' : 'complete';
    return { ...rest, status };
  };

  const record = entry => { log.push(entry); return entry; };
  const mutatingFn = name => !READ_ONLY_PAGE.has(name);

  // A scripted answer resolved for one call
  function answer(spec, key, ctx, fallback) {
    let s = spec;
    if (s && typeof s === 'object' && !Array.isArray(s) && '$byTab' in s) s = s.$byTab[ctx?.tab?.id] ?? s.$byTab.default;
    if (s && typeof s === 'object' && !Array.isArray(s) && '$seq' in s) {
      const n = counters[key] = (counters[key] ?? 0) + 1;
      s = s.$seq[Math.min(n, s.$seq.length) - 1];
    }
    if (s === undefined) return fallback ? fallback(ctx) : undefined;
    if (s && typeof s === 'object' && !Array.isArray(s) && '$merge' in s) return { ...(fallback ? fallback(ctx) : {}), ...s.$merge };
    return s;
  }
  // Settle a scripted answer: $error rejects, $hang never settles
  function settle(value) {
    if (value && typeof value === 'object' && !Array.isArray(value)) {
      if ('$error' in value) return Promise.reject(new Error(value.$error));
      if ('$hang' in value) return new Promise(() => {});
    }
    return Promise.resolve(clone(value));
  }
  // Run an API call through holds and scripted errors
  async function gate(name, fn) {
    const h = holds.get(name);
    if (h && !h.open) await new Promise(r => h.waiting.push(r));
    const err = answer(world.errors?.[name], `err:${name}`, null);
    if (typeof err === 'string') throw new Error(err);
    return fn();
  }

  function pageAnswer(name, tab, args) {
    const sub = typeof args?.[0]?.action === 'string' ? `${name}:${args[0].action}` : null;
    const keyName = sub && world.page && sub in world.page ? sub : name;
    const key = `page:${keyName}`;
    const spec = world.page?.[keyName];
    const ctx = { tab: view(tab), args: args ?? [], fake };
    const v = answer(spec, key, ctx, c => (DEFAULT_PAGE[name] ? DEFAULT_PAGE[name](c) : undefined));
    return v;
  }

  const getTab = id => {
    const t = state.tabs.get(id);
    if (!t) throw noTab(id);
    return t;
  };

  function navigate(tabId, url) {
    const t = state.tabs.get(tabId);
    if (!t) return;
    t.url = url;
    t.title = `T ${url}`;
    t.status = 'complete';
    t.loadingUntil = now() + (world.loadMs ?? 500);
    events.tabsUpdated.fire(tabId, { status: 'loading', url }, view(t));
  }

  function openDialog(tabId, type = 'alert', message = 'Sure?') {
    state.dialogs.set(tabId, { type, message });
    events.debuggerEvent.fire({ tabId }, 'Page.javascriptDialogOpening', { type, message, url: state.tabs.get(tabId)?.url });
  }

  const events = {
    tabsCreated: listeners(), tabsUpdated: listeners(), tabsRemoved: listeners(), tabsActivated: listeners(), tabsReplaced: listeners(),
    debuggerEvent: listeners(), debuggerDetach: listeners(), runtimeMessage: listeners(), alarms: listeners(), storageChanged: listeners(),
  };

  // ---------- debugger ----------
  async function cdp(tabId, method, params = {}) {
    if (!state.attached.has(tabId)) throw new Error(NOT_ATTACHED(tabId));
    const tab = getTab(tabId);
    const entry = { api: 'debugger.sendCommand', method, mutating: MUTATING_CDP.test(method) };
    if (method === 'Runtime.evaluate') {
      const name = expressionName(params.expression) ?? 'scriptEval';
      Object.assign(entry, { fn: name, args: expressionArgs(params.expression), mutating: mutatingFn(name) });
      record(entry);
      return gate(method, () => evaluate(tab, name, entry.args, params));
    }
    if (method === 'Runtime.callFunctionOn') {
      const name = expressionName(params.functionDeclaration) ?? 'callFunction';
      Object.assign(entry, { fn: name, args: (params.arguments ?? []).map(a => a.value), mutating: mutatingFn(name) });
      record(entry);
      return gate(method, async () => ({ result: { type: 'object', value: clone(pageAnswer(name, tab, entry.args)) } }));
    }
    if (method.startsWith('Input.')) entry.params = params;
    if (method === 'Emulation.setDeviceMetricsOverride' || method === 'DOM.setFileInputFiles' || method === 'Page.reload') entry.params = params;
    record(entry);
    return gate(method, () => after(tabId, method, () => {
      if (method.startsWith('Input.')) return input(tabId);
      if (method === 'Page.handleJavaScriptDialog') {
        if (!state.dialogs.has(tabId)) return Promise.reject(new Error('No dialog is showing'));
        state.dialogs.delete(tabId);
        events.debuggerEvent.fire({ tabId }, 'Page.javascriptDialogClosed', { result: !!params.accept });
        return {};
      }
      if (method === 'Page.reload') { navigate(tabId, tab.url); return {}; }
      return settle(answer(world.cdp?.[method], `cdp:${method}`, { tab: view(tab), params, fake }, c => DEFAULT_CDP[method]?.(c) ?? {}));
    }));
  }

  // A command's answer, then the debugger events world.emitOn has for it
  async function after(tabId, method, run) {
    const out = await run();
    for (const [event, params] of world.emitOn?.[method] ?? []) events.debuggerEvent.fire({ tabId }, event, clone(params));
    return out;
  }

  function evaluate(tab, name, args, params) {
    const v = pageAnswer(name, tab, args);
    if (v && typeof v === 'object' && !Array.isArray(v) && '$throw' in v) {
      return { result: {}, exceptionDetails: { text: 'Uncaught', exception: { description: v.$throw } } };
    }
    if (v && typeof v === 'object' && !Array.isArray(v) && ('$error' in v || '$hang' in v)) return settle(v);
    if (v && typeof v === 'object' && !Array.isArray(v) && '$remote' in v) return { result: { type: 'object', objectId: v.$remote } };
    if (v && typeof v === 'object' && !Array.isArray(v) && '$unserializable' in v) {
      return { result: { type: 'number', unserializableValue: v.$unserializable } };
    }
    if (params.returnByValue === false && v && typeof v === 'object') return { result: { type: 'object', objectId: `obj-${name}` } };
    if (typeof v === 'string' && params.returnByValue === false) return { result: { type: 'string', value: v } };
    return { result: { type: v === null ? 'object' : typeof v, value: clone(v) } };
  }

  function input(tabId) {
    inputs += 1;
    const effect = world.onInput?.[String(inputs)];
    if (effect === 'dialog') { openDialog(tabId); return new Promise(() => {}); }
    if (effect === 'hang') return new Promise(() => {});
    if (effect === 'navigate') navigate(tabId, world.navigateTo ?? 'https://example.com/next');
    if (effect === 'close') removeTab(tabId);
    return {};
  }

  function removeTab(id) {
    if (!state.tabs.delete(id)) return;
    if (state.attached.delete(id)) events.debuggerDetach.fire({ tabId: id }, 'target_closed');
    events.tabsRemoved.fire(id, { windowId: 1, isWindowClosing: false });
  }

  const debuggerApi = {
    attach: async ({ tabId }) => {
      record({ api: 'debugger.attach', args: [tabId], mutating: true });
      return gate('debugger.attach', () => {
        if (variant === 'foreign') throw new Error(FOREIGN_FRAME);
        if (!state.tabs.has(tabId)) throw new Error(`No tab with given id ${tabId}.`);
        if (state.otherDebugger.has(tabId) || state.attached.has(tabId)) {
          throw new Error(`Another debugger is already attached to the tab with id: ${tabId}.`);
        }
        state.attached.add(tabId);
        return undefined;
      });
    },
    detach: async ({ tabId }) => {
      record({ api: 'debugger.detach', args: [tabId], mutating: true });
      return gate('debugger.detach', () => {
        if (!state.attached.delete(tabId)) throw new Error(NOT_ATTACHED(tabId));
        state.dialogs.delete(tabId);
      });
    },
    sendCommand: ({ tabId }, method, params) => cdp(tabId, method, params),
    getTargets: async () => [...state.tabs.values()].map(t => ({ tabId: t.id, attached: state.attached.has(t.id), type: 'page', url: t.url })),
    onEvent: events.debuggerEvent,
    onDetach: events.debuggerDetach,
  };

  // ---------- tabs, windows, groups ----------
  const call = (api, args, fn) => {
    record({ api, args: clone(args), mutating: MUTATING_API.has(api) });
    return gate(api, fn);
  };

  const matches = (t, q) => Object.entries(q).every(([k, v]) => {
    if (k === 'currentWindow' || k === 'lastFocusedWindow') return state.windows.get(t.windowId)?.focused === v;
    if (k === 'url') return [].concat(v).some(u => t.url === u);
    return t[k] === v;
  });

  const tabsApi = {
    get: id => call('tabs.get', [id], async () => view(getTab(id))),
    query: (q = {}) => call('tabs.query', [q], async () => [...state.tabs.values()].filter(t => matches(view(t), q)).map(view)),
    create: props => call('tabs.create', [props], async () => {
      const t = addTab({ id: nextTabId++, windowId: props.windowId ?? 1, url: props.url ?? '', title: '', active: !!props.active,
        status: 'loading', openerTabId: props.openerTabId });
      events.tabsCreated.fire(view(t));
      return view(t);
    }),
    update: (id, props) => call('tabs.update', [id, props], async () => {
      const t = getTab(id);
      if (props.active) for (const o of state.tabs.values()) if (o.windowId === t.windowId) o.active = o.id === id;
      if ('autoDiscardable' in props) t.autoDiscardable = props.autoDiscardable;
      if (props.url) navigate(id, props.url);
      return view(t);
    }),
    remove: ids => call('tabs.remove', [ids], async () => {
      for (const id of [].concat(ids)) { if (!state.tabs.has(id)) throw noTab(id); }
      for (const id of [].concat(ids)) removeTab(id);
    }),
    reload: (id, props) => call('tabs.reload', props ? [id, props] : [id], async () => {
      const t = getTab(id);
      t.discarded = false;
      t.status = 'complete';
      navigate(id, t.url);
    }),
    goBack: id => call('tabs.goBack', [id], async () => {
      getTab(id);
      throw new Error(world.historyError ?? 'Cannot find a next page in history.');
    }),
    goForward: id => call('tabs.goForward', [id], async () => {
      getTab(id);
      throw new Error(world.historyError ?? 'Cannot find a next page in history.');
    }),
    group: ({ tabIds, groupId, createProperties }) => call('tabs.group', [{ tabIds, groupId, createProperties }], async () => {
      const ids = [].concat(tabIds);
      for (const id of ids) getTab(id);
      let gid = groupId;
      if (gid == null) {
        gid = nextGroupId++;
        state.groups.set(gid, { id: gid, title: '', color: 'grey', collapsed: false, windowId: createProperties?.windowId ?? getTab(ids[0]).windowId });
      } else if (!state.groups.has(gid)) throw new Error(`No group with id: ${gid}.`);
      for (const id of ids) getTab(id).groupId = gid;
      return gid;
    }),
    ungroup: ids => call('tabs.ungroup', [ids], async () => { for (const id of [].concat(ids)) getTab(id).groupId = -1; }),
    captureVisibleTab: (windowId, opts) => call('tabs.captureVisibleTab', [windowId, opts], async () => `data:image/jpeg;base64,${TINY_JPEG}`),
    // Only the Firefox family has it: world.captureTab, a function (tabId, opts) => data: URL (it may throw)
    ...(world.captureTab ? { captureTab: (id, opts) => call('tabs.captureTab', [id, opts], async () => world.captureTab(id, opts)) } : {}),
    onCreated: events.tabsCreated, onUpdated: events.tabsUpdated, onRemoved: events.tabsRemoved, onActivated: events.tabsActivated,
    onReplaced: events.tabsReplaced,
  };

  const windowsApi = {
    get: id => call('windows.get', [id], async () => {
      const w = state.windows.get(id);
      if (!w) throw new Error(`No window with id: ${id}.`);
      return clone(w);
    }),
    getAll: (q = {}) => call('windows.getAll', [q], async () => [...state.windows.values()]
      .filter(w => !q.windowTypes || q.windowTypes.includes(w.type)).map(clone)),
    update: (id, props) => call('windows.update', [id, props], async () => {
      const w = state.windows.get(id);
      if (!w) throw new Error(`No window with id: ${id}.`);
      if (props.focused) for (const o of state.windows.values()) o.focused = o.id === id;
      return clone(w);
    }),
  };

  const tabGroupsApi = {
    query: (q = {}) => call('tabGroups.query', [q], async () => [...state.groups.values()]
      .filter(g => Object.entries(q).every(([k, v]) => g[k] === v)).map(clone)),
    get: id => call('tabGroups.get', [id], async () => {
      const g = state.groups.get(id);
      if (!g) throw new Error(`No group with id: ${id}.`);
      return clone(g);
    }),
    update: (id, props) => call('tabGroups.update', [id, props], async () => {
      const g = state.groups.get(id);
      if (!g) throw new Error(`No group with id: ${id}.`);
      Object.assign(g, props);
      return clone(g);
    }),
  };

  // ---------- storage ----------
  function area(name) {
    const data = state.storage[name];
    const pick = keys => {
      if (keys == null) return clone(data);
      if (typeof keys === 'string') return keys in data ? { [keys]: clone(data[keys]) } : {};
      if (Array.isArray(keys)) return Object.fromEntries(keys.filter(k => k in data).map(k => [k, clone(data[k])]));
      return Object.fromEntries(Object.entries(keys).map(([k, d]) => [k, k in data ? clone(data[k]) : d]));
    };
    return {
      get: keys => call(`storage.${name}.get`, [keys ?? null], async () => pick(keys)),
      set: items => call(`storage.${name}.set`, [Object.keys(items)], async () => {
        const changes = {};
        for (const [k, v] of Object.entries(clone(items))) { changes[k] = { oldValue: data[k], newValue: v }; data[k] = v; }
        events.storageChanged.fire(changes, name);
      }),
      remove: keys => call(`storage.${name}.remove`, [[].concat(keys)], async () => { for (const k of [].concat(keys)) delete data[k]; }),
    };
  }

  // ---------- scripting ----------
  const scriptingApi = {
    executeScript: ({ target, world: w = 'ISOLATED', func, args, injectImmediately }) => {
      const name = func?.name || 'anonymous';
      record({ api: 'scripting.executeScript', fn: name, world: w, args: clone(args ?? []), allFrames: !!target.allFrames,
        ...(injectImmediately && { injectImmediately }), mutating: mutatingFn(name) });
      return gate('scripting.executeScript', async () => {
        const tab = getTab(target.tabId);
        const refusal = answer(world.scriptingError, 'scripting', null);
        if (typeof refusal === 'string') throw new Error(refusal);
        const v = pageAnswer(name, tab, args);
        if (v && typeof v === 'object' && !Array.isArray(v) && '$throw' in v) throw new Error(v.$throw);
        if (v && typeof v === 'object' && !Array.isArray(v) && ('$error' in v || '$hang' in v)) return settle(v);
        if (name === 'historyGo' && v) navigate(target.tabId, world.historyTo ?? 'https://example.com/prev');
        return [{ frameId: 0, result: clone(v) }];
      });
    },
  };

  // ---------- runtime, alarms ----------
  const port = {
    name: 'native', messages: [], onMessage: listeners(), onDisconnect: listeners(),
    postMessage: msg => { record({ api: 'port.postMessage', args: [msg?.action ?? (msg?.id != null ? 'reply' : null)], mutating: false }); port.messages.push(clone(msg)); },
    disconnect: () => {},
  };
  const runtimeApi = {
    id: 'fakeextensionid', lastError: undefined,
    connectNative: name => { record({ api: 'runtime.connectNative', args: [name], mutating: false }); return port; },
    onMessage: events.runtimeMessage,
    sendMessage: async () => undefined,
    reload: () => { record({ api: 'runtime.reload', mutating: true }); state.reloaded += 1; },
    getURL: p => `chrome-extension://fakeextensionid${p}`,
    getManifest: () => ({ version: world.version ?? '3.5.0' }),
  };
  const alarmsApi = {
    create: name => { record({ api: 'alarms.create', args: [name], mutating: false }); },
    onAlarm: events.alarms,
  };

  const chrome = {
    tabs: tabsApi, windows: windowsApi, tabGroups: tabGroupsApi, scripting: scriptingApi, runtime: runtimeApi, alarms: alarmsApi,
    storage: { local: area('local'), session: area('session'), onChanged: events.storageChanged },
    ...(variant === 'none' ? {} : { debugger: debuggerApi }),
  };

  const fake = {
    chrome, state, log, events, port,
    // Make this fake globalThis.chrome, with deterministic UUIDs and a fetch that never reaches the network
    install() {
      globalThis.chrome = chrome;
      const crypto = globalThis.crypto;
      // Counted, and different in the first 8 characters too (marks use those)
      crypto.randomUUID = () => { uuid += 1; return `${String(uuid).padStart(8, '0')}-0000-4000-8000-${String(uuid).padStart(12, '0')}`; };
      globalThis.fetch = async url => {
        record({ api: 'fetch', args: [String(url)], mutating: false });
        const r = world.fetch?.[String(url)];
        if (!r) throw new TypeError('fetch failed');
        const body = Buffer.from(r.b64 ?? '', 'base64');
        return {
          status: r.status ?? 200, url: r.url ?? String(url), headers: { get: h => r.headers?.[h.toLowerCase()] ?? null },
          text: async () => body.toString('utf8'), arrayBuffer: async () => body.buffer.slice(body.byteOffset, body.byteOffset + body.length),
        };
      };
      return fake;
    },
    hold(name) { holds.set(name, { waiting: [], open: false }); },
    release(name, n = Infinity) {
      const h = holds.get(name);
      if (!h) return 0;
      const go = h.waiting.splice(0, n);
      if (!h.waiting.length && n === Infinity) h.open = true;
      go.forEach(r => r());
      return go.length;
    },
    held: name => holds.get(name)?.waiting.length ?? 0,
    clearLog() { log.length = 0; },
    mutatingCalls: () => log.filter(e => e.mutating).map(stripFlags),
    navigate, openDialog, removeTab,
    addTab: t => view(addTab(t)),
    tab: id => (state.tabs.has(id) ? view(state.tabs.get(id)) : null),
    cdpEvent: (tabId, method, params) => events.debuggerEvent.fire({ tabId }, method, params),
    inputs: () => inputs,
  };
  return fake;
}

const stripFlags = ({ mutating, ...e }) => e;

// Let pending promise chains run: n macrotask turns (real ones, also under the virtual clock)
export function flush(n = 5) {
  let p = Promise.resolve();
  for (let i = 0; i < n; i++) p = p.then(() => new Promise(r => setImmediate(r)));
  return p;
}

// Keep node's real timer reachable for harness code that must not use the virtual clock
export const realSetTimeout = nodeSetTimeout;
export const hasDebuggerApi = fake => !!fake.chrome.debugger;
export const nodeVersion = process.version;
