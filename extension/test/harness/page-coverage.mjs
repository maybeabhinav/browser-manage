// page-coverage (TP-T2, spec §4.6): how much of page-src the headless-Chrome tests run, from V8's precise coverage in
// the pages themselves (page.js's functions run inside tabs, where node's coverage can't see them). Report only.
// - startPageCoverage(wsUrl, outFile) (chrome-bridge.mjs's launchChrome, when BM_PAGE_COVERAGE names a dir): a helper
//   process of its own attaches to every page target of that Chrome (open now or later) and starts
//   Profiler.startPreciseCoverage (block counts), and folds what ran into its totals: before each navigation a test
//   makes through the bridge (a document's coverage is lost with it), every TAKE_EVERY_MS, and at the end. The
//   pre-navigation takes go over HTTP to the helper's `url` (takeAt), so a test's child processes on the same Chrome
//   (parity.test's) ask the same helper: the bridge passes the url on in BM_PAGE_COVERAGE_TAKE. One helper per Chrome:
//   a second CDP client stopping its coverage would stop it for every client of that page. flush() is synchronous, so
//   the bridge's close() can call it before killing Chrome: it signals the helper (SIGUSR2), which takes the coverage of
//   every page, keeps what falls inside a page function (gen/page.js's exports and page-src/server's, found by name),
//   and writes outFile.
// - node extension/test/harness/page-coverage.mjs report DIR (scripts/test.sh chrome, PAGE_COVERAGE=1): merges every
//   file in DIR and prints, per page function, the bytes of its source that ran, and per page-src file the top-level
//   functions that ran at least once.
import console from 'node:console';
import { spawn } from 'node:child_process';
import { existsSync, readFileSync, readdirSync, renameSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import { dirname, join, relative } from 'node:path';
import process from 'node:process';
import { fileURLToPath, pathToFileURL } from 'node:url';

const SELF = fileURLToPath(import.meta.url);
const ROOT = join(dirname(SELF), '..', '..', '..');
const PAGE_SRC = join(ROOT, 'extension', 'page-src');
const PAGE_JS = join(ROOT, 'extension', 'src', 'gen', 'page.js');
// Ceilings only: the helper attaching to Chrome, and the take + write at the end
const READY_MS = 15000, FLUSH_MS = 10000, POLL_MS = 50, PARENT_POLL_MS = 2000;
// How often the helper takes the pages' coverage on its own (a page navigating by itself loses what ran before)
const TAKE_EVERY_MS = 1000;
// A take never holds a test up: a page mid-navigation answers takePreciseCoverage only once it loads, so a take that
// isn't back in TAKE_MS is given up (coverage is report-only; that page's counts since the last take are lost)
const TAKE_MS = 2000;

// ---------- the test process's side ----------

/** p, or a rejection once ms pass first */
const within = (p, ms) => Promise.race([p, new Promise((_, rej) => { setTimeout(() => rej(new Error(`no answer in ${ms}ms`)), ms); })]);

// Have the helper at url fold what ran so far into its totals (before a navigation: a page's coverage is lost with its
// document); resolves once it has, or after TAKE_MS, or at once when the helper is gone (coverage is report-only)
export const takeAt = url => globalThis.fetch(url, { signal: AbortSignal.timeout(TAKE_MS) }).then(r => r.text())
  .catch(() => {}); // swallow: a take never fails or holds up a test

// Start the helper on Chrome's DevTools endpoint; resolves once it has attached to the pages open now:
// { url, take(), flush() }. url is where takeAt asks for a take; flush() is synchronous and waits at most FLUSH_MS for
// outFile
export async function startPageCoverage(wsUrl, outFile) {
  const helper = spawn(process.execPath, [SELF, 'helper', wsUrl, outFile, String(process.pid)],
    { stdio: ['ignore', 'pipe', 'inherit'] });
  let ready;
  helper.stdout.setEncoding('utf8');
  helper.stdout.on('data', d => {
    for (const line of d.split('\n')) if (line.startsWith('ready ')) ready?.(line.slice('ready '.length));
  });
  const url = await new Promise((res, rej) => {
    const timer = setTimeout(() => rej(new Error('page coverage helper never got ready')), READY_MS);
    ready = at => { clearTimeout(timer); res(at); };
    helper.on('exit', code => { clearTimeout(timer); rej(new Error(`page coverage helper exited ${code}`)); });
  });
  for (const handle of [helper, helper.stdout]) handle.unref();
  let flushed = false;
  return {
    url,
    take: () => (flushed ? Promise.resolve() : takeAt(url)),
    flush() {
      if (flushed) return;
      flushed = true;
      try { helper.kill('SIGUSR2'); } catch { return; } // swallow: the helper is gone, there is nothing to take
      // The test process may be inside a synchronous 'exit' handler: wait without the event loop
      const pause = new Int32Array(new SharedArrayBuffer(4));
      for (let waited = 0; !existsSync(outFile) && waited < FLUSH_MS; waited += POLL_MS) Atomics.wait(pause, 0, 0, POLL_MS);
      if (!existsSync(outFile)) console.error(`page coverage: nothing written to ${outFile} in ${FLUSH_MS}ms`);
    },
  };
}

// ---------- the helper process ----------

// The helper's takes, one at a time: take() (asked for before a navigation, and the last one) queues behind the one in
// flight; tick() (the timer's) starts one only when none is in flight or queued, and answers null otherwise, so a page
// that holds takePreciseCoverage up (TAKE_MS each) never piles timer takes up behind it
export function takeQueue(run) {
  let taking = Promise.resolve(), queued = 0;
  const take = () => {
    queued++;
    taking = taking.then(() => run()).catch(() => {}).finally(() => { queued--; });
    return taking;
  };
  return { take, tick: () => (queued ? null : take()) };
}

// The page functions by name: gen/page.js's exports (with their source length, which tells them from a test's own
// function of the same name) and page-src/server's (the server's, whose source page_fns.py carries)
async function pageFunctions() {
  const mod = await import(pathToFileURL(PAGE_JS).href);
  const lengths = new Map(Object.entries(mod).filter(([, f]) => typeof f === 'function').map(([n, f]) => [n, String(f).length]));
  for (const [, names] of definitions(join(PAGE_SRC, 'server'))) {
    for (const name of names) if (!lengths.has(name)) lengths.set(name, null);
  }
  return lengths;
}

// [start, end) intervals as the sorted, disjoint intervals covering the same bytes
function union(intervals) {
  const out = [];
  for (const [s, e] of [...intervals].sort((a, b) => a[0] - b[0])) {
    if (out.length && s <= out[out.length - 1][1]) out[out.length - 1][1] = Math.max(out[out.length - 1][1], e);
    else out.push([s, e]);
  }
  return out;
}

// Offsets [start, end) of the bytes that ran, given V8's block ranges inside one function (outer ranges first)
function ranBytes(ranges, start, length) {
  const counts = new Int32Array(length).fill(-1);
  const sorted = [...ranges].sort((a, b) => a.startOffset - b.startOffset || b.endOffset - a.endOffset);
  for (const r of sorted) counts.fill(r.count, Math.max(r.startOffset - start, 0), Math.min(r.endOffset - start, length));
  const out = [];
  for (let i = 0; i < length; i++) {
    if (counts[i] <= 0) continue;
    if (out.length && out[out.length - 1][1] === i) out[out.length - 1][1] = i + 1;
    else out.push([i, i + 1]);
  }
  return out;
}

// One page's coverage folded into acc: per page function (by name), the byte intervals that ran and the names of the
// functions inside it that were called
function fold(result, known, acc) {
  for (const script of result) {
    for (const fn of script.functions) {
      const want = known.get(fn.functionName), [whole] = fn.ranges;
      if (want === undefined || (want !== null && whole.endOffset - whole.startOffset !== want)) continue;
      const length = whole.endOffset - whole.startOffset;
      const inside = script.functions.filter(f => f.ranges[0].startOffset >= whole.startOffset
        && f.ranges[0].endOffset <= whole.endOffset);
      const entry = acc[fn.functionName] ??= { length, ran: [], called: [] };
      entry.ran = union([...entry.ran, ...ranBytes(inside.flatMap(f => f.ranges), whole.startOffset, length)]);
      for (const f of inside) if (f.ranges[0].count > 0 && !entry.called.includes(f.functionName)) entry.called.push(f.functionName);
    }
  }
}

// node page-coverage.mjs helper WS_URL OUT_FILE PARENT_PID
async function helper(wsUrl, outFile, parentPid) {
  const known = await pageFunctions();
  const ws = new globalThis.WebSocket(wsUrl);
  await new Promise((res, rej) => { ws.onopen = res; ws.onerror = () => rej(new Error(`no CDP connection to ${wsUrl}`)); });
  let seq = 0;
  const waiting = new Map(), sessions = new Set();
  const send = (method, params = {}, sessionId) => new Promise((res, rej) => {
    const id = ++seq;
    waiting.set(id, { res, rej });
    ws.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }));
  });
  const attach = async targetId => {
    const { sessionId } = await send('Target.attachToTarget', { targetId, flatten: true });
    await send('Profiler.enable', {}, sessionId);
    await send('Profiler.startPreciseCoverage', { callCount: true, detailed: true }, sessionId);
    sessions.add(sessionId);
  };
  const attaching = [];
  ws.onmessage = ev => {
    const m = JSON.parse(ev.data);
    if (m.id && waiting.has(m.id)) {
      const { res, rej } = waiting.get(m.id);
      waiting.delete(m.id);
      if (m.error) rej(new Error(m.error.message)); else res(m.result);
    } else if (m.method === 'Target.targetCreated' && m.params.targetInfo.type === 'page') {
      attaching.push(attach(m.params.targetInfo.targetId).catch(() => {})); // swallow: a page that closed at once
    } else if (m.method === 'Target.detachedFromTarget') sessions.delete(m.params.sessionId);
  };
  ws.onclose = () => process.exit(0);
  await send('Target.setDiscoverTargets', { discover: true });
  await Promise.all(attaching);
  // Every take folds what ran since the last one (takePreciseCoverage resets the counts) into acc; one at a time
  const acc = {};
  // A take stops waiting for a page after TAKE_MS, but the page's answer still folds in when it comes: Chrome resets the
  // counts as it answers, so an answer dropped is that page's coverage lost (a busy page with many scripts answers late)
  const late = new Set();
  const { take, tick } = takeQueue(async () => {
    for (const s of [...sessions]) {
      const answer = send('Profiler.takePreciseCoverage', {}, s).then(r => fold(r.result, known, acc), () => {});
      late.add(answer);
      void answer.finally(() => late.delete(answer));
      await within(answer, TAKE_MS).catch(() => {}); // swallow: the page is busy or navigating; its answer folds later
    }
  });
  // On request (GET /take, before a navigation a test makes: the document's coverage goes with it), and every
  // TAKE_EVERY_MS for the navigations a page makes itself
  const server = http.createServer((req, res) => {
    if (req.url !== '/take') { res.statusCode = 404; res.end(); return; }
    void take().then(() => res.end('took'));
  });
  await new Promise(res => server.listen(0, '127.0.0.1', res));
  setInterval(() => { void tick(); }, TAKE_EVERY_MS);
  process.on('SIGUSR2', () => {
    void take().then(() => within(Promise.all([...late]), TAKE_MS)).catch(() => {}).then(() => {
      writeFileSync(`${outFile}.tmp`, JSON.stringify(acc));
      renameSync(`${outFile}.tmp`, outFile);
      process.exit(0);
    });
  });
  // The test process gone without a flush (killed): nothing to write for
  setInterval(() => { try { process.kill(parentPid, 0); } catch { process.exit(0); } }, PARENT_POLL_MS);
  console.log(`ready http://127.0.0.1:${server.address().port}/take`);
}

