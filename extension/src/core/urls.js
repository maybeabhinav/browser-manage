// @ts-check
// URL rules: which pages the browser keeps extensions out of, a URL's domain, and the one place a tab's url and
// pendingUrl are weighed against each other. Pure.
import { RULES } from '../gen/contract.js';

/** @typedef {{ url?: string, pendingUrl?: string }} TabUrls */

const BROWSER_PAGE_RE = new RegExp(RULES.browserPage.pattern);

/**
 * A page the browser keeps every extension out of (no debugger, no scripts): its own pages and the web stores.
 * about:blank is not one.
 * @param {string | null | undefined} url
 */
export const isBrowserPage = url => !!url && !RULES.browserPage.except.includes(url) && BROWSER_PAGE_RE.test(url);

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
