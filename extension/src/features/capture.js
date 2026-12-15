// @ts-check
// Screenshots through the debugger, so background tabs work without activating them (screenshot), and viewport /
// device emulation (setViewport, services/viewport.js), which the captures report. One call captures one image; the
// server tiles a full page (at most MAX_TILES calls).
import {
  CDP_MS, FULL_PAGE_MAX_HEIGHT, MAX_AREA_PX, MAX_CLIP_OFFSET, MAX_SIDE_PX, OFFSCREEN_SHOT_MS,
} from '../gen/contract.js';
import { sleep, withTimeout } from '../core/async.js';
import {
  DebuggerUnavailableError, fail, isDebuggerUnavailable, isFailure, messageOf, unavailableReason,
} from '../core/errors.js';
import { MIB, clampNumber } from '../core/numbers.js';
import { evalValue, pageCall, withDebugger } from '../platform/cdp.js';
import { runInPageMaybe } from '../platform/scripting.js';
import { captureVisibleTab, getWindow, requireTab } from '../platform/tabs.js';
import { getViewportOverride, setViewport as emulate } from '../services/viewport.js';
import { isVisibleMode } from '../services/visible.js';
import { notFound, targetSelector } from '../services/targets.js';
import { cropBox, restoreScroll, saveScroll } from '../gen/page.js';

/** @typedef {import('../platform/cdp.js').Cmd} Cmd */
/** @typedef {import('../core/errors.js').Failure} Failure */
/** @typedef {import('../gen/contract.js').ScreenshotPayload} ScreenshotPayload */
/** @typedef {import('../gen/contract.js').SetViewportPayload} SetViewportPayload */
/** @typedef {{ x: number, y: number, width: number, height: number, sx: number, sy: number, inView?: boolean }} Box */
/** @typedef {{ selector: string | null | undefined, clip: Record<string, any> | null, notFound: string }} Target */
/**
 * @typedef {Target & { fullPage: boolean | null, format: string, q: { quality?: number }, crop: boolean,
 *   dpr?: number }} Shot
 */

const FORMATS = ['jpeg', 'png'];
// jpeg quality: the caller's, clamped into 1..100, else this
const QUALITY = Object.freeze({ min: 1, max: 100, value: 85 });
// After an offscreen capture the viewport returns to its real size first, or the scroll restore lands on the enlarged
// layout
const RESTORE_PAUSE_MS = 150;
// The page's own measures: visibility, dpr (image px per CSS px) and the viewport
const VIEWPORT_INFO = '({ vis: document.visibilityState, dpr: devicePixelRatio, iw: innerWidth, ih: innerHeight })';

/**
 * What's wrong with capturing w x h CSS px at dpr in one image, or null (CP1): a capture renders its whole area at
 * once, beyond the viewport too, and an oversized one can crash the whole browser (a CHECK in its main process), so a
 * larger request is refused, and a full-page tile made smaller, before the browser is asked.
 * @param {number} w
 * @param {number} h
 * @param {number} [dpr]
 */
function oversize(w, h, dpr = 1) {
  const W = w * dpr, H = h * dpr;
  if (W <= MAX_SIDE_PX && H <= MAX_SIDE_PX && W * H <= MAX_AREA_PX) return null;
  return `capture area ${Math.round(w)}x${Math.round(h)} CSS px at dpr ${dpr} is too large for one image `
    + `(max ${MAX_SIDE_PX} device px per side, ${MAX_AREA_PX / MIB}M px in all); `
    + 'crop a smaller element or clip, or use full_page (tiled)';
}

/** @param {Box} b */
const rounded = b => ({
  x: Math.round(b.x), y: Math.round(b.y), width: Math.round(b.width), height: Math.round(b.height),
});
/**
 * A crop box (viewport CSS px plus the scroll offsets) as a capture clip in page coordinates.
 * @param {Box} b
 */
const pageClip = b => ({ x: b.x + b.sx, y: b.y + b.sy, width: b.width, height: b.height, scale: 1 });

/**
 * screenshot (browser_screenshot): the viewport, a crop (selector, ref or clip) or a full-page tile (tileY), as jpeg or
 * png. Every argument is checked before the debugger is asked.
 * @param {ScreenshotPayload} p
 */
