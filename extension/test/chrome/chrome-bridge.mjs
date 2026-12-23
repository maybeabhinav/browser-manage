// chrome-bridge (architecture.md §4.1, real-browser layer): a throwaway headless Chrome, a CDP client for it, and a chrome.* for the
// worker's modules in node whose debugger, scripting and tabs.get reach one real background tab of that Chrome.
// Everything else (runtime, alarms, storage, events, windows, groups) is FakeChrome's (test/harness/fake-chrome.mjs).
// - launchChrome({ dir }): headless Chrome on a fresh profile in dir, DevTools on a port Chrome picks; never the user's
//   browser. Killed (and dir removed) on exit, SIGINT and SIGTERM (scripts/test.sh's timeout), and by its reaper
//   (chrome-reaper.mjs) when this process is killed outright (SIGKILL runs no handler). Returns { wsUrl, close, pid }.
// - Cdp.connect(wsUrl): send(method, params, sessionId), on(fn(method, params, sessionId)), close().
// - openPage(cdp, url, { background }): a target with a session of the test's own (resets, effect reads), never the
//   extension's: eval(expr), goto(url), reload(), waitReady().
// - bridgeChrome(cdp, page, { variant, active, realFetch }): FakeChrome installed as globalThis.chrome, tab 1 = page
//   (or, for an array of pages, tab i + 1 = pages[i]; `active` then may be an array too, one flag per tab). variant
//   'present' (chrome.debugger attaches its own CDP session to the page: detach drops it, so emulation and screencasts
//   end as with the real API), 'none' (no chrome.debugger at all) or 'foreign' (attach refused as for a tab holding
//   another extension's frame). scripting.executeScript evaluates in the page (ISOLATED: an isolated world of its
//   own). tabs.get reads url, title and status off the live page (a navigation tabs.update started reads 'loading'
//   until its page is ready, as Chrome's tab status does). realFetch: the worker's fetch is node's (it reaches the
//   test's local servers) instead of FakeChrome's offline one. .cdpLog lists the CDP methods the extension sent,
//   .focusCalls() every tabs.update({active}) / windows.update({focused}) and focus-taking CDP method.
// Usage: CHROME=/path (else Google Chrome's default path). A test that finds no Chrome fails, so a misconfigured CI can't
// pass without running it; ALLOW_SKIP_CHROME=1 (a local opt-out, as scripts/test.sh's) prints SKIP and exits 0 instead.
// BM_PAGE_COVERAGE=DIR (scripts/test.sh chrome under PAGE_COVERAGE=1): page-src's coverage in every page of the Chrome
// launchChrome starts, written to DIR when it closes (test/harness/page-coverage.mjs); a test's child processes on that
// Chrome (parity.test's) ask the same helper for a take before they navigate, through BM_PAGE_COVERAGE_TAKE.
import console from 'node:console';
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import { setTimeout as sleep } from 'node:timers/promises';
import { createFakeChrome } from '../harness/fake-chrome.mjs';
import { startPageCoverage, takeAt } from '../harness/page-coverage.mjs';

export const CHROME = process.env.CHROME || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
// The page coverage of the Chrome this process launched (BM_PAGE_COVERAGE), taken before each navigation the bridge makes
let coverage = null;
// A take before a navigation: from this process's own helper, or (a child of the process that launched Chrome) from its
// parent's, whose take URL launchChrome put in the environment the child inherited
// (null without page coverage, so the bridge then sends its command without even a microtask's delay)
const takeCoverage = () => (coverage ? coverage.take()
  : process.env.BM_PAGE_COVERAGE_TAKE ? takeAt(process.env.BM_PAGE_COVERAGE_TAKE) : null);
// CDP methods that replace the page's document: its coverage is taken first
const NAVIGATES = /^Page\.(navigate|reload|navigateToHistoryEntry)$/;

