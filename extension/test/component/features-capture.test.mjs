// Run: node extension/test/component/features-capture.test.mjs
// features/capture.js (architecture.md §2.1 L3, §3.7) through dispatch on FakeChrome. CP1: a capture too big for one image (the
// contract's MAX_SIDE_PX per side, MAX_AREA_PX in all, at the page's dpr) is refused before Chrome is asked to render
// it, at the clip (before any debugger call), the viewport, the crop box or the hidden tab's view; a full-page tile is
// the tallest that fits those limits and FULL_PAGE_MAX_HEIGHT (an oversized capture can crash the whole browser). The
// tile count per call (MAX_TILES) is the server's loop (tools/capture.py), so its mutant M26 dies in WS5's tests: the
// extension captures one tile per call. CP2: an offscreen capture saves the page's scroll positions first and puts
// them back on every path (success, crop missing or too big, a tile past the page, a failing layout read or capture),
// warns when the restore itself failed, and leaves no emulation override behind; the on-screen path touches neither.
// Two offscreen captures of one tab never interleave their save and restore (the page holds one saved set) [R7-J-md6];
// one that waited OFFSCREEN_SHOT_MS for its turn is refused (retryable) instead of capturing that late.
import assert from 'node:assert';
import {
  CDP_MS, FULL_PAGE_MAX_HEIGHT, MAX_AREA_PX, MAX_CLIP_OFFSET, MAX_SIDE_PX, OFFSCREEN_SHOT_MS,
} from '../../src/gen/contract.js';
import { TINY_JPEG } from '../harness/fake-chrome.mjs';
import { startWorker, check, finish, sleep, text, someTabs } from './dispatch-kit.mjs';

// Tab 5: the user's, painting (active, window focused): the on-screen path. Tab 6: a background tab: offscreen
const world = { tabs: [{ ...someTabs(5, 5)[0], active: true }, ...someTabs(6, 6)], page: {}, cdp: {} };
const { fake, call } = await startWorker(world);

// Page.captureScreenshot's params as the worker sent them (FakeChrome's log keeps no params for it)
const shots = [];
const { sendCommand } = fake.chrome.debugger;
fake.chrome.debugger.sendCommand = (target, method, params) => {
  if (method === 'Page.captureScreenshot') shots.push(params);
  return sendCommand(target, method, params);
};

const oversize = (w, h, dpr = 1) => `capture area ${w}x${h} CSS px at dpr ${dpr} is too large for one image (max ${MAX_SIDE_PX} `
  + `device px per side, ${MAX_AREA_PX / (1024 * 1024)}M px in all); crop a smaller element or clip, or use full_page (tiled)`;
const SIDE_OF_AREA = Math.sqrt(MAX_AREA_PX);
const methodsSince = i => fake.log.slice(i).filter(e => e.api === 'debugger.sendCommand').map(e => e.method);
const captures = i => methodsSince(i).filter(m => m === 'Page.captureScreenshot').length;
// The page's answers for one check, then the defaults back
async function withPage(answers, fn, cdp = {}) {
  Object.assign(world.page, answers);
  Object.assign(world.cdp, cdp);
  try {
    return await fn();
  } finally {
    for (const k of Object.keys(answers)) delete world.page[k];
    for (const k of Object.keys(cdp)) delete world.cdp[k];
  }
}
const viewport = (dpr, iw = 1280, ih = 800) => ({ $byTab: { 5: { vis: 'visible', dpr, iw, ih }, 6: { vis: 'hidden', dpr, iw, ih } } });
const layout = (width, height) => ({ cssContentSize: { x: 0, y: 0, width, height },
  cssVisualViewport: { pageX: 0, pageY: 0, clientWidth: 1280, clientHeight: 800 } });

