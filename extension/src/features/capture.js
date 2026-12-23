// @ts-check
// Screenshots through the debugger, so background tabs work without activating them (screenshot), and viewport /
// device emulation (setViewport, services/viewport.js), which the captures report. One call captures one image; the
// server tiles a full page (at most MAX_TILES calls).
import {
  CDP_MS, FULL_PAGE_MAX_HEIGHT, MAX_AREA_PX, MAX_CLIP_OFFSET, MAX_SIDE_PX, OFFSCREEN_SHOT_MS,
} from '../gen/contract.js';
import { serialByKey, sleep, withTimeout } from '../core/async.js';
import {
  DebuggerUnavailableError, fail, isDebuggerUnavailable, isFailure, messageOf, unavailableReason,
} from '../core/errors.js';
import { MIB, clampNumber } from '../core/numbers.js';
import { evalIsolated, evalValue, pageCall, withDebugger } from '../platform/cdp.js';
import { runInPageMaybe } from '../platform/scripting.js';
import { canCaptureTab, captureTab, captureVisibleTab, getWindow, requireTab } from '../platform/tabs.js';
import { tellingDrops } from '../services/foreign-frames.js';
import { flaglessCapture, pumpFrameAt } from '../services/paint.js';
import { getViewportOverride, setViewport as emulate } from '../services/viewport.js';
import { isVisibleMode } from '../services/visible.js';
import { notFound, targetSelector } from '../services/targets.js';
import { cropBox, restoreScroll, saveScroll } from '../gen/page.js';

/** @typedef {import('../platform/cdp.js').Cmd} Cmd */
/** @typedef {import('../core/errors.js').Failure} Failure */
/** @typedef {import('../gen/contract.js').ScreenshotPayload} ScreenshotPayload */
/** @typedef {import('../gen/contract.js').SetViewportPayload} SetViewportPayload */
/**
 * @typedef {{ x: number, y: number, width: number, height: number, sx: number, sy: number, inView?: boolean,
 *   scale?: number }} Box
 */
/** @typedef {{ selector: string | null | undefined, clip: Record<string, any> | null, notFound: string }} Target */
/**
 * noFrames: not taken on screen first (onScreenFirst), so for a crop a tab that renders no frames of its own; frames
 * and mode: the settle frames made and how the offscreen capture was taken (the worker log's note)
 * @typedef {Target & { fullPage: boolean | null, format: string, q: { quality?: number }, crop: boolean,
 *   dpr?: number, beyondDpr?: number, noFrames?: boolean, frames?: number, mode?: string }} Shot
 */

const FORMATS = ['jpeg', 'png'];
// jpeg quality: the caller's, clamped into 1..100, else this
const QUALITY = Object.freeze({ min: 1, max: 100, value: 85 });
// After an offscreen capture the viewport returns to its real size first, or the scroll restore lands on the enlarged
// layout
const RESTORE_PAUSE_MS = 150;
// A hidden tab's element crop is measured again after each frame rendered for it, at most this many frames
const SETTLE_FRAMES = 2;
// A capture without captureBeyondViewport that doesn't answer this soon is taken again with it (paint.js
// flaglessCapture: a browser that renders no frame of a hidden tab for it costs this once, never a failure)
const FLAGLESS_MS = CDP_MS / 2;
// The tab's measures: visibility, dpr (image px per CSS px) and the viewport. Read in an isolated world: the size
// limits rest on them, and a page that redefined devicePixelRatio got an oversized capture that crashed the browser
const VIEWPORT_INFO = '({ vis: document.visibilityState, dpr: devicePixelRatio, iw: innerWidth, ih: innerHeight })';
// One offscreen capture of a tab at a time: each saves the page's scroll positions in the page's one slot and puts them
// back, so two at once (two agents, or a resend after a timeout) would leave the page scrolled. One that waited
// OFFSCREEN_SHOT_MS for its turn is refused instead (offscreenOf)
const offscreenQueue = serialByKey();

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