export async function screenshot(p) {
  const { tabId } = p;
  if (typeof tabId !== 'number') return fail('tabId (number) required');
  const shot = shotOf(p);
  if (isFailure(shot)) return shot;
  const viewport = getViewportOverride(tabId);
  try {
    return await withDebugger(tabId, cmd => captureWith(tabId, cmd, shot, { tileY: p.tileY, viewport }));
  } catch (e) {
    if (!isDebuggerUnavailable(e)) return fail(messageOf(e));
    return captureVisibleWindow(tabId, shot, e);
  }
}

/**
 * The capture a call asks for (format, quality, what to crop to), or a Failure.
 * @param {ScreenshotPayload} p
 * @returns {Shot | Failure}
 */
function shotOf(p) {
  // A default replaces only a missing key: a null format is refused, a null fullPage kept (the server sends neither)
  const { fullPage = false, format = 'jpeg' } = p;
  if (format === null || !FORMATS.includes(format)) return fail(`format must be one of ${FORMATS.join(', ')}`);
  const quality = Math.round(clampNumber(p.quality, QUALITY.min, QUALITY.max, QUALITY.value));
  const target = captureTarget(p);
  if (isFailure(target)) return target;
  const crop = !fullPage && !!(target.selector || target.clip);
  return { ...target, fullPage, format, q: format === 'jpeg' ? { quality } : {}, crop };
}

/**
 * What to crop to: the element (selector or ref) or the clip rectangle; both null for the whole view.
 * @param {ScreenshotPayload} p
 * @returns {Target | Failure}
 */
function captureTarget(p) {
  const selector = targetSelector(p);
  if (p.ref != null && !selector) return fail(`bad ref: ${p.ref}`);
  const clip = p.clip && typeof p.clip === 'object' ? p.clip : null;
  const bad = clip && badClip(clip);
  // (only the keys screenshot takes: a crop is never a text target)
  return bad ? fail(bad) : { selector, clip, notFound: notFound({ ref: p.ref, selector: p.selector }) };
}

/**
 * What's wrong with a clip, checked before any CDP call (CP1), or null: finite numbers, a non-empty box, small enough
 * for one image.
 * @param {Record<string, any>} clip
 */
function badClip(clip) {
  const { x = 0, y = 0, width: w, height: h } = clip;
  if (![w, h].every(n => typeof n === 'number' && Number.isFinite(n) && n > 0)) {
    return 'clip is empty or malformed: it needs width and height > 0 (CSS px)';
  }
  if (![x, y].every(n => typeof n === 'number' && Math.abs(n) <= MAX_CLIP_OFFSET)) {
    return `clip x and y must be numbers within ±${MAX_CLIP_OFFSET} CSS px`;
  }
  return oversize(w, h);
}

/**
 * The capture in the tab's debugger session: on screen when the tab paints (a plain frame grab), else offscreen.
 * viewport: the tab's emulated one, which the result names.
 * @param {number} tabId
 * @param {Cmd} cmd
 * @param {Shot} shot
 * @param {{ tileY: unknown, viewport: unknown }} opts
 */
async function captureWith(tabId, cmd, shot, { tileY, viewport }) {
  const { vis, dpr, iw, ih } = await evalValue(cmd, VIEWPORT_INFO);
  shot.dpr = dpr;
  // The viewport itself (an emulated one too) must fit in one image before either path captures it
  const big = !shot.fullPage && !shot.crop && oversize(iw, ih, dpr);
  if (big) return fail(big);
  const onScreen = await onScreenFirst(tabId, vis, shot) ? await captureOnScreen(cmd, shot) : null;
  const out = onScreen || await captureOffscreen(cmd, shot, tileY);
  return isFailure(out) ? out : { ...out, format: shot.format, dpr, ...(viewport ? { viewport } : {}) };
}

/**
 * Whether the capture is tried straight off the screen first. Emulated focus (hidden-tab input, paint) makes a
 * background page report visible for the rest of the session, and a plain capture of a tab that paints no frames hangs:
 * trust 'visible' only for the active tab, or one whose frames visible mode streams. Deliberately not
 * platform/tabs.js isPainting, which also wants the window focused: while an agent works, its terminal has the focus,
 * and the tab the user looks at would then always take the offscreen path, which resizes that very page's viewport
 * under their eyes. An active tab of an unfocused window that is still on screen paints; a covered one is normally
 * reported hidden by the browser's occlusion tracking. The gap left (covered, and its visibility spoofed by emulated
 * focus) costs a capture timeout, not a hang.
 * @param {number} tabId
 * @param {string} vis the page's visibilityState
 * @param {Shot} shot
 */