await check('[CP1] a clip too big for one image is refused before any debugger call; at the limits it is captured', async () => {
  const refused = [
    [{ width: MAX_SIDE_PX + 1, height: 1 }, oversize(MAX_SIDE_PX + 1, 1)],
    [{ width: 1, height: MAX_SIDE_PX + 1 }, oversize(1, MAX_SIDE_PX + 1)],
    [{ width: SIDE_OF_AREA, height: SIDE_OF_AREA + 1 }, oversize(SIDE_OF_AREA, SIDE_OF_AREA + 1)],
    [{ x: MAX_CLIP_OFFSET + 1, width: 10, height: 10 }, `clip x and y must be numbers within ±${MAX_CLIP_OFFSET} CSS px`],
    [{ y: -MAX_CLIP_OFFSET - 1, width: 10, height: 10 }, `clip x and y must be numbers within ±${MAX_CLIP_OFFSET} CSS px`],
    [{ width: 0, height: 10 }, 'clip is empty or malformed: it needs width and height > 0 (CSS px)'],
  ];
  for (const tabId of [5, 6]) {
    for (const [clip, error] of refused) {
      const i = fake.log.length;
      assert.strictEqual(text(await call('screenshot', { tabId, clip })), text({ error }), `tab ${tabId} ${text(clip)}`);
      assert.deepStrictEqual(fake.log.slice(i).filter(e => e.api.startsWith('debugger.')), [], `tab ${tabId} ${text(clip)}`);
    }
  }
  for (const clip of [{ width: MAX_SIDE_PX, height: 1 }, { width: SIDE_OF_AREA, height: SIDE_OF_AREA },
    { x: -MAX_CLIP_OFFSET, y: MAX_CLIP_OFFSET, width: 10, height: 10 }]) {
    const i = fake.log.length;
    const r = await call('screenshot', { tabId: 6, clip });
    assert.strictEqual(typeof r.data, 'string', `${text(clip)}: ${text(r).slice(0, 200)}`);
    assert.strictEqual(captures(i), 1, text(clip));
  }
});

await check('[CP1] a viewport too big for one image (an emulated one, at its dpr) is refused before any capture', async () => {
  for (const [dpr, iw] of [[1, MAX_SIDE_PX + 1], [2, MAX_SIDE_PX / 2 + 1]]) {
    await withPage({ viewportInfo: viewport(dpr, iw) }, async () => {
      for (const tabId of [5, 6]) {
        const i = fake.log.length;
        assert.strictEqual(text(await call('screenshot', { tabId })), text({ error: oversize(iw, 800, dpr) }), `tab ${tabId} dpr ${dpr}`);
        assert.strictEqual(captures(i), 0);
      }
    });
  }
  await withPage({ viewportInfo: viewport(2, MAX_SIDE_PX / 2) }, async () => {
    const i = fake.log.length;
    const r = await call('screenshot', { tabId: 5 });
    assert.strictEqual(r.dpr, 2, text(r).slice(0, 200));
    assert.strictEqual(captures(i), 1);
  });
});

await check('[CP1] a crop box too big for one image is refused before the capture, on and off screen', async () => {
  const box = { x: 0, y: 0, width: MAX_SIDE_PX + 1, height: 10, sx: 0, sy: 0, inView: true };
  await withPage({ cropBox: box }, async () => {
    for (const tabId of [5, 6]) {
      const i = fake.log.length;
      assert.strictEqual(text(await call('screenshot', { tabId, selector: '#hero' })),
        text({ error: oversize(MAX_SIDE_PX + 1, 10) }), `tab ${tabId}`);
      assert.strictEqual(captures(i), 0, `tab ${tabId}`);
    }
  });
});

await check('[CP1] a hidden tab\'s view too big for one image is refused before the capture', async () => {
  const big = { cssContentSize: { x: 0, y: 0, width: 1280, height: 2000 },
    cssVisualViewport: { pageX: 0, pageY: 0, clientWidth: MAX_SIDE_PX + 1, clientHeight: 800 } };
  await withPage({}, async () => {
    const i = fake.log.length;
    assert.strictEqual(text(await call('screenshot', { tabId: 6 })), text({ error: oversize(MAX_SIDE_PX + 1, 800) }));
    assert.strictEqual(captures(i), 0);
  }, { 'Page.getLayoutMetrics': big });
});

