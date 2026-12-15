// Run: node extension/test/unit/popup.test.mjs
// The popup's modules in node (architecture.md §2.1 popup/, §3.5): api.js's contract, found through its exports (a failure reply
// throws, a good one doesn't), PU1 for views.js's `html` tag (interpolated strings escaped), PU4 (two allowlist edits
// at once both land: api.updateAllowlist is one read-modify-write at a time), PV2 (importing the modules and using the
// api reaches no network API: fetch, XHR, WebSocket, EventSource, sendBeacon and Image are fakes that record), and PV1:
// no URL literal in extension/{src,page-src,popup} or mcp-server/browser_manage outside the allowlist (comments,
// docs.google.com paths used on the open tab, names reserved for examples and tests).
// The Chrome half (the popup rendered, its requests watched) is test/chrome/popup.test.mjs.
import assert from 'node:assert';
import console from 'node:console';
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import process from 'node:process';
import { setImmediate } from 'node:timers';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, '../../..');
const POPUP = join(ROOT, 'extension/popup');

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

// --- PV2: every network API is a recording fake before any popup module loads ---
const net = [];
const recorder = kind => function (u) { net.push(`${kind} ${String(u?.url ?? u)}`); throw new Error(`${kind}: no network in popup tests`); };
globalThis.fetch = async u => recorder('fetch')(u);
globalThis.XMLHttpRequest = recorder('XMLHttpRequest');
globalThis.WebSocket = recorder('WebSocket');
globalThis.EventSource = recorder('EventSource');
globalThis.Image = recorder('Image');
globalThis.navigator ??= {};
try { globalThis.navigator.sendBeacon = recorder('sendBeacon'); } catch {}

// chrome.runtime.sendMessage answers with `reply` (a promise, or through a callback when given one)
const sent = [];
let reply = null;
globalThis.chrome = {
  runtime: {
    id: 'bmpopuptest', lastError: undefined, getURL: p => `chrome-extension://bmpopuptest${p}`, onMessage: { addListener() {}, removeListener() {} },
    sendMessage: (msg, cb) => {
      sent.push(JSON.parse(JSON.stringify(msg)));
      const v = JSON.parse(JSON.stringify(reply));
      if (typeof cb === 'function') { Promise.resolve().then(() => cb(v)); return undefined; }
      return Promise.resolve(v);
    },
  },
  storage: { local: { get: async () => ({}), set: async () => {}, remove: async () => {} }, onChanged: { addListener() {}, removeListener() {} } },
};

const modules = {};
await check('popup/: the modules main.js builds on (api.js, state.js, views.js) load in node without a DOM', async () => {
  assert(existsSync(POPUP), 'no extension/popup');
  for (const f of ['api.js', 'state.js', 'views.js', 'main.js']) assert(existsSync(join(POPUP, f)), `no popup/${f}`);
  for (const f of readdirSync(POPUP).filter(f => f.endsWith('.js') && f !== 'main.js')) modules[f] = await import(pathToFileURL(join(POPUP, f)).href);
});

// api.js's exported functions that send a message for an action: tried as (action, payload) and as ({ action })
async function sendingExports() {
  const out = [];
  for (const [name, fn] of Object.entries(modules['api.js'] ?? {})) {
    if (typeof fn !== 'function') continue;
    for (const args of [['getTabs', {}], [{ action: 'getTabs' }]]) {
      const before = sent.length;
      reply = [];
      try { await fn(...args); } catch {}
      if (sent.length > before && sent.at(-1).action === 'getTabs') { out.push({ name, fn, args }); break; }
    }
  }
  return out;
}
await check('api.js: a failure reply ({error}) throws with its text; a good reply does not', async () => {
  const senders = await sendingExports();
  assert(senders.length > 0, 'no export of api.js sends an action through chrome.runtime.sendMessage');
  for (const { name, fn, args } of senders) {
    reply = { error: 'the worker is gone' };
    await assert.rejects(Promise.resolve().then(() => fn(...args)), /the worker is gone/, `${name}(${JSON.stringify(args)}) did not throw on a failure reply`);
    reply = [{ id: 7, title: 'ok' }];
    await fn(...args);
  }
});

