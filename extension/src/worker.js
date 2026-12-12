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
// action replies { error }, so the popup can tell a failure from an empty result). Unknown actions get no reply
chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (!isAction(message?.action)) return undefined;
  const { action, ...payload } = message;
  dispatch(action, payload, { source: 'popup', sender }).then(sendResponse);
  return true;
});

chrome.alarms.create('keepalive', { periodInMinutes: KEEPALIVE_S / SECONDS_PER_MINUTE });
chrome.alarms.create('checkpoint', { periodInMinutes: CHECKPOINT_MINUTES });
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