// A full-page tile's height fits every limit, and one more CSS px wouldn't (or the page ends there)
function assertTallestTile(r, { width, height, dpr, tileY = 0 }) {
  const w = Math.min(width, Math.floor(MAX_SIDE_PX / dpr));
  const fits = h => h <= FULL_PAGE_MAX_HEIGHT && h * dpr <= MAX_SIDE_PX && h * dpr * w * dpr <= MAX_AREA_PX;
  assert.ok(fits(r.tileHeight), `tile ${r.tileHeight} px at dpr ${dpr}, width ${w}: over a limit`);
  assert.ok(r.tileY + r.tileHeight === height || !fits(r.tileHeight + 1), `tile ${r.tileHeight} px is not the tallest that fits`);
  assert.deepStrictEqual([r.pageHeight, r.tileY], [height, tileY]);
  const sent = shots.at(-1);
  assert.deepStrictEqual([sent.clip.y, sent.clip.height, sent.clip.width], [tileY, r.tileHeight, w], 'the clip sent');
  assert.strictEqual(sent.captureBeyondViewport, true);
}

await check('[CP1] a full-page tile is the tallest that fits FULL_PAGE_MAX_HEIGHT and the one-image limits', async () => {
  const rows = [
    { width: 1280, height: FULL_PAGE_MAX_HEIGHT, dpr: 1, truncated: undefined },
    { width: 1280, height: FULL_PAGE_MAX_HEIGHT + 1, dpr: 1, truncated: true },
    { width: 1280, height: FULL_PAGE_MAX_HEIGHT + 1, dpr: 1, tileY: FULL_PAGE_MAX_HEIGHT, truncated: false },
    { width: 1280, height: 3 * FULL_PAGE_MAX_HEIGHT, dpr: 2, truncated: true },
    { width: 1280, height: 3 * FULL_PAGE_MAX_HEIGHT, dpr: 4, truncated: true },
    { width: 1280, height: 1000, dpr: 1, truncated: undefined },
  ];
  for (const row of rows) {
    await withPage({ viewportInfo: viewport(row.dpr) }, async () => {
      const r = await call('screenshot', { tabId: 6, fullPage: true, tileY: row.tileY });
      assert.strictEqual(typeof r.data, 'string', `${text(row)}: ${text(r).slice(0, 200)}`);
      assertTallestTile(r, row);
      assert.strictEqual(r.truncated, row.truncated, `${text(row)}: truncated ${r.truncated}`);
    }, { 'Page.getLayoutMetrics': layout(row.width, row.height) });
  }
});

await check('[CP1] a page wider than one image is cut to the width that fits, and says so', async () => {
  const width = 2 * MAX_SIDE_PX;
  await withPage({}, async () => {
    const r = await call('screenshot', { tabId: 6, fullPage: true });
    assert.strictEqual(r.truncatedWidth, true, text(r).slice(0, 300));
    assert.strictEqual(r.warning, `the page is ${width} CSS px wide; only its left ${MAX_SIDE_PX} fit in one image`);
    assertTallestTile(r, { width, height: 3 * FULL_PAGE_MAX_HEIGHT, dpr: 1 });
  }, { 'Page.getLayoutMetrics': layout(width, 3 * FULL_PAGE_MAX_HEIGHT) });
});

await check('[R8-F1] [CP1] the dpr and viewport the limits use are read in an isolated world, never in the page\'s own', async () => {
  for (const tabId of [5, 6]) {
    const sent = [];
    const { sendCommand } = fake.chrome.debugger;
    fake.chrome.debugger.sendCommand = (t, method, params) => { sent.push({ method, params }); return sendCommand(t, method, params); };
    try {
      await withPage({}, async () => { await call('screenshot', { tabId }); },
        { 'Page.getFrameTree': { frameTree: { frame: { id: 'F1' } } }, 'Page.createIsolatedWorld': { executionContextId: 77 } });
    } finally { fake.chrome.debugger.sendCommand = sendCommand; }
    assert.strictEqual(sent.find(c => c.method === 'Page.createIsolatedWorld')?.params.frameId, 'F1', `tab ${tabId}`);
    const measures = sent.filter(c => c.method === 'Runtime.evaluate' && c.params.expression.includes('devicePixelRatio'));
    assert.deepStrictEqual(measures.map(c => c.params.contextId), [77], `tab ${tabId}`);
  }
});

