// @ts-check
// The extension's own lifecycle (chrome.runtime other than the native port, which is platform/native.js's): reloading
// the extension. Added by WS2: browser_reload_extension needs it, and no platform module owned chrome.runtime.reload.

/**
 * Reload the whole extension after ms: the caller's reply goes out first (the native port then dies with the worker
 * and the host exits on EOF).
 * @param {number} ms
 */
export function reloadExtensionSoon(ms) {
  setTimeout(() => chrome.runtime.reload(), ms);
}
