// @ts-check
// URL rules: which pages the browser keeps extensions out of, a URL's domain, and the one place a tab's url and
// pendingUrl are weighed against each other; and which browser this is, from what platform/runtime.js reads. Pure.
import { RULES } from '../gen/contract.js';

/** @typedef {{ url?: string, pendingUrl?: string }} TabUrls */

const BROWSER_PAGE_RE = new RegExp(RULES.browserPage.pattern);
// Pages Firefox keeps extensions out of as well: its add-on store and account pages
const GECKO_PAGE_RE = /^https:\/\/(addons\.mozilla\.org|accounts-static\.cdn\.mozilla\.net)(?:[/:?#]|$)/;
// Firefox-family browsers told apart by the name they give themselves; any other is firefox
const GECKO_BROWSERS = ['mullvad', 'tor'];

/**
 * Which browser runs this extension (PF1). Brave's user agent says Chrome, but its UA client hints carry a 'Brave'
 * brand (a secure context, which an extension is) and it exposes navigator.brave in workers too.
 * @param {string} ua the user agent
 * @param {string[]} [brands] navigator.userAgentData's brand names
 * @param {boolean} [brave] navigator.brave.isBrave()'s answer
 * @param {string} [gecko] the name a Firefox-family browser gives itself (runtime.getBrowserInfo), '' in any other
 */
export function detectBrowser(ua, brands = [], brave = false, gecko = '') {
  if (gecko) return GECKO_BROWSERS.find(b => gecko.toLowerCase().includes(b)) ?? 'firefox';
  if (brave || brands.includes('Brave')) return 'brave';
  if (brands.includes('Microsoft Edge') || ua.includes('Edg/')) return 'edge';
  return 'chrome';
}

/**
 * A page the browser keeps every extension out of (no debugger, no scripts): its own pages and the web stores.
 * about:blank is not one.
 * @param {string | null | undefined} url
 */
export const isBrowserPage = url => !!url && !RULES.browserPage.except.includes(url) && BROWSER_PAGE_RE.test(url);

/**
 * A web page only a Firefox-family browser keeps extensions out of (any other lets them in).
 * @param {string} url
 */
export const isGeckoPage = url => GECKO_PAGE_RE.test(url);

/**
 * Hostname without a leading "www." (only there: "foowww.bar.com" keeps its letters); '' when it isn't a URL.
 * @param {string | null | undefined} url
 */
export function domainOf(url) {
  try {
    return new URL(String(url)).hostname.replace(/^www\./, '');
  } catch {
    // swallow: not a URL (a tab still starting, an empty url) has no domain
    return '';
  }
}

/**
 * Where the tab is: its url, else (a tab still loading its first page has none yet) its pendingUrl; '' for neither.
 * @param {TabUrls | null | undefined} tab
 */
export const currentUrl = tab => (tab && (tab.url || tab.pendingUrl)) || '';

/**
 * Where the tab is going: its pendingUrl while a navigation is pending, else its url (as Chrome gave it).
 * @param {TabUrls} tab
 */
export const targetUrl = tab => tab.pendingUrl || tab.url;