await check('[R8-F1] [CP1] a tile is at most the one-image limits in CSS px too, however small the dpr', async () => {
  await withPage({ viewportInfo: viewport(0.01) }, async () => {
    const r = await call('screenshot', { tabId: 6, fullPage: true });
    assertTallestTile(r, { width: 120000, height: 3 * FULL_PAGE_MAX_HEIGHT, dpr: 1 });
    assert.strictEqual(r.truncatedWidth, true);
  }, { 'Page.getLayoutMetrics': layout(120000, 3 * FULL_PAGE_MAX_HEIGHT) });
});

await check('[R8-R1] [CP1] under a set_viewport dpr below 1 the limits are device px at that dpr: a 30000 px page and crop are captured whole', async () => {
  const box = { x: 0, y: 0, width: 30000, height: 8000, sx: 0, sy: 0, inView: false };
  const info = { vis: 'hidden', dpr: 0.5, iw: 1000, ih: 800 };
  await withPage({ viewportInfo: info, cropBox: box }, async () => {
    await call('setViewport', { tabId: 6, width: 1000, height: 800, dpr: 0.5 });
    try {
      const r = await call('screenshot', { tabId: 6, fullPage: true });
      assert.strictEqual(r.truncatedWidth, undefined, text(r).slice(0, 300));
      assertTallestTile(r, { width: 30000, height: 8000, dpr: 0.5 });
      const crop = await call('screenshot', { tabId: 6, selector: '#big' });
      assert.strictEqual(typeof crop.data, 'string', text(crop).slice(0, 300));
    } finally {
      await call('setViewport', { tabId: 6, reset: true });
    }
  }, { 'Page.getLayoutMetrics': layout(30000, 8000) });
});

await check('[R8-B2] [CP1] in a zoomed-out tab (dpr below 1, no override) a crop past the viewport counts dpr as 1; one inside it doesn\'t', async () => {
  const box = { x: 0, y: 0, width: MAX_SIDE_PX + 1, height: 100, sx: 0, sy: 0, inView: false };
  await withPage({ viewportInfo: viewport(0.25), cropBox: box }, async () => {
    for (const tabId of [5, 6]) {
      const i = fake.log.length;
      assert.strictEqual(text(await call('screenshot', { tabId, selector: '#big' })), text({ error: oversize(MAX_SIDE_PX + 1, 100) }));
      assert.strictEqual(captures(i), 0, `tab ${tabId}`);
    }
  });
  await withPage({ viewportInfo: viewport(0.25), cropBox: { ...box, inView: true } }, async () => {
    const r = await call('screenshot', { tabId: 5, selector: '#big' });
    assert.strictEqual(typeof r.data, 'string', text(r).slice(0, 300));
  });
});

// The scroll save/restore of one call: [saves, restores, restore after the last capture and the save]
function scrollSteps(i) {
  const steps = fake.log.slice(i).filter(e => e.fn === 'saveScroll' || e.fn === 'restoreScroll' || e.method === 'Page.captureScreenshot')
    .map(e => e.fn ?? 'capture');
  const save = steps.indexOf('saveScroll'), restore = steps.lastIndexOf('restoreScroll');
  const lastCapture = steps.lastIndexOf('capture');
  return { saves: steps.filter(s => s === 'saveScroll').length, restores: steps.filter(s => s === 'restoreScroll').length,
    ordered: save >= 0 && restore > save && restore > lastCapture, steps };
}
// Emulation overrides set during a call and not cleared after
const overridesLeft = i => {
  const m = methodsSince(i);
  const set = m.filter(x => x === 'Emulation.setDeviceMetricsOverride').length;
  const cleared = m.filter(x => x === 'Emulation.clearDeviceMetricsOverride').length;
  return set - cleared;
};

