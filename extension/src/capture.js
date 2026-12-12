// --- Screenshots via the debugger, so background tabs work without activating them ---
import { withDebugger, inPage, evalValue, pageCall, isDebuggerUnavailable, isDebuggerMissing, unavailableReason } from './cdp.js';
import { saveScroll, restoreScroll, cropBox } from './page.js';
import { sleep, withTimeout, clampNumber, CDP_TIMEOUT_MS } from './util.js';
import { targetSelector, notFound } from './target.js';
import { getViewportOverride } from './viewport.js';
import { isVisibleMode } from './visible.js';

const OFFSCREEN_SHOT_TIMEOUT_MS = 20000;
// Past ~8k CSS px (16k device px at 2x) the GPU texture limit makes capture fail, and the image is 10MB+ anyway;
// taller pages are captured in tiles via tileY
const FULL_PAGE_MAX_HEIGHT = 8000;
// Hard limits for one image, in device px (CSS px x dpr). A capture renders its whole area at once, beyond the
// viewport too, and an oversized one can crash the whole browser (a CHECK in its main process): a larger request is
// refused, and a full-page tile made smaller, before the browser is asked
const MAX_SIDE_PX = 16384;
const MAX_AREA_PX = 64 * 1024 * 1024;
// CSS px: a clip offset beyond this is no place on any page
const MAX_CLIP_OFFSET = 1e6;
const FORMATS = ['jpeg', 'png'];

// What's wrong with capturing w x h CSS px at dpr in one image, or null
function oversize(w, h, dpr = 1) {
  const W = w * dpr, H = h * dpr;
  if (W <= MAX_SIDE_PX && H <= MAX_SIDE_PX && W * H <= MAX_AREA_PX) return null;
  return `capture area ${Math.round(w)}x${Math.round(h)} CSS px at dpr ${dpr} is too large for one image `
    + `(max ${MAX_SIDE_PX} device px per side, ${MAX_AREA_PX / 1048576}M px in all); `
    + 'crop a smaller element or clip, or use full_page (tiled)';
}

const rounded = b => ({ x: Math.round(b.x), y: Math.round(b.y), width: Math.round(b.width), height: Math.round(b.height) });
// A crop box (viewport CSS px plus the scroll offsets) as a capture clip in page coordinates
const pageClip = b => ({ x: b.x + b.sx, y: b.y + b.sy, width: b.width, height: b.height, scale: 1 });

export async function screenshotTab(tabId, p = {}) {
  if (typeof tabId !== 'number') return { error: 'tabId (number) required' };
  const { fullPage = false, format = 'jpeg' } = p;
  if (!FORMATS.includes(format)) return { error: `format must be one of ${FORMATS.join(', ')}` };
  const quality = Math.round(clampNumber(p.quality, 1, 100, 85));
  const target = captureTarget(p);
  if (target.error) return target;
  const shot = {
    ...target, fullPage, format, q: format === 'jpeg' ? { quality } : {}, crop: !fullPage && !!(target.selector || target.clip),
  };
  const viewport = getViewportOverride(tabId);
  try {
    return await withDebugger(tabId, async (cmd) => {
      // dpr: image px per CSS px, so callers (recordings) can map viewport coordinates onto the image
      const { vis, dpr, iw, ih } = await evalValue(cmd,
        '({ vis: document.visibilityState, dpr: devicePixelRatio, iw: innerWidth, ih: innerHeight })');
      shot.dpr = dpr;
      // The viewport itself (an emulated one too) must fit in one image before either path captures it
      const big = !fullPage && !shot.crop && oversize(iw, ih, dpr);
      if (big) return { error: big };
      // Emulated focus (hidden-tab input, paint) makes a background page report visible for the rest of the session,
      // and a plain capture of a tab that paints no frames hangs: trust 'visible' only for the active tab, or one
      // whose frames visible mode streams. Deliberately not util.js isPainting, which also wants the window focused:
      // while an agent works, its terminal has the focus, and the tab the user looks at would then always take the
      // offscreen path, which resizes that very page's viewport under their eyes. An active tab of an unfocused
      // window that is still on screen paints; a covered one is normally reported hidden by the browser's occlusion
      // tracking. The gap left (covered, and its visibility spoofed by emulated focus) costs a capture timeout, not
      // a hang
      const painting = isVisibleMode(tabId) || (await chrome.tabs.get(tabId)).active;
      const onScreen = vis === 'visible' && painting && !fullPage ? await captureOnScreen(cmd, shot) : null;
      const out = onScreen || await captureOffscreen(cmd, shot, p.tileY);
      return out.error ? out : { ...out, format, dpr, ...(viewport ? { viewport } : {}) };
    });
  } catch (e) {
    if (!isDebuggerUnavailable(e)) return { error: e.message };
    return captureVisibleWindow(tabId, shot, e);
  }
}