await check('[PF1] [R7-S-4] the profile badge names the browser by core/urls.js browserName (Edg/ → Edge, else Chrome)',
  () => {
  const { profileBadge } = modules['views.js'] ?? {};
  assert.strictEqual(typeof profileBadge, 'function', 'views.js exports no profileBadge');
  assert.deepStrictEqual([profileBadge('Mozilla/5.0 Chrome/131.0 Safari/537.36 Edg/131.0', 'p1'),
    profileBadge('Mozilla/5.0 Chrome/131.0 Safari/537.36', null)], ['Edge · p1', 'Chrome · unknown']);
});

await check('[PU1] views.js\'s html tag (the renderers\' one way to markup) escapes every interpolated string (&, <, >, ", \')', async () => {
  const tags = Object.entries(modules).flatMap(([f, m]) => (typeof m.html === 'function' ? [[f, m.html]] : []));
  assert(tags.some(([f]) => f === 'views.js'), 'views.js exports no html tag (architecture.md §2.1: pure renderers through an escaping html tag)');
  for (const [f, html] of tags) {
    const hostile = '"><img src=x onerror=\'alert(1)\'>&';
    const out = String(html`<b title="${hostile}">${hostile}</b>`);
    assert(!out.includes('<img') && !/[^&]"><|onerror='/.test(out.replace(/^<b title="/, '')), `${f} html left markup: ${out}`);
    assert(out.startsWith('<b title="') && out.endsWith('</b>'), `${f} html escaped its own markup: ${out}`);
    for (const c of ['&lt;img', '&gt;', '&amp;']) assert(out.includes(c), `${f} html: no ${c} in ${out}`);
  }
});

// storage.local's answer for keys (null, a name, a list of names, or { name: default })
const pickKeys = (data, keys) => {
  if (keys == null) return { ...data };
  if (typeof keys === 'string') return keys in data ? { [keys]: data[keys] } : {};
  if (Array.isArray(keys)) return Object.fromEntries(keys.filter(k => k in data).map(k => [k, data[k]]));
  return Object.fromEntries(Object.entries(keys).map(([k, d]) => [k, k in data ? data[k] : d]));
};
await check('[PU4] two allowlist edits at once both land: the popup\'s writes to scriptAllowlist are one read-modify-write at a time', async () => {
  const { updateAllowlist } = modules['api.js'] ?? {};
  assert.strictEqual(typeof updateAllowlist, 'function', 'api.js exports no updateAllowlist(fn), the allowlist\'s one writer');
  let stored = { scriptAllowlist: ['github.com'] };
  const local = globalThis.chrome.storage.local;
  const { get, set } = local;
  // Each read sees storage as it is when made and answers a macrotask later: two unqueued updates would both read
  // ['github.com'], and the second write would drop the first's edit
  local.get = (keys, cb) => {
    const v = JSON.parse(JSON.stringify(pickKeys(stored, keys)));
    return new Promise(r => setImmediate(() => { cb?.(v); r(v); }));
  };
  local.set = async (items, cb) => { stored = { ...stored, ...JSON.parse(JSON.stringify(items)) }; cb?.(); };
  try {
    await Promise.all([updateAllowlist(l => [...l, 'a.example']), updateAllowlist(l => [...l, 'b.example'])]);
  } finally {
    Object.assign(local, { get, set });
  }
  assert.deepStrictEqual([...stored.scriptAllowlist].sort(), ['a.example', 'b.example', 'github.com']);
});

await check('[PV2] loading the popup modules and using the api reached no network API', () => {
  assert.deepStrictEqual(net, []);
});

