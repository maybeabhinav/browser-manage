// @ts-check
// The extension's own lifecycle (chrome.runtime other than the native port, which is platform/native.js's): reloading
// the extension. Added by WS2: browser_reload_extension needs it, and no platform module owned chrome.runtime.reload.
// And which browser it runs in: the worker's identify and the popup's badge both ask here.
import { detectBrowser } from '../core/urls.js';

/**
 * Reload the whole extension after ms: the caller's reply goes out first (the native port then dies with the worker
 * and the host exits on EOF).
 * @param {number} ms
 */
export function reloadExtensionSoon(ms) {
  setTimeout(() => chrome.runtime.reload(), ms);
}

/**
 * This browser's name, as the registry key and the popup's badge give it: detectBrowser on this context's navigator.
 * @returns {Promise<string>}
 */
export async function browserBrand() {
  const nav = /** @type {any} */ (globalThis.navigator ?? {});
  const brands = (nav.userAgentData?.brands ?? []).map((/** @type {{ brand: string }} */ b) => b.brand);
  // swallow (both): a browser that can't say is told by the other signs
  const brave = await (async () => (await nav.brave?.isBrave?.()) === true)().catch(() => false);
  const runtime = /** @type {any} */ (globalThis).browser?.runtime;
  const gecko = await (async () => (await runtime?.getBrowserInfo?.())?.name || '')().catch(() => '');
  return detectBrowser(nav.userAgent ?? '', brands, brave, gecko);
}
