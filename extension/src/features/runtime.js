// @ts-check
// The extension itself: ping (is it alive) and reloadExtension (browser_reload_extension).
import { reloadExtensionSoon } from '../platform/runtime.js';

// The reload waits this long, so the ack reaches the host before the worker goes
const RELOAD_DELAY_MS = 200;

/** ping: the extension answers. */
export const ping = () => 'pong';

/** reloadExtension: ack now, reload once the reply is out. */
export function reloadExtension() {
  reloadExtensionSoon(RELOAD_DELAY_MS);
  return { reloading: true };
}
