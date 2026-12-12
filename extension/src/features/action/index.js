// @ts-check
// browser_action as one pipeline: validate → normalize → focus gate (the sub-action's trait) → (change report around:)
// resolve the target → act (input through CDP or the DOM, or the sub-action's own run) → follow a navigation →
// expect_* → the result. The sub-actions' traits (input, tabLevel, navigation, reported, focus) are the contract's
// (contract/sub_actions.json); only their runs are here.
import { SUB_ACTIONS } from '../../gen/contract.js';
import { debuggerRefusal, fail, isDebuggerUnavailable, messageOf } from '../../core/errors.js';
import { focusBlocked, wantsFocus } from '../../core/traits.js';
import { handleDialog } from '../../services/dialog.js';
import { actionTimeout } from '../../services/navigation.js';
import { paintFor } from '../../services/paint.js';
import { reportAround } from '../../services/report.js';
import { withTextTarget } from '../../services/targets.js';
import { setVisible } from '../../services/visible.js';
import { runInput } from './input.js';
import { activateTab, goHistory, navigateTab, reloadTab } from './navigation.js';
import { normalizeAction, validateAction } from './validate.js';

/** @typedef {Record<string, any>} Query */
/** @typedef {(tabId: number, q: Query) => Promise<any>} Run */

// Every sub-action that isn't input: its run (input ones go through runInput)
/** @type {Record<string, Run>} */
export const RUNS = {
  activate: activateTab,
  navigate: navigateTab,
  back: goHistory,
  forward: goHistory,
  reload: reloadTab,
  paint: paintFor,
  visible: setVisible,
  dialog: handleDialog,
};

/**
 * action (browser_action): one sub-action on a tab. Every argument is checked before any chrome call (AC1); a
 * sub-action that takes focus needs allow_focus=true from an agent, checked right after (AC4).
 * @param {Query} p
 * @param {{ source?: string }} [ctx]
 */
export async function action(p, ctx) {
  const { tabId } = p;
  const bad = validateAction(tabId, p);
  if (bad) return fail(bad);
  const q = normalizeAction(p);
  const blocked = wantsFocus('action', q) && focusBlocked(q, ctx, q.action);
  if (blocked) return blocked;
  const sub = SUB_ACTIONS[q.action];
  const act = sub.input ? () => withTextTarget(tabId, q, t => runInput(tabId, t)) : () => runSub(tabId, q);
  if (!sub.reported) return act();
  return reportAround(tabId, q, act, { nav: sub.navigation, timeoutMs: actionTimeout(q), target: q.selector ?? null });
}

/**
 * A sub-action's own run. One that needs the debugger where there is none (or it's blocked) says so.
 * @param {number} tabId
 * @param {Query} q
 */
async function runSub(tabId, q) {
  try {
    return await RUNS[q.action](tabId, q);
  } catch (e) {
    return isDebuggerUnavailable(e) ? debuggerRefusal(q.action, e) : fail(messageOf(e));
  }
}