// What to crop to: the element (selector or ref) or the clip rectangle; both null for the whole view. A clip is
// checked here, before any CDP call: finite numbers, a non-empty box, small enough for one image
function captureTarget(p) {
  const selector = targetSelector(p);
  if (p.ref != null && !selector) return { error: `bad ref: ${p.ref}` };
  const clip = p.clip && typeof p.clip === 'object' ? p.clip : null;
  if (clip) {
    const { x = 0, y = 0, width: w, height: h } = clip;
    if (![w, h].every(n => typeof n === 'number' && Number.isFinite(n) && n > 0)) {
      return { error: 'clip is empty or malformed: it needs width and height > 0 (CSS px)' };
    }
    if (![x, y].every(n => typeof n === 'number' && Math.abs(n) <= MAX_CLIP_OFFSET)) {
      return { error: `clip x and y must be numbers within ±${MAX_CLIP_OFFSET} CSS px` };
    }
    const big = oversize(w, h);
    if (big) return { error: big };
  }
  return { selector, clip, notFound: notFound(p) };
}

// The crop box, measured in the page (scroll=true first scrolls a clipped element into view), or { error }; an
// element too big for one image (a whole long page) is refused here, before the capture
async function cropArea(cmd, shot, scroll) {
  const b = await evalValue(cmd, pageCall(cropBox, shot.selector || null, shot.clip, scroll));
  if (!b.error) {
    const big = oversize(b.width, b.height, shot.dpr);
    return big ? { error: big } : b;
  }
  if (b.error === 'not found') return { error: shot.notFound };
  return { error: b.error === 'empty box' ? 'crop area is empty (zero-size element or clip)' : b.error };
}

// A tab that paints: grab the composited frame as-is. No clip/captureBeyondViewport means no viewport
// emulation, so it's fast on long pages and never touches scroll positions. A crop already on screen also comes
// straight off the frame, no scrolling; null for an off-screen crop (captureOffscreen takes it)
async function captureOnScreen(cmd, shot) {
  if (!shot.crop) {
    const { data } = await cmd('Page.captureScreenshot', { format: shot.format, ...shot.q });
    return { data, fullPage: false };
  }
  const b = await cropArea(cmd, shot, false);
  if (b.error) return b;
  if (!b.inView) return null;
  const { data } = await cmd('Page.captureScreenshot', { format: shot.format, clip: pageClip(b), ...shot.q });
  return { data, fullPage: false, crop: rounded(b) };
}

// Hidden tab (it never produces a frame, so a plain capture hangs), full page, or an off-screen crop:
// render offscreen. That temporarily resizes the viewport, which clamps 100vh app-shell scrollers
// (Grafana, GCP) to the top, so every scroll position is saved first and put back afterwards
async function captureOffscreen(cmd, shot, tileY) {
  await cmd('Runtime.evaluate', { expression: pageCall(saveScroll) });
  let out, restored;
  try {
    out = await offscreenShot(cmd, shot, tileY);
  } finally {
    // Let the viewport return to its real size first, or the restore lands on the enlarged layout
    await sleep(150);
    restored = await cmd('Runtime.evaluate', { expression: pageCall(restoreScroll) }).then(() => true, () => false);
  }
  if (out.error || restored) return out;
  const warning = "the page's scroll positions may not have been put back after the capture";
  return { ...out, warning: out.warning ? `${out.warning}; ${warning}` : warning };
}