async function onScreenFirst(tabId, vis, shot) {
  const painting = isVisibleMode(tabId) || (await requireTab(tabId)).active;
  return vis === 'visible' && painting && !shot.fullPage;
}

/**
 * The crop box, measured in the page (scroll=true first scrolls a clipped element into view), or a Failure; an element
 * too big for one image (a whole long page) is refused here, before the capture.
 * @param {Cmd} cmd
 * @param {Shot} shot
 * @param {boolean} scroll
 * @returns {Promise<Box | Failure>}
 */
async function cropArea(cmd, shot, scroll) {
  const b = await evalValue(cmd, pageCall(cropBox, shot.selector || null, shot.clip, scroll));
  if (!b.error) {
    const big = oversize(b.width, b.height, shot.dpr);
    return big ? fail(big) : b;
  }
  if (b.error === 'not found') return fail(shot.notFound);
  return fail(b.error === 'empty box' ? 'crop area is empty (zero-size element or clip)' : b.error);
}

/**
 * A tab that paints: grab the composited frame as-is. No clip/captureBeyondViewport means no viewport emulation, so
 * it's fast on long pages and never touches scroll positions. A crop already on screen also comes straight off the
 * frame, no scrolling; null for an off-screen crop (captureOffscreen takes it).
 * @param {Cmd} cmd
 * @param {Shot} shot
 */
async function captureOnScreen(cmd, shot) {
  if (!shot.crop) {
    const { data } = await cmd('Page.captureScreenshot', { format: shot.format, ...shot.q });
    return { data, fullPage: false };
  }
  const b = await cropArea(cmd, shot, false);
  if (isFailure(b)) return b;
  if (!b.inView) return null;
  const { data } = await cmd('Page.captureScreenshot', { format: shot.format, clip: pageClip(b), ...shot.q });
  return { data, fullPage: false, crop: rounded(b) };
}

/**
 * Hidden tab (it never produces a frame, so a plain capture hangs), full page, or an off-screen crop: render
 * offscreen. That temporarily resizes the viewport, which clamps 100vh app-shell scrollers (Grafana, GCP) to the top,
 * so every scroll position is saved first and put back afterwards, on every path (CP2).
 * @param {Cmd} cmd
 * @param {Shot} shot
 * @param {unknown} tileY
 */
async function captureOffscreen(cmd, shot, tileY) {
  await cmd('Runtime.evaluate', { expression: pageCall(saveScroll) });
  let out, restored;
  try {
    out = await offscreenShot(cmd, shot, tileY);
  } finally {
    await sleep(RESTORE_PAUSE_MS);
    restored = await cmd('Runtime.evaluate', { expression: pageCall(restoreScroll) }).then(() => true, () => false);
  }
  if (isFailure(out) || restored) return out;
  const warning = "the page's scroll positions may not have been put back after the capture";
  return { ...out, warning: out.warning ? `${out.warning}; ${warning}` : warning };
}

/**
 * The offscreen capture: its clip (the crop, the full-page tile, or the visual viewport) and the image.
 * @param {Cmd} cmd
 * @param {Shot} shot
 * @param {unknown} tileY
 * @returns {Promise<Record<string, any> | Failure>}
 */
async function offscreenShot(cmd, shot, tileY) {
  const area = await offscreenClip(cmd, shot, tileY);
  if (isFailure(area)) return area;
  // Offscreen capture renders the whole page even with a viewport clip, so long pages need more time
  const params = { format: shot.format, clip: area.clip, captureBeyondViewport: true, ...shot.q };
  const { data } = await cmd('Page.captureScreenshot', params, OFFSCREEN_SHOT_MS);
  return { data, fullPage: shot.fullPage, ...area.extra };
}

/**
 * Where the offscreen capture goes: { clip, extra (the result's crop or tile keys) }, or a Failure.
 * @param {Cmd} cmd
 * @param {Shot} shot
 * @param {unknown} tileY
 * @returns {Promise<{ clip: Record<string, number>, extra: Record<string, unknown> } | Failure>}
 */
