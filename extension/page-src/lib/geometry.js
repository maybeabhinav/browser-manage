// cropBox's units (screenshots): an element's box, scrolled into view when a scrolling ancestor clips it
import { deepQuery, shadowRoots } from './dom.js';

// e's parent, across an open shadow root to its host; null above <html>
export const parentAcross = e => e.parentElement ?? e.getRootNode().host ?? null;

// Whether a box overflows (it can scroll)
export const overflows = e => e.scrollHeight > e.clientHeight || e.scrollWidth > e.clientWidth;

// Whether a scrolling (or clipping) ancestor of e hides part of it (across open shadow roots)
export const scrollClipped = e => {
  const b = e.getBoundingClientRect();
  for (let p = parentAcross(e); p && p !== document.body && p !== document.documentElement; p = parentAcross(p)) {
    const cs = getComputedStyle(p);
    if (!/(auto|scroll|hidden|clip)/.test(cs.overflowX + cs.overflowY)) continue;
    const pb = p.getBoundingClientRect();
    if (b.top < pb.top || b.bottom > pb.bottom || b.left < pb.left || b.right > pb.right) return true;
  }
  return false;
};

// Tell the page now where its boxes are scrolled: a scroll event on each box that can matter (e given: its
// overflowing ancestors, across open shadow roots; none: every overflowing box, open shadow roots included), and on the
// document for the window. A hidden tab renders no frames, so a scroll made since its last one (ours into view, or an
// agent's script) is not told to the page until the capture renders one, and there the resize event the capture itself
// causes runs first (resize steps come before scroll steps): a pane that keeps itself pinned to the bottom (a chat's
// message list) snaps back before it hears of the scroll, and the box measured here shows its neighbour. The page's
// own handlers hear these events (CHANGES.md)
export const scrollsTold = e => {
  const { body, documentElement: root } = document;
  const boxes = [];
  if (e) for (let p = parentAcross(e); p; p = parentAcross(p)) boxes.push(p);
  else for (const r of shadowRoots()) boxes.push(...r.querySelectorAll('*'));
  for (const b of boxes) if (b !== body && b !== root && overflows(b)) b.dispatchEvent(new Event('scroll'));
  document.dispatchEvent(new Event('scroll', { bubbles: true }));
};

// The box of sel's element in viewport CSS px ({ error } when there is none). With scroll=true (an offscreen capture)
// an element hidden by a scrolling ancestor (app-shell containers) is scrolled into view first, and the page told of
// its ancestors' scroll; window-level offscreen positions don't need it, captureBeyondViewport reaches them
export const elementBox = (sel, scroll) => {
  const e = deepQuery(sel);
  if (!e) return { error: 'not found' };
  if (scroll && scrollClipped(e)) e.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  if (scroll) scrollsTold(e);
  const b = e.getBoundingClientRect();
  return { x: b.x, y: b.y, width: b.width, height: b.height };
};

// Whether a box (viewport CSS px) lies inside the viewport
export const inViewport = r => r.x >= 0 && r.y >= 0 && r.x + r.width <= innerWidth && r.y + r.height <= innerHeight;

// The page's scale (pinch zoom; an emulated mobile view without a viewport meta is zoomed out): an offscreen crop takes
// its clip alone only at 1, where a box in CSS px is the view's surface (capture.js)
export const pageScale = () => window.visualViewport?.scale ?? 1;

// A caller's clip as a box, x and y defaulting to 0
export const clipBox = clip => ({ x: +clip.x || 0, y: +clip.y || 0, width: +clip.width, height: +clip.height });