const OFFSCREEN_PATHS = [
  ['a plain hidden-tab capture', {}, {}, {}, r => typeof r.data === 'string'],
  ['a full-page tile', { fullPage: true }, {}, {}, r => typeof r.data === 'string'],
  ['a crop', { selector: '#hero' }, {}, {}, r => r.crop?.width === 100],
  ['a crop not found', { selector: '#nope' }, { cropBox: { error: 'not found' } }, {},
    r => r.error === 'selector not found: #nope'],
  ['a crop too big', { selector: '#hero' }, { cropBox: { x: 0, y: 0, width: MAX_SIDE_PX + 1, height: 1, sx: 0, sy: 0,
    inView: true } }, {}, r => r.error === oversize(MAX_SIDE_PX + 1, 1)],
  ['a tile past the page', { fullPage: true, tileY: 5000 }, {}, { 'Page.getLayoutMetrics': layout(1280, 2000) },
    r => r.error === 'tileY 5000 is past the page height 2000'],
  ['a failing layout read', {}, {}, { 'Page.getLayoutMetrics': { $error: 'Target crashed' } }, r => r.error === 'Target crashed'],
  ['a failing capture', {}, {}, { 'Page.captureScreenshot': { $error: 'Unable to capture screenshot' } },
    r => r.error === 'Unable to capture screenshot'],
];

for (const [name, payload, page, cdp, ok] of OFFSCREEN_PATHS) {
  await check(`[CP2] offscreen, ${name}: the scroll positions are saved first and put back after`, async () => {
    await withPage(page, async () => {
      const i = fake.log.length;
      const r = await call('screenshot', { tabId: 6, ...payload });
      assert.ok(ok(r), `answer: ${text(r).slice(0, 300)}`);
      const s = scrollSteps(i);
      assert.deepStrictEqual([s.saves, s.restores, s.ordered], [1, 1, true], s.steps.join(' → '));
      assert.strictEqual(overridesLeft(i), 0, 'an emulation override was left behind');
      assert.ok(!('warning' in r) || !/scroll positions/.test(r.warning), r.warning);
    }, cdp);
  });
}

await check('[CP2] an off-screen crop of the painting tab goes offscreen, and is put back there too', async () => {
  // Below the window's fold: cropBox scrolls no window, so it is still out of view when measured for the capture
  const box = { x: 0, y: 900, width: 100, height: 50, sx: 0, sy: 0 };
  await withPage({ cropBox: { ...box, inView: false } }, async () => {
    const i = fake.log.length;
    const r = await call('screenshot', { tabId: 5, selector: '#below' });
    assert.strictEqual(typeof r.data, 'string', text(r).slice(0, 300));
    const s = scrollSteps(i);
    assert.deepStrictEqual([s.saves, s.restores, s.ordered], [1, 1, true], s.steps.join(' → '));
    assert.strictEqual(shots.at(-1).captureBeyondViewport, true, 'the capture went offscreen');
  });
});

