// @ts-check
// run_script (console-like code in the page) and what it may run on: the domain allowlist, which only the popup edits
// (default ['*'], all sites; to lock down, remove '*' and add domains there), and the recent runs. The run itself is
// services/evaluate.js (download's page mode runs code the same way).
import { LIMITS, SCRIPT_FULL_CAP, SCRIPT_RESULT_CAP } from '../gen/contract.js';
import { clampTo } from '../core/numbers.js';
import { allowlist, runScriptCapped, scriptLog } from '../services/evaluate.js';
import { tellingDrops } from '../services/foreign-frames.js';

/** @typedef {import('../gen/contract.js').RunScriptPayload} RunScriptPayload */

// How many of the latest runs getScriptInfo lists
const RECENT_RUNS = 20;

/**
 * The script timeout: the caller's (as a number) clamped into its range; the default for none, 0 or less.
 * @param {unknown} ms
 */
function scriptTimeout(ms) {
  const n = Number(ms);
  return n > 0 ? clampTo(n, LIMITS.SCRIPT_TIMEOUT_MS) : LIMITS.SCRIPT_TIMEOUT_MS.value;
}

/**
 * runScript (browser_run_script): code in the tab's page; full: no result cap beyond the worker's (out_path).
 * @param {RunScriptPayload} p
 */
export const runScript = p => tellingDrops(onDrop => runScriptCapped(p.tabId, p.code, scriptTimeout(p.timeoutMs),
  p.full ? SCRIPT_FULL_CAP : SCRIPT_RESULT_CAP, onDrop));

/** getScriptInfo: the allowlist and the latest runs. */
export async function getScriptInfo() {
  const [list, log] = await Promise.all([allowlist.get(), scriptLog.get()]);
  return { allowlist: list, recent: log.slice(-RECENT_RUNS) };
}
