// In-page functions for the debugger attach (platform/cdp.js), run in the extension's isolated world of every frame:
// Chrome refuses the debugger on a tab that holds another extension's frame (a password manager's inline menu, say)
import { foreignFrames, frameUrl } from './lib/frames.js';

// How many other extensions' iframes this frame holds
export function countForeignFrames(own) {
  return foreignFrames(own).length;
}

// Remove them; the id of the extension each one was from
export function dropForeignFrames(own) {
  const frames = foreignFrames(own);
  for (const f of frames) f.remove();
  return frames.map(f => frameUrl(f).split('/')[2]);
}