/**
 * The dpr the limits count for a capture reaching past the viewport. Measured: under a set_viewport dpr of 0.5 a
 * 30000x8000 page is captured whole, but in a tab zoomed out to 25% or 50% (its dpr is below 1 too) an image over the
 * limits in CSS px made the capture time out, so without an override dpr counts as at least 1.
 * @param {number} dpr
 * @param {unknown} viewport the tab's emulated one, if any
 */
const beyondDpr = (dpr, viewport) => (viewport ? dpr : Math.max(1, dpr));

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
export const screenshot = p => tellingDrops(onDrop => shoot(p, onDrop));

/**
 * @param {ScreenshotPayload} p
 * @param {import('../platform/cdp.js').OnDrop} onDrop
 * @returns {Promise<Record<string, any>>}
 */
async function shoot(p, onDrop) {
  const { tabId } = p;
  if (typeof tabId !== 'number') return fail('tabId (number) required');
  const shot = shotOf(p);
  if (isFailure(shot)) return shot;
  const viewport = getViewportOverride(tabId);
  try {
    return await withDebugger(tabId, cmd => captureWith(tabId, cmd, shot, { tileY: p.tileY, viewport }), { onDrop });
  } catch (e) {
    if (!isDebuggerUnavailable(e)) return fail(messageOf(e));
    // Answered, not thrown: the answer carries the warning for the frames removed (tellingDrops)
    return captureVisibleWindow(tabId, shot, e).catch(e2 => fail(messageOf(e2)));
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
  const { vis, dpr, iw, ih } = await evalIsolated(cmd, VIEWPORT_INFO);
  shot.dpr = dpr;
  shot.beyondDpr = beyondDpr(dpr, viewport);
  // The viewport itself (an emulated one too) must fit in one image before either path captures it
  const big = !shot.fullPage && !shot.crop && oversize(iw, ih, dpr);
  if (big) return fail(big);
  shot.noFrames = !(await onScreenFirst(tabId, vis, shot));
  const onScreen = shot.noFrames ? null : await captureOnScreen(cmd, shot);
  const out = onScreen || await offscreenOf(tabId, () => captureOffscreen(cmd, shot, tileY));
  // The path taken, for a live check in the worker's log (never in the reply)
  if (!isFailure(out)) console.debug(`screenshot tab ${tabId}: ${onScreen ? 'on screen' : shot.mode}`);
  return isFailure(out) ? out : { ...out, format: shot.format, dpr, ...(viewport ? { viewport } : {}) };
}

/**
 * fn in the tab's offscreen turn; a call that waited OFFSCREEN_SHOT_MS (one capture's own budget) for an earlier one is
 * refused, retryable, without touching the page: its capture after that wait could outlive the server's wait, which
 * would then resend it (screenshot's resend is safe) into the same queue.
 * @param {number} tabId
 * @param {() => Promise<Record<string, any> | Failure>} fn
 * @returns {Promise<Record<string, any> | Failure>}
 */
function offscreenOf(tabId, fn) {
  return new Promise((resolve, reject) => {
    let turn = 'waiting';
    const timer = setTimeout(() => {
      if (turn !== 'waiting') return;
      turn = 'refused';
      resolve(fail(`another capture of this tab is running (waited ${OFFSCREEN_SHOT_MS}ms for it); nothing captured: `
        + 'call it again', { retryable: true }));
    }, OFFSCREEN_SHOT_MS);
    offscreenQueue(tabId, () => {
      if (turn === 'refused') return undefined;
      turn = 'running';
      clearTimeout(timer);
      return fn().then(resolve, reject);
    });
  });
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
    const big = oversize(b.width, b.height, b.inView ? shot.dpr : shot.beyondDpr);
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
 * Hidden tab (it renders no frames of its own: a plain capture hung in Edge, bb2397a; a clip makes the browser render
 * one), full page, or an off-screen crop: render offscreen. captureBeyondViewport temporarily resizes the viewport,
 * which clamps 100vh app-shell scrollers (Grafana, GCP) to the top, so every scroll position is saved first and put
 * back afterwards, on every path (CP2). A box that lies inside the viewport (a crop after cropBox scrolled it in, the
 * view itself) is captured by its clip without that resize (offscreenShot).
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
  // A box inside the viewport is rendered by its clip alone. captureBeyondViewport emulates the view for the capture,
  // which fires a resize event in the frame it renders, before the page's own scroll handling: a list that keeps its
  // place on resize from scroll state it updates a frame late (a chat or virtual list, as in the Slack report) moved
  // after cropBox measured, and the crop showed its neighbour (R6-SHOT2); a viewport shot showed it moved
  const params = { format: shot.format, clip: area.clip, ...shot.q };
  const quick = area.inView ? await flaglessCapture(cmd, params, FLAGLESS_MS, 'screenshot') : null;
  const how = quick ? 'clip only' : `captureBeyondViewport${area.inView ? ' (clip only off or slow)' : ''}`;
  shot.mode = `offscreen, ${how}, ${shot.frames ?? 0} settle frame(s)`;
  // captureBeyondViewport renders the whole page even with a viewport clip, so long pages need more time
  const { data } = quick ?? await cmd('Page.captureScreenshot', { ...params, captureBeyondViewport: true },
    OFFSCREEN_SHOT_MS);
  return { data, fullPage: shot.fullPage, ...area.extra };
}

/**
 * Where the offscreen capture goes: { clip, extra (the result's crop or tile keys), inView (a crop inside the
 * viewport, or the view itself at page scale 1) }, or a Failure.
 * @param {Cmd} cmd
 * @param {Shot} shot
 * @param {unknown} tileY
 * @returns {Promise<{ clip: Record<string, number>, extra: Record<string, unknown>, inView?: boolean } | Failure>}
 */
async function offscreenClip(cmd, shot, tileY) {
  if (shot.crop) {
    const b = await settledCropArea(cmd, shot);
    // At page scale 1 only: zoomed, a box in CSS px isn't the view's surface, and the flag's larger view is kept
    if (isFailure(b)) return b;
    return { clip: pageClip(b), extra: { crop: rounded(b) }, inView: b.inView && (b.scale ?? 1) === 1 };
  }
  const { cssContentSize: c, cssVisualViewport: v } = await cmd('Page.getLayoutMetrics');
  if (shot.fullPage) return fullPageTile(c, tileY, shot.beyondDpr);
  const clip = { x: v.pageX, y: v.pageY, width: v.clientWidth, height: v.clientHeight, scale: 1 };
  const big = oversize(clip.width, clip.height, shot.dpr);
  return big ? fail(big) : { clip, extra: {}, inView: (v.scale ?? 1) === 1 };
}

/**
 * The offscreen crop's box: measured (scrolled into view), and an element's in a tab that renders no frames of its own
 * measured again (no scrolling) after a frame is rendered for it, until it stays put (at most SETTLE_FRAMES frames). A
 * hidden page hears of a scroll (cropBox's, or the agent's before the call) and runs its ResizeObserver and
 * requestAnimationFrame work only in its next frame, which was the capture's own: a list that settles then moved after
 * the measure, and the crop showed its neighbour (R6-SHOT3; the Slack report: of two identical crops the first was
 * shifted, the second right). A re-measure that fails keeps the box before it.
 * @param {Cmd} cmd
 * @param {Shot} shot
 * @returns {Promise<Box | Failure>}
 */
async function settledCropArea(cmd, shot) {
  const first = await cropArea(cmd, shot, true);
  if (isFailure(first) || !shot.noFrames || !shot.selector) return first;
  let b = first, rescroll = true;
  for (let i = 0; i < SETTLE_FRAMES; i++) {
    await pumpFrameAt(cmd, b.sx, b.sy);
    shot.frames = i + 1;
    const { box: again, scrolled } = await remeasure(cmd, shot, b, rescroll);
    rescroll &&= !scrolled;
    if (isFailure(again)) return b;
    // Scrolled in again: its page hears of that in the next frame, so one more if the cap allows
    const moved = scrolled || JSON.stringify(pageClip(again)) !== JSON.stringify(pageClip(b));
    b = again;
    if (!moved) break;
  }
  return b;
}

/**
 * The crop's box again after a frame: unscrolled, or, when the frame moved it out of the view it was in and rescroll
 * allows (once a call), scrolled back into view, so the capture doesn't take the flag at a box its pane clips.
 * @param {Cmd} cmd
 * @param {Shot} shot
 * @param {Box} b the box before the frame
 * @param {boolean} rescroll
 * @returns {Promise<{ box: Box | Failure, scrolled: boolean }>}
 */
async function remeasure(cmd, shot, b, rescroll) {
  const again = await cropArea(cmd, shot, false);
  const out = rescroll && b.inView && !isFailure(again) && !again.inView;
  return out ? { box: await cropArea(cmd, shot, true), scrolled: true } : { box: again, scrolled: false };
}

/**
 * The full-page tile starting at tileY (pure): its clip and the tile facts for the result, or a Failure. Within the
 * one-image limits at dpr (the shot's beyondDpr): a very wide page is cut to the width that fits (and says so), and
 * gets shorter tiles.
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
 * tab, viewport only; a browser with tabs.captureTab (Firefox) captures a background tab too.
 * @param {number} tabId
 * @param {Shot} shot
 * @param {unknown} refusal
 */
async function captureVisibleWindow(tabId, shot, refusal) {
  const opts = /** @type {chrome.extensionTypes.ImageDetails} */ ({ format: shot.format, ...shot.q });
  const tab = await requireTab(tabId);
  if (canCaptureTab()) {
    return undebugged(tabId, shot, 'captureTab', await withTimeout(captureTab(tabId, opts), CDP_MS, 'captureTab'));
  }
  const win = await getWindow(tab.windowId);
  if (!tab.active || win.state === 'minimized') {
    const missing = refusal instanceof DebuggerUnavailableError && refusal.reason === 'missing';
    return fail(`Screenshot: ${unavailableReason(refusal)}, so the only capture path is the visible window. The tab `
      + "must be visible; bringing it to front takes focus of the user's window and needs browser_action "
      + 'action=activate with allow_focus=true.', missing ? { unsupported: true } : {});
  }
  const url = await withTimeout(captureVisibleTab(tab.windowId, opts), CDP_MS, 'captureVisibleTab');
  return undebugged(tabId, shot, 'captureVisibleTab', url);
}

/**
 * The answer for an image taken without the debugger: the viewport only, whatever was asked for.
 * @param {number} tabId
 * @param {Shot} shot
 * @param {string} api what took it
 * @param {string} url the image as a data: URL
 */
async function undebugged(tabId, shot, api, url) {
  // swallow: dpr is a nicety here. (Inline, not from page-src: the extension goldens record this call as the unnamed
  // function it is, and a page-src one has a name)
  const dpr = await runInPageMaybe(tabId, () => devicePixelRatio).catch(() => undefined);
  const unsupported = shot.fullPage ? ' (full_page unsupported here, viewport only)'
    : shot.crop ? ' (crop unsupported here, whole viewport)' : '';
  const mode = `${api}${unsupported}`;
  return { data: url.split(',')[1], format: shot.format, fullPage: false, dpr, mode };
}

/**
 * setViewport (browser_set_viewport): width/height (dpr, mobile) set an emulated viewport, reset clears it, neither
 * reports it.
 * @param {SetViewportPayload} p
 */
export const setViewport = p => emulate(p.tabId, p);