// --- PV1 ---
// A URL with a host: http(s), ws(s) or ftp followed by a host name, an IP or a ${...} (a host built at run time)
const URL_RE = /\b(?:https?|wss?|ftp):\/\/(\$\{|[A-Za-z0-9.-]+)/g;
// Hosts a literal may name: the Sheets paths used on the open tab, github.com (the server's gh PR lookups, check_prs:
// architecture.md §3.5), and names reserved for docs and tests (RFC 2606/6761)
const allowedHost = h => h === 'docs.google.com' || h === 'github.com' || /^(?:[\w-]+\.)*example\.(?:com|net|org)$|\.(?:test|example|invalid|localhost)$|^localhost$/i.test(h);
// The text of a line that is code: comment-only lines and trailing comments dropped (a docs link may sit there)
function codeOf(line, py) {
  const t = line.trimStart();
  if (py ? t.startsWith('#') : /^(\/\/|\/\*|\*)/.test(t)) return '';
  const marker = py ? / #/ : /(^|[^:])\/\/ /;
  const m = marker.exec(line);
  return m ? line.slice(0, m.index) : line;
}
function* sourceFiles(dir) {
  if (!existsSync(dir)) return;
  for (const e of readdirSync(dir)) {
    const p = join(dir, e);
    if (statSync(p).isDirectory()) { if (e !== 'node_modules' && e !== '__pycache__') yield* sourceFiles(p); } else if (/\.(m?js|html|py)$/.test(e)) yield p;
  }
}
await check('[PV1] no URL literal in extension/{src,page-src,popup} or mcp-server/browser_manage outside the allowlist', () => {
  const dirs = ['extension/src', 'extension/page-src', 'extension/popup', 'mcp-server/browser_manage'].map(d => join(ROOT, d));
  const bad = [];
  let scanned = 0;
  for (const d of dirs) {
    for (const file of sourceFiles(d)) {
      scanned++;
      const py = file.endsWith('.py');
      readFileSync(file, 'utf8').split('\n').forEach((line, i) => {
        for (const m of codeOf(line, py).matchAll(URL_RE)) {
          if (m[1] !== '${' && allowedHost(m[1].replace(/\.$/, ''))) continue;
          bad.push(`${relative(ROOT, file)}:${i + 1}: ${line.trim().slice(0, 140)}`);
        }
      });
    }
  }
  assert(scanned > 0, 'no source files scanned');
  assert.deepStrictEqual(bad, []);
});

// --- BASE's popup.test.mjs (preview.js) on the renderers: favicons, escapeHtml, getDomain (now views.js hostOf) ---
const HOSTILE = '"><img src=x onerror=alert(1)>';
await check('[PU2] a row\'s favicon is the browser\'s cached icon through the extension\'s own _favicon URL (page URL encoded, '
  + 'then escaped), none for a browser page; no request to a site or a favicon service', () => {
  const { createState } = modules['state.js'];
  const { tabList } = modules['views.js'];
  const state = createState();
  state.tabs = [
    { id: 1, title: HOSTILE, url: 'https://evil.example/"><script>', groupId: -1, groupInfo: null },
    { id: 2, title: 'Docs', url: 'https://docs.example/a', groupId: 9, groupInfo: { title: '<b>grp</b>', color: 'red' } },
    { id: 3, title: 'Docs again', url: 'https://docs.example/a', groupId: -1, groupInfo: null },
    { id: 4, title: 'New tab', url: 'edge://newtab/', groupId: -1, groupInfo: null },
  ];
  const list = String(tabList(state, { now: 0, faviconBase: modules['api.js'].faviconBase() }));
  assert(!/google\.com|s2\/favicons/.test(list), 'tab hosts sent to a favicon service');
  const icon = u => `chrome-extension://bmpopuptest/_favicon/?pageUrl=${encodeURIComponent(u)}&amp;size=16`;
  assert.deepStrictEqual([...list.matchAll(/<img class="favicon" src="([^"]*)">/g)].map(m => m[1]),
    [icon('https://evil.example/"><script>'), icon('https://docs.example/a'), icon('https://docs.example/a')]);
  assert.strictEqual((list.match(/<span class="favicon"><\/span>/g) || []).length, 1);
  assert.strictEqual((list.match(/class="tab-item"/g) || []).length, 4);
});

await check('[PU1] escapeHtml as BASE: every character that could end an attribute or open a tag; \'\' for empty or missing', () => {
  const { escapeHtml } = modules['views.js'];
  assert.strictEqual(escapeHtml(HOSTILE), '&quot;&gt;&lt;img src=x onerror=alert(1)&gt;');
  assert.strictEqual(escapeHtml('a & b'), 'a &amp; b');
  assert.strictEqual(escapeHtml(''), '');
  assert.strictEqual(escapeHtml(undefined), '');
});

await check('views.js: hostOf (BASE\'s getDomain) is a URL\'s host name, the text itself when it is no URL, \'\' when missing', () => {
  const { hostOf } = modules['views.js'];
  assert.strictEqual(hostOf('https://www.a.example:8080/x?y'), 'www.a.example');
  assert.strictEqual(hostOf('not a url'), 'not a url');
  assert.strictEqual(hostOf(undefined), '');
});

if (failures.length) {
  console.log(`popup.test (unit): ${failures.length} check(s) failed`);
  process.exit(1);
}
console.log('popup.test (unit) OK');
process.exit(0);