// Ceilings only (a busy runner is slow; none of these is what a test measures)
const START_MS = 30000, READY_MS = 30000, POLL_MS = 50, TAB_READ_MS = 2000;
// Kills a launched Chrome once this process is gone, however it went (chrome-reaper.mjs)
const REAPER = fileURLToPath(new URL('./chrome-reaper.mjs', import.meta.url));

// No Chrome to run: exit 1 (CHROME set to a missing path, CI, anywhere), or 0 with a SKIP line under ALLOW_SKIP_CHROME=1
export function requireChrome(name) {
  if (existsSync(CHROME)) return;
  if (process.env.ALLOW_SKIP_CHROME === '1') {
    console.log(`SKIP ${name}: Chrome not found at ${CHROME} (ALLOW_SKIP_CHROME=1)`);
    process.exit(0);
  }
  console.log(`FAIL ${name}: Chrome not found at ${CHROME}: set CHROME=/path, or ALLOW_SKIP_CHROME=1 to skip`);
  process.exit(1);
}

// A fresh private dir under TMPDIR for one test run
export const tempDir = prefix => mkdtempSync(join(process.env.TMPDIR || tmpdir(), prefix));

// Poll fn until it returns a truthy value (that value), or throw what after ms
export async function until(fn, ms, what) {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > end) throw new Error(`timed out after ${ms}ms: ${what}`);
    await sleep(POLL_MS);
  }
}

// Headless Chrome on a throwaway profile in dir: { wsUrl, close }
export async function launchChrome({ dir, args = [] }) {
  const profile = join(dir, 'profile');
  const proc = spawn(CHROME, ['--headless=new', '--remote-debugging-port=0', `--user-data-dir=${profile}`, '--no-first-run',
    '--no-default-browser-check', '--use-mock-keychain', '--password-store=basic', '--disable-sync', '--disable-extensions',
    // A background tab's renderer otherwise gets the lowest priority: on a busy machine its CDP calls took seconds
    '--disable-renderer-backgrounding', '--disable-background-timer-throttling', '--disable-backgrounding-occluded-windows',
    '--hide-scrollbars', '--window-size=1000,800', ...args, 'about:blank'], { stdio: 'ignore' });
  // Killed outright (SIGKILL), this process runs none of the handlers below: a detached reaper kills its Chrome then
  spawn(process.execPath, [REAPER, String(process.pid), String(proc.pid), dir], { detached: true, stdio: 'ignore' }).unref();
  let closed = false;
  const close = () => {
    if (closed) return;
    closed = true;
    coverage?.flush();
    proc.kill('SIGKILL');
    // Chrome may still be flushing its profile: leftovers in the test's own tmp dir are harmless
    try { rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }); } catch {}
  };
  process.on('exit', close);
  for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, () => { close(); process.exit(1); });
  // Chrome writes the port it picked and the browser target's path here once DevTools listens
  const file = join(profile, 'DevToolsActivePort');
  const [port, path] = await until(() => {
    try { const l = readFileSync(file, 'utf8').trim().split('\n'); return l.length === 2 ? l : null; } catch { return null; }
  }, START_MS, `Chrome never opened DevTools (CHROME=${CHROME})`);
  const wsUrl = `ws://127.0.0.1:${port}${path}`;
  const covDir = process.env.BM_PAGE_COVERAGE;
  if (covDir) {
    coverage = await startPageCoverage(wsUrl, join(covDir, `${process.pid}-${port}.json`));
    process.env.BM_PAGE_COVERAGE_TAKE = coverage.url;
  }
  return { wsUrl, close, pid: proc.pid };
}

// A browser-level CDP connection (flattened sessions)
export class Cdp {
  constructor(ws) {
    this.ws = ws;
    this.seq = 0;
    this.waiting = new Map();
    this.listeners = [];
    ws.onmessage = ev => {
      const m = JSON.parse(ev.data);
      if (m.id && this.waiting.has(m.id)) {
        const { res, rej, method } = this.waiting.get(m.id);
        this.waiting.delete(m.id);
        if (m.error) rej(new Error(`${m.error.message}${m.error.data ? ` (${m.error.data})` : ''}`, { cause: method }));
        else res(m.result);
      } else if (m.method) {
        for (const fn of this.listeners.slice()) fn(m.method, m.params, m.sessionId);
      }
    };
  }

