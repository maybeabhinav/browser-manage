// @ts-check
// The service worker's entry: the native port to the host, messages from the popup and other extension pages (the same
// dispatch, with ctx.source 'popup'), and the alarms. Importing dispatch loads every feature, so their listeners
// register at once (MV3 delivers the event that woke the worker right after this module ran).
import { dispatch } from './dispatch.js';
import { isAction } from './registry.js';
import { identify } from './features/profile.js';
import { runCheckpoint } from './features/tracking/reports.js';
import { startNative } from './platform/native.js';

// MV3 keepalive: an alarm this often wakes the worker before its 30s idle suspend (Chrome may round alarm periods up to
// 30s; the open native port keeps the worker alive on its own as well)
const KEEPALIVE_S = 20;
const SECONDS_PER_MINUTE = 60;
// The periodic checkpoint (tabs still open count as survived)
const CHECKPOINT_MINUTES = 30;

// Messages from the popup and other extension pages, through the same dispatch as native calls (same guards; a failing
// action replies { error }, so the popup can tell a failure from an empty result). Unknown actions get no reply, nor
// does a sender that isn't one of this extension's own pages (a script in a web page's tab): only the human at the
// popup runs as the popup
const OWN_PAGES = chrome.runtime.getURL('/');
chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (!isAction(message?.action) || !String(sender?.url ?? '').startsWith(OWN_PAGES)) return undefined;
  const { action, ...payload } = message;
  dispatch(action, payload, { source: 'popup', sender }).then(sendResponse);
  return true;
});

chrome.alarms.create('keepalive', { periodInMinutes: KEEPALIVE_S / SECONDS_PER_MINUTE });

/**
 * The checkpoint alarm, made only when there is none with its period: create replaces an alarm of that name and
 * restarts its period, so a worker started more often than that (no host, frequent wakes) would never reach one.
 */
async function checkpointAlarm() {
  try {
    if ((await chrome.alarms.get('checkpoint'))?.periodInMinutes === CHECKPOINT_MINUTES) return;
  } catch {
    // swallow: an alarm that can't be looked up is made again (its period restarts, as on every start before)
  }
  chrome.alarms.create('checkpoint', { periodInMinutes: CHECKPOINT_MINUTES });
}
checkpointAlarm();
chrome.alarms.onAlarm.addListener(async alarm => {
  // Reconnect the native port if it dropped (the alarm itself is what keeps the worker awake)
  if (alarm.name === 'keepalive') startNative(dispatch, identify);
  // Logged: a failed tab query must not be an unhandled rejection
  if (alarm.name === 'checkpoint') await runCheckpoint().catch(e => console.error('checkpoint failed', e));
});

startNative(dispatch, identify);
console.log('Tab Manager extension loaded');

// The worker's dispatch, for the extension goldens' replay (test/harness/golden.mjs imports this module and calls it)
export { dispatch };
