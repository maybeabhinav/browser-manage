// cropBox's units (screenshots): an element's box, scrolled into view when a scrolling ancestor clips it
import { deepQuery } from './dom.js';

// Whether a scrolling (or clipping) ancestor of e hides part of it
export const scrollClipped = e => {
  const b = e.getBoundingClientRect();
  for (let p = e.parentElement; p && p !== document.body && p !== document.documentElement; p = p.parentElement) {
    const cs = getComputedStyle(p);
    if (!/(auto|scroll|hidden|clip)/.test(cs.overflowX + cs.overflowY)) continue;
    const pb = p.getBoundingClientRect();
    if (b.top < pb.top || b.bottom > pb.bottom || b.left < pb.left || b.right > pb.right) return true;
  }
  return false;
};

// The box of sel's element in viewport CSS px ({ error } when there is none). With scroll=true an element hidden by a
// scrolling ancestor (app-shell containers) is scrolled into view first; window-level offscreen positions don't need
// it, captureBeyondViewport reaches them
export const elementBox = (sel, scroll) => {
  const e = deepQuery(sel);
  if (!e) return { error: 'not found' };
  if (scroll && scrollClipped(e)) e.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  const b = e.getBoundingClientRect();
  return { x: b.x, y: b.y, width: b.width, height: b.height };
};

// A caller's clip as a box, x and y defaulting to 0
export const clipBox = clip => ({ x: +clip.x || 0, y: +clip.y || 0, width: +clip.width, height: +clip.height });