async function offscreenClip(cmd, shot, tileY) {
  if (shot.crop) {
    const b = await cropArea(cmd, shot, true);
    return isFailure(b) ? b : { clip: pageClip(b), extra: { crop: rounded(b) } };
  }
  const { cssContentSize: c, cssVisualViewport: v } = await cmd('Page.getLayoutMetrics');
  if (shot.fullPage) return fullPageTile(c, tileY, shot.dpr);
  const clip = { x: v.pageX, y: v.pageY, width: v.clientWidth, height: v.clientHeight, scale: 1 };
  const big = oversize(clip.width, clip.height, shot.dpr);
  return big ? fail(big) : { clip, extra: {} };
}

/**
 * The full-page tile starting at tileY (pure): its clip and the tile facts for the result, or a Failure. Within the
 * one-image limits at dpr: a very wide page is cut to the width that fits (and says so), and gets shorter tiles.
 * @param {{ width: number, height: number }} content
 * @param {unknown} tileY
 * @param {number} [dpr]
 */
function fullPageTile(content, tileY, dpr = 1) {
  const pageHeight = Math.round(content.height);
  const y = Math.max(0, Math.round(Number(tileY) || 0));
  if (y >= pageHeight) return fail(`tileY ${y} is past the page height ${pageHeight}`);
  const pageWidth = Math.round(content.width);
  const width = Math.max(1, Math.min(pageWidth, Math.floor(MAX_SIDE_PX / dpr)));
  const maxHeight = Math.max(1,
    Math.min(FULL_PAGE_MAX_HEIGHT, Math.floor(MAX_SIDE_PX / dpr), Math.floor(MAX_AREA_PX / (width * dpr * dpr))));
  const h = Math.min(pageHeight - y, maxHeight);
  const truncated = pageHeight > maxHeight ? { truncated: y + h < pageHeight } : {};
  const narrowed = width < pageWidth ? {
    truncatedWidth: true, warning: `the page is ${pageWidth} CSS px wide; only its left ${width} fit in one image`,
  } : {};
  return {
    clip: { x: 0, y, width, height: h, scale: 1 },
    extra: { pageHeight, tileY: y, tileHeight: h, ...truncated, ...narrowed },
  };
}

/**
 * Debugger refused (or missing, refusal says which): capture what the window shows. Only works for the visible active
 * tab, viewport only.
 * @param {number} tabId
 * @param {Shot} shot
 * @param {unknown} refusal
 */
async function captureVisibleWindow(tabId, shot, refusal) {
  const tab = await requireTab(tabId);
  const win = await getWindow(tab.windowId);
  if (!tab.active || win.state === 'minimized') {
    const missing = refusal instanceof DebuggerUnavailableError && refusal.reason === 'missing';
    return fail(`Screenshot: ${unavailableReason(refusal)}, so the only capture path is the visible window. The tab `
      + "must be visible; bringing it to front takes focus of the user's window and needs browser_action "
      + 'action=activate with allow_focus=true.', missing ? { unsupported: true } : {});
  }
  const opts = /** @type {chrome.extensionTypes.ImageDetails} */ ({ format: shot.format, ...shot.q });
  const url = await withTimeout(captureVisibleTab(tab.windowId, opts), CDP_MS, 'captureVisibleTab');
  // swallow: dpr is a nicety here. (Inline, not from page-src: the extension goldens record this call as the unnamed
  // function it is, and a page-src one has a name)
  const dpr = await runInPageMaybe(tabId, () => devicePixelRatio).catch(() => undefined);
  const unsupported = shot.fullPage ? ' (full_page unsupported here, viewport only)'
    : shot.crop ? ' (crop unsupported here, whole viewport)' : '';
  const mode = `captureVisibleTab${unsupported}`;
  return { data: url.split(',')[1], format: shot.format, fullPage: false, dpr, mode };
}

/**
 * setViewport (browser_set_viewport): width/height (dpr, mobile) set an emulated viewport, reset clears it, neither
 * reports it.
 * @param {SetViewportPayload} p
 */
export const setViewport = p => emulate(p.tabId, p);
