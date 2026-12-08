// Small shared helpers used across modules

export const sleep = ms => new Promise(r => setTimeout(r, ms));

export const CDP_TIMEOUT_MS = 8000;

// A stuck call must reject so the caller can recover (and the debugger session gets dropped);
// otherwise every later command on the tab queues behind it
export function withTimeout(p, ms, label) {
  p.catch(() => {});
  return Promise.race([p, new Promise((_, rej) => setTimeout(() => rej(new Error(`${label} timed out after ${ms}ms`)), ms))]);
}

export const NO_DEBUGGER = 'this browser has no debugger API';
export const HAS_DEBUGGER = !!globalThis.chrome?.debugger;
export const isDebuggerUnavailable = e => /URL of different extension/.test(e?.message || '') || (e?.message || '').includes(NO_DEBUGGER);
export const debuggerUnsupported = (what, browser) => ({
  error: `${what} needs the Chromium debugger API, which this browser${browser ? ` (${browser})` : ''} does not have. Use a Chrome, Edge or Brave profile for it.`,
  unsupported: true,
});

// Pages the browser keeps every extension out of (no debugger, no scripts): its own pages and the web stores
const BROWSER_PAGE_RE = /^(chrome|edge|devtools|view-source|chrome-untrusted|about|resource):|^https:\/\/(chromewebstore\.google\.com|chrome\.google\.com\/webstore|microsoftedge\.microsoft\.com\/addons)(?:[/:?#]|$)/;
// Firefox keeps extensions out of its own add-on store pages as well
const GECKO_PAGE_RE = /^https:\/\/(addons\.mozilla\.org|accounts-static\.cdn\.mozilla\.net)(?:[/:?#]|$)/;
export const isBrowserPage = url => !!url && url !== 'about:blank' && (BROWSER_PAGE_RE.test(url) || (!HAS_DEBUGGER && GECKO_PAGE_RE.test(url)));

// Which browser runs this extension. Brave's user agent says Chrome, but its UA client hints carry a
// 'Brave' brand (a secure context, which an extension is) and it exposes navigator.brave in workers too
export function detectBrowser(ua, brands = [], brave = false, gecko = '') {
  if (/mullvad/i.test(gecko)) return 'mullvad';
  if (/tor/i.test(gecko)) return 'tor';
  if (gecko) return 'firefox';
  if (brave || brands.includes('Brave')) return 'brave';
  if (brands.includes('Microsoft Edge') || /\bEdg\//.test(ua)) return 'edge';
  return 'chrome';
}

// detectBrowser's inputs from this context's navigator
export async function browserBrand() {
  const brands = navigator.userAgentData?.brands?.map(b => b.brand) ?? [];
  let brave = false;
  try { brave = (await navigator.brave?.isBrave?.()) === true; } catch { brave = false; }
  let gecko = '';
  try { gecko = (await globalThis.browser?.runtime?.getBrowserInfo?.())?.name || ''; } catch { gecko = ''; }
  return detectBrowser(navigator.userAgent, brands, brave, gecko);
}

export function getDomainFromUrl(url) {
  try { return new URL(url).hostname.replace('www.', ''); } catch { return ''; }
}

// Agents (native callers) must opt in to anything that pulls the user's window or tab into focus;
// returns an error result to send back, or null when allowed. Popup calls are a human, always allowed
export function focusBlocked(payload, ctx, what) {
  if (ctx?.source !== 'native' || payload?.allowFocus === true) return null;
  return { error: `${what} would take focus of the user's browser window; pass allow_focus=true to do it anyway` };
}