await check('[CP2] [R6-SHOT2] an offscreen crop inside the viewport is captured by its clip alone (no '
  + 'captureBeyondViewport, whose resize lets the page move it after the measure); one past the viewport keeps it', async () => {
  const box = { x: 10, y: 20, width: 100, height: 50, sx: 0, sy: 300 };
  for (const [inView, beyond] of [[true, undefined], [false, true]]) {
    for (const p of [{ selector: '#hero' }, { clip: { x: 10, y: 20, width: 100, height: 50 } }]) {
      await withPage({ cropBox: { ...box, inView } }, async () => {
        const r = await call('screenshot', { tabId: 6, ...p });
        assert.deepStrictEqual(r.crop, { x: 10, y: 20, width: 100, height: 50 }, text(r).slice(0, 300));
        const sent = shots.at(-1);
        assert.deepStrictEqual(sent.clip, { x: 10, y: 320, width: 100, height: 50, scale: 1 }, 'in page coordinates');
        assert.strictEqual(sent.captureBeyondViewport, beyond, `inView ${inView}, ${text(p)}`);
      });
    }
  }
  // Zoomed (page scale not 1): the hidden tab's crop keeps the flag; the painting tab's in-view crop stays on screen
  await withPage({ cropBox: { ...box, inView: true, scale: 0.5 } }, async () => {
    await call('screenshot', { tabId: 6, selector: '#hero' });
    assert.strictEqual(shots.at(-1).captureBeyondViewport, true, 'hidden tab, scale 0.5');
    const i = fake.log.length;
    await call('screenshot', { tabId: 5, selector: '#hero' });
    assert.strictEqual(shots.at(-1).captureBeyondViewport, undefined, 'painting tab, scale 0.5');
    assert.deepStrictEqual(fake.log.slice(i).filter(e => e.fn === 'saveScroll'), [], 'painting tab went offscreen');
  });
  // A hidden tab's view is in view by itself: by its clip alone too, unless the page is zoomed (scale not 1)
  for (const [scale, beyond] of [[undefined, undefined], [1, undefined], [0.5, true]]) {
    const metrics = { ...layout(1280, 2000), cssVisualViewport: { pageX: 0, pageY: 300, clientWidth: 1280,
      clientHeight: 800, ...(scale === undefined ? {} : { scale }) } };
    await withPage({}, async () => {
      assert.strictEqual(typeof (await call('screenshot', { tabId: 6 })).data, 'string');
      assert.deepStrictEqual(shots.at(-1).clip, { x: 0, y: 300, width: 1280, height: 800, scale: 1 });
      assert.strictEqual(shots.at(-1).captureBeyondViewport, beyond, `scale ${scale}`);
    }, { 'Page.getLayoutMetrics': metrics });
  }
});

await check('[CP2] [R6-SHOT3] a hidden tab\'s element crop is measured again (no scrolling) after a frame is rendered for '
  + 'it (a 1x1 capture without captureBeyondViewport), once more if it moved, and captured by the last box', async () => {
  const box = y => ({ x: 10, y, width: 100, height: 50, sx: 0, sy: 300, inView: true });
  const clipAt = y => ({ x: 10, y: y + 300, width: 100, height: 50, scale: 1 });
  const pump = { format: 'jpeg', quality: 1, clip: { x: 0, y: 300, width: 1, height: 1, scale: 1 } };
  // [cropBox's answers, its scroll arguments, frames rendered, the capture's clip]: settled after one frame; still
  // moving after two (the cap); a re-measure that fails (the box before it); a frame that moved it out of view
  // (scrolled in again, once, and one more frame)
  const rows = [[[box(20), box(150), box(150)], [true, false, false], 2, clipAt(150)],
    [[box(20), box(150), box(280)], [true, false, false], 2, clipAt(280)],
    [[box(20), { error: 'not found' }], [true, false], 1, clipAt(20)],
    [[box(20), { ...box(-200), inView: false }, box(20), box(20)], [true, false, true, false], 2, clipAt(20)]];
  // Then the tab that paints, its crop out of view on screen and scrolled into view offscreen: by its clip alone, no
  // frame made (the tab makes its own)
  const outOfView = { ...box(20), inView: false };
  const notes = [], { debug } = console;
  console.debug = (...a) => notes.push(a.join(' '));
  try {
    await withPage({ cropBox: { $seq: [...rows.flatMap(([answers]) => answers), outOfView, box(20)] } }, async () => {
      for (const [, scrollArgs, frames, clip] of rows) {
        const i = fake.log.length, s = shots.length;
        const r = await call('screenshot', { tabId: 6, selector: '#hero' });
        assert.deepStrictEqual(r.crop, { x: 10, y: clip.y - 300, width: 100, height: 50 }, text(r).slice(0, 300));
        const scrolls = fake.log.slice(i).filter(e => e.fn === 'cropBox').map(e => e.args[2]);
        assert.deepStrictEqual(scrolls, scrollArgs, 'measured, then again unscrolled');
        assert.deepStrictEqual(shots.slice(s), [...Array(frames).fill(pump), { format: 'jpeg', quality: 85, clip }]);
        assert.strictEqual(notes.at(-1), `screenshot tab 6: offscreen, clip only, ${frames} settle frame(s)`);
      }
      const i = fake.log.length, s = shots.length;
      assert.strictEqual(typeof (await call('screenshot', { tabId: 5, selector: '#below' })).data, 'string');
      assert.deepStrictEqual(fake.log.slice(i).filter(e => e.fn === 'cropBox').map(e => e.args[2]), [false, true]);
      assert.deepStrictEqual(shots.slice(s), [{ format: 'jpeg', quality: 85, clip: clipAt(20) }]);
    });
  } finally {
    console.debug = debug;
  }
  // A clip (nothing to follow): measured once, no frame made
  await withPage({ cropBox: box(20) }, async () => {
    const i = fake.log.length, s = shots.length;
    assert.strictEqual(typeof (await call('screenshot', { tabId: 6, clip: { x: 10, y: 20, width: 100, height: 50 } })).data,
      'string');
    assert.deepStrictEqual(fake.log.slice(i).filter(e => e.fn === 'cropBox').map(e => e.args[2]), [true]);
    assert.strictEqual(shots.length - s, 1, 'one capture, no frame');
  });
});