// ---------- the report ----------

// [file relative to page-src, its top-level function names] for every .js file under dir
function definitions(dir) {
  const def = /^(?:export\s+)?(?:async\s+)?function\s+(\w+)|^(?:export\s+)?const\s+(\w+)\s*=\s*(?:async\s*)?(?:\(|\w+\s*=>)/gm;
  const walk = d => readdirSync(d, { withFileTypes: true }).flatMap(e => (e.isDirectory() ? walk(join(d, e.name))
    : e.name.endsWith('.js') ? [join(d, e.name)] : []));
  return walk(dir).sort().map(f => [relative(PAGE_SRC, f), [...readFileSync(f, 'utf8').matchAll(def)].map(m => m[1] ?? m[2])]);
}

// The number of distinct bytes in a list of [start, end) intervals
const bytesIn = intervals => union(intervals).reduce((n, [s, e]) => n + e - s, 0);

const pct = (a, b) => (b ? `${((100 * a) / b).toFixed(1)}%` : '-');

// node page-coverage.mjs report DIR
async function report(dir) {
  const files = existsSync(dir) ? readdirSync(dir).filter(f => f.endsWith('.json')) : [];
  const merged = {};
  for (const f of files) {
    for (const [name, e] of Object.entries(JSON.parse(readFileSync(join(dir, f), 'utf8')))) {
      const m = merged[name] ??= { length: e.length, ran: [], called: new Set() };
      m.ran = union([...m.ran, ...e.ran]);
      for (const c of e.called) m.called.add(c);
    }
  }
  const known = await pageFunctions();
  console.log(`== page-src coverage (V8 precise coverage in the Chrome tests' pages; ${files.length} runs; report only)`);
  let ran = 0, total = 0;
  for (const [name, length] of known) {
    const m = merged[name], size = length ?? m?.length ?? 0, got = m ? bytesIn(m.ran) : 0;
    ran += got;
    total += size;
    console.log(`  ${name.padEnd(24)} ${String(got).padStart(6)}/${String(size).padEnd(6)} ${pct(got, size)}${m ? '' : '  (never called)'}`);
  }
  console.log(`  ${'all page functions'.padEnd(24)} ${String(ran).padStart(6)}/${String(total).padEnd(6)} ${pct(ran, total)} of their source bytes ran`);
  const called = new Set(Object.values(merged).flatMap(m => [...m.called]));
  console.log('  page-src file: top-level functions that ran (never run)');
  for (const [file, names] of definitions(PAGE_SRC)) {
    const never = names.filter(n => !called.has(n));
    console.log(`  ${file.padEnd(24)} ${names.length - never.length}/${names.length}${never.length ? `  (${never.join(', ')})` : ''}`);
  }
}

if (process.argv[1] && fileURLToPath(pathToFileURL(process.argv[1])) === SELF) {
  const [cmd, ...args] = process.argv.slice(2);
  if (cmd === 'helper') await helper(args[0], args[1], Number(args[2]));
  else if (cmd === 'report' && args[0]) await report(args[0]);
  else { console.error('usage: node extension/test/harness/page-coverage.mjs report DIR'); process.exit(2); }
}