  static async connect(wsUrl) {
    const ws = new globalThis.WebSocket(wsUrl);
    await new Promise((res, rej) => { ws.onopen = res; ws.onerror = () => rej(new Error(`no CDP connection to ${wsUrl}`)); });
    return new Cdp(ws);
  }

  send(method, params = {}, sessionId) {
    return new Promise((res, rej) => {
      const id = ++this.seq;
      this.waiting.set(id, { res, rej, method });
      this.ws.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }));
    });
  }

  on(fn) { this.listeners.push(fn); }

  close() { try { this.ws.close(); } catch {} }
}

// A page target with the test's own session: { targetId, sessionId, eval, goto, reload, waitReady }
export async function openPage(cdp, url, { background = true } = {}) {
  const { targetId } = await cdp.send('Target.createTarget', { url: 'about:blank', background });
  const { sessionId } = await cdp.send('Target.attachToTarget', { targetId, flatten: true });
  const page = {
    targetId, sessionId,
    // An expression's value (awaited); a page exception rejects with its description
    async eval(expression) {
      const r = await cdp.send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true }, sessionId);
      if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text);
      return r.result.value;
    },
    // The document at want (or any, after a reload) parsed and its scripts run: window.__fixtureReady, or 'complete'
    async waitReady(want) {
      await until(() => page.eval(`!window.__stale && document.readyState === 'complete' && location.href`)
        .then(href => href && (!want || href === want)).catch(() => false), READY_MS, `page ${want || 'reload'} never loaded`);
    },
    async goto(to) {
      await takeCoverage();
      await cdp.send('Page.navigate', { url: to }, sessionId);
      await page.waitReady(to);
    },
    // A fresh copy of the same document (the test page's state from scratch)
    async reload() {
      await page.eval('window.__stale = 1');
      await takeCoverage();
      await cdp.send('Page.reload', { ignoreCache: true }, sessionId);
      await page.waitReady();
    },
  };
  await page.goto(url);
  return page;
}

// The CDP methods that would bring a tab to the front or give it the user's focus (FO2: never sent)
export const FOCUS_CDP = /^(Page\.bringToFront|Target\.activateTarget)$/;

// FakeChrome as globalThis.chrome, with tab 1 bridged to page, or tab i + 1 to pages[i] (see the header)
export function bridgeChrome(cdp, page, {
  variant = 'present', active = false, windowFocused = true, realFetch = false,
} = {}) {
  const pages = Array.isArray(page) ? page : [page];
  const pageOf = tabId => pages[tabId - 1] ?? pages[0];
  const nodeFetch = globalThis.fetch;
  const fake = createFakeChrome({
    debugger: variant, windows: [{ id: 1, focused: windowFocused }],
    tabs: pages.map((_, i) => ({ id: i + 1, windowId: 1, url: 'about:blank', title: '', active: !![active].flat()[i],
      status: 'complete' })),
  }).install();
  if (realFetch) globalThis.fetch = nodeFetch;
  const { chrome } = fake;
  const cdpLog = [];
  const sessions = new Map(); // tabId -> the extension's CDP session id
  const tabOf = sessionId => [...sessions].find(([, s]) => s === sessionId)?.[0];
  bridgeTabs(fake, pageOf);
  bridgeScripting(fake, cdp, pageOf);
  if (chrome.debugger) {
    const { attach, detach } = chrome.debugger;
    chrome.debugger.attach = async target => {
      await attach(target); // FakeChrome's checks: a foreign frame, an attachment already there
      const { sessionId } = await cdp.send('Target.attachToTarget', { targetId: pageOf(target.tabId).targetId, flatten: true });
      sessions.set(target.tabId, sessionId);
    };
    chrome.debugger.detach = async target => {
      await detach(target);
      const sessionId = sessions.get(target.tabId);
      sessions.delete(target.tabId);
      if (sessionId) await cdp.send('Target.detachFromTarget', { sessionId }).catch(() => {});
    };
    chrome.debugger.sendCommand = async ({ tabId }, method, params = {}) => {
      const sessionId = sessions.get(tabId);
      if (!sessionId) throw new Error(`Debugger is not attached to the tab with id: ${tabId}.`);
      cdpLog.push(method);
      const taking = NAVIGATES.test(method) && takeCoverage();
      if (taking) await taking;
      return cdp.send(method, params, sessionId);
    };
    cdp.on((method, params, sessionId) => {
      const tabId = tabOf(sessionId);
      if (tabId != null) fake.events.debuggerEvent.fire({ tabId }, method, params);
    });
  }
  const focusCalls = () => [
    ...fake.log.filter(e => (e.api === 'tabs.update' && e.args?.[1]?.active) || (e.api === 'windows.update' && e.args?.[1]?.focused))
      .map(e => `${e.api} ${JSON.stringify(e.args)}`),
    ...cdpLog.filter(m => FOCUS_CDP.test(m)),
  ];
  return { fake, chrome, cdpLog, focusCalls };
}