await check('[CP2] a restore that fails warns on a capture that worked; a failed capture keeps its own error', async () => {
  await withPage({ restoreScroll: { $error: 'Execution context was destroyed' } }, async () => {
    const r = await call('screenshot', { tabId: 6 });
    assert.strictEqual(typeof r.data, 'string', text(r).slice(0, 300));
    assert.strictEqual(r.warning, "the page's scroll positions may not have been put back after the capture");
    await withPage({}, async () => {
      assert.strictEqual(text(await call('screenshot', { tabId: 6 })), text({ error: 'Unable to capture screenshot' }));
    }, { 'Page.captureScreenshot': { $error: 'Unable to capture screenshot' } });
  });
});

await check('[CP2] the on-screen path (the painting tab, its view or a crop in view) touches no scroll position', async () => {
  for (const p of [{}, { selector: '#hero' }, { clip: { x: 0, y: 0, width: 50, height: 50 } }]) {
    const i = fake.log.length;
    const r = await call('screenshot', { tabId: 5, ...p });
    assert.strictEqual(typeof r.data, 'string', `${text(p)}: ${text(r).slice(0, 200)}`);
    assert.strictEqual(shots.at(-1).captureBeyondViewport, undefined, `${text(p)} went offscreen`);
    assert.deepStrictEqual(fake.log.slice(i).filter(e => e.fn === 'saveScroll' || e.fn === 'restoreScroll'), [], text(p));
  }
});

// Captures without the flag are turned off for the rest of this worker by the last check: these two come last
const SLOW = `screenshot: no answer without captureBeyondViewport in ${CDP_MS / 2}ms; taken with it this time`;
await check('[CP2] [R6-SHOT3] a capture without captureBeyondViewport that answers after CDP_MS / 2 (a slow frame) is '
  + 'taken again with it this time, and leaves such captures on', async () => {
  const notes = [], { debug } = console;
  console.debug = (...a) => notes.push(a.join(' '));
  fake.hold('Page.captureScreenshot');
  try {
    const s = shots.length;
    const pending = call('screenshot', { tabId: 6 });
    await sleep(CDP_MS / 2 + 1);
    assert.deepStrictEqual(shots.slice(s).map(p => p.captureBeyondViewport), [undefined, true], 'the flagged one sent');
    fake.release('Page.captureScreenshot');
    assert.strictEqual((await pending).data, TINY_JPEG);
    await sleep(OFFSCREEN_SHOT_MS);
    const later = shots.length;
    assert.strictEqual(typeof (await call('screenshot', { tabId: 6 })).data, 'string');
    assert.deepStrictEqual(shots.slice(later).map(p => p.captureBeyondViewport), [undefined], 'still without the flag');
    assert.deepStrictEqual(notes, [SLOW, 'screenshot tab 6: offscreen, captureBeyondViewport (clip only off or slow), 0 '
      + 'settle frame(s)', 'screenshot tab 6: offscreen, clip only, 0 settle frame(s)']);
  } finally {
    console.debug = debug;
  }
});