async function offscreenShot(cmd, shot, tileY) {
  let clip, extra = {};
  if (shot.crop) {
    const b = await cropArea(cmd, shot, true);
    if (b.error) return b;
    clip = pageClip(b);
    extra = { crop: rounded(b) };
  } else {
    const { cssContentSize: c, cssVisualViewport: v } = await cmd('Page.getLayoutMetrics');
    if (shot.fullPage) {
      const tile = fullPageTile(c, tileY, shot.dpr);
      if (tile.error) return tile;
      ({ clip, extra } = tile);
    } else {
      clip = { x: v.pageX, y: v.pageY, width: v.clientWidth, height: v.clientHeight, scale: 1 };
      const big = oversize(clip.width, clip.height, shot.dpr);
      if (big) return { error: big };
    }
  }
  // Offscreen capture renders the whole page even with a viewport clip, so long pages need more time
  const params = { format: shot.format, clip, captureBeyondViewport: true, ...shot.q };
  const { data } = await cmd('Page.captureScreenshot', params, OFFSCREEN_SHOT_TIMEOUT_MS);
  return { data, fullPage: shot.fullPage, ...extra };
}

// The full-page tile starting at tileY (pure): its clip and the tile facts for the result, or { error }. Within the
// one-image limits at dpr: a very wide page is cut to the width that fits (and says so), and gets shorter tiles
function fullPageTile(content, tileY, dpr = 1) {
  const pageHeight = Math.round(content.height);
  const y = Math.max(0, Math.round(+tileY || 0));
  if (y >= pageHeight) return { error: `tileY ${y} is past the page height ${pageHeight}` };
  const pageWidth = Math.round(content.width);
  const width = Math.max(1, Math.min(pageWidth, Math.floor(MAX_SIDE_PX / dpr)));
  const maxHeight = Math.max(1,
    Math.min(FULL_PAGE_MAX_HEIGHT, Math.floor(MAX_SIDE_PX / dpr), Math.floor(MAX_AREA_PX / (width * dpr * dpr))));
  const h = Math.min(pageHeight - y, maxHeight);
  const truncated = pageHeight > maxHeight ? { truncated: y + h < pageHeight } : {};
  const narrowed = width < pageWidth
    ? { truncatedWidth: true, warning: `the page is ${pageWidth} CSS px wide; only its left ${width} fit in one image` } : {};
  return { clip: { x: 0, y, width, height: h, scale: 1 }, extra: { pageHeight, tileY: y, tileHeight: h, ...truncated, ...narrowed } };
}

// Debugger refused (or missing, refusal says which): capture what the window shows. Only works for the visible active
// tab, viewport only
async function captureVisibleWindow(tabId, shot, refusal) {
  const tab = await chrome.tabs.get(tabId);
  const win = await chrome.windows.get(tab.windowId);
  if (!tab.active || win.state === 'minimized') {
    const missing = isDebuggerMissing(refusal);
    return {
      error: `Screenshot: ${unavailableReason(refusal)}, so the only capture path is the visible window. The tab must be visible; `
        + "bringing it to front takes focus of the user's window and needs browser_action action=activate with allow_focus=true.",
      ...(missing ? { unsupported: true } : {}),
    };
  }
  const url = await withTimeout(chrome.tabs.captureVisibleTab(tab.windowId, { format: shot.format, ...shot.q }), CDP_TIMEOUT_MS,
    'captureVisibleTab');
  const dpr = await inPage(tabId, () => devicePixelRatio).catch(() => undefined);
  const unsupported = shot.fullPage ? ' (full_page unsupported here, viewport only)'
    : shot.crop ? ' (crop unsupported here, whole viewport)' : '';
  return { data: url.split(',')[1], format: shot.format, fullPage: false, dpr, mode: `captureVisibleTab${unsupported}` };
}