// tabs.get / query read the live page (a JS dialog blocks reads: the last known values then); update's url navigates it
function bridgeTabs(fake, pageOf) {
  const tabs = fake.chrome.tabs;
  const { get, update } = tabs;
  const last = new Map(); // tabId -> its last known { url, title, status }
  const navigating = new Map(); // tabId -> the navigation tabs.update started, until its page is ready
  const live = page => Promise.race([
    page.eval(`({ url: location.href, title: document.title, status: document.readyState === 'complete' ? 'complete' : 'loading' })`),
    sleep(TAB_READ_MS).then(() => null),
  ]).catch(() => null);
  tabs.get = async id => {
    const tab = await get(id); // FakeChrome's: logged, and "No tab with id" for a tab that is gone
    const known = last.get(id) ?? { url: 'about:blank', title: '', status: 'complete' };
    // Until the new page commits, the page being left still answers (and says 'complete'): the tab is loading
    const now = navigating.has(id) ? { ...known, status: 'loading' } : (await live(pageOf(id))) ?? known;
    last.set(id, now);
    Object.assign(fake.state.tabs.get(id), { url: now.url, title: now.title });
    return { ...tab, ...now };
  };
  tabs.update = async (id, props) => {
    const out = await update(id, props);
    if (props?.url) {
      const nav = {};
      navigating.set(id, nav);
      pageOf(id).goto(props.url).catch(() => {}).finally(() => { if (navigating.get(id) === nav) navigating.delete(id); });
    }
    return out;
  };
}

// executeScript runs func in the page: the main world, or (ISOLATED, the API's default) an isolated world of its own
function bridgeScripting(fake, cdp, pageOf) {
  const { executeScript } = fake.chrome.scripting;
  fake.chrome.scripting.executeScript = async opts => {
    const page = pageOf(opts.target?.tabId);
    await executeScript({ ...opts, func: { name: opts.func?.name } }).catch(() => {}); // logged as FakeChrome logs it
    const params = { expression: `(${opts.func})(...${JSON.stringify(opts.args ?? [])})`, returnByValue: true, awaitPromise: true };
    if ((opts.world ?? 'ISOLATED') !== 'MAIN') {
      const w = await cdp.send('Page.createIsolatedWorld', { frameId: page.targetId, worldName: 'bm-isolated' }, page.sessionId);
      params.contextId = w.executionContextId;
    }
    const r = await cdp.send('Runtime.evaluate', params, page.sessionId);
    if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text);
    return [{ frameId: 0, result: r.result.value }];
  };
}