await check('[CP2] [R6-SHOT3] one that never answers (none by OFFSCREEN_SHOT_MS) turns them off for this worker\'s '
  + 'life, said in its log: from then on every capture and frame pump uses the flag', async () => {
  const notes = [], { debug } = console;
  console.debug = (...a) => notes.push(a.join(' '));
  try {
    await withPage({}, async () => {
      let s = shots.length;
      const r = await call('screenshot', { tabId: 6 });
      assert.strictEqual(r.data, TINY_JPEG, text(r).slice(0, 300));
      assert.deepStrictEqual(shots.slice(s).map(p => p.captureBeyondViewport), [undefined, true]);
      await sleep(OFFSCREEN_SHOT_MS);
      assert.deepStrictEqual(notes, [SLOW, 'screenshot tab 6: offscreen, captureBeyondViewport (clip only off or slow), '
        + `0 settle frame(s)`, `screenshot: none in ${OFFSCREEN_SHOT_MS}ms either; captures use the flag from now on`]);
      s = shots.length;
      assert.strictEqual(typeof (await call('screenshot', { tabId: 6, selector: '#hero' })).data, 'string');
      assert.deepStrictEqual(shots.slice(s).map(p => [p.clip.width, p.captureBeyondViewport]), [[1, true], [100, true]]);
    }, { 'Page.captureScreenshot': { $seq: [{ $hang: true }, { data: TINY_JPEG }] } });
  } finally {
    console.debug = debug;
  }
});

const saves = i => scrollSteps(i).steps.filter(st => st !== 'capture');
await check('[CP2] [R7-J-md6] two offscreen captures of one tab at once run one after the other: the second saves the '
  + 'scroll positions only once the first put them back', async () => {
  const i = fake.log.length;
  fake.hold('Page.captureScreenshot');
  let answers;
  try {
    const both = [call('screenshot', { tabId: 6 }), call('screenshot', { tabId: 6, selector: '#hero' })];
    await sleep(100);
    assert.deepStrictEqual(saves(i), ['saveScroll'], 'the second capture saved over the first one\'s set');
    fake.release('Page.captureScreenshot');
    answers = await Promise.all(both);
  } finally {
    fake.release('Page.captureScreenshot');
  }
  assert.deepStrictEqual(answers.map(r => typeof r.data), ['string', 'string'], text(answers).slice(0, 300));
  assert.deepStrictEqual(saves(i), ['saveScroll', 'restoreScroll', 'saveScroll', 'restoreScroll']);
});

await check('[CP2] [R7-J-md6] a capture that waited OFFSCREEN_SHOT_MS for an earlier one of its tab is refused, '
  + 'retryable, without touching the page', async () => {
  const i = fake.log.length;
  fake.hold('Page.captureScreenshot');
  let first, second, took;
  try {
    first = call('screenshot', { tabId: 6 });
    await sleep(50);
    const t0 = Date.now();
    second = await call('screenshot', { tabId: 6, selector: '#hero' });
    took = Date.now() - t0;
  } finally {
    fake.release('Page.captureScreenshot');
  }
  await first;
  assert.deepStrictEqual(second, { error: `another capture of this tab is running (waited ${OFFSCREEN_SHOT_MS}ms for `
    + 'it); nothing captured: call it again', retryable: true });
  assert.ok(took >= OFFSCREEN_SHOT_MS && took < OFFSCREEN_SHOT_MS + 1000, `answered after ${took}ms`);
  assert.deepStrictEqual(saves(i), ['saveScroll', 'restoreScroll'], 'the refused capture touched the page\'s scroll');
});

finish('features-capture.test');
