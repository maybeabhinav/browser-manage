// @ts-check
// Saying so when a call removed other extensions' frames to get the debugger (platform/cdp.js C11).
import { isFailure, withFields } from '../core/errors.js';

/** @typedef {import('../platform/cdp.js').OnDrop} OnDrop */

/**
 * The warning for the frames removed, by the id of the extension each was from. Pure.
 * @param {string[]} ids
 */
export const dropWarning = ids => `removed ${ids.length} frame(s) of other extensions `
  + `(${[...new Set(ids)].join(', ')}) so the debugger could attach; that extension may add them back`;

/**
 * run(onDrop), a call that may remove other extensions' frames; what it answers (a Failure too) says which it removed,
 * in its warning, after its own with "; ".
 * @template {Record<string, any>} T
 * @param {(onDrop: OnDrop) => Promise<T>} run
 * @returns {Promise<T>}
 */
export async function tellingDrops(run) {
  /** @type {string[]} */
  const ids = [];
  const out = await run(dropped => { ids.push(...dropped); });
  if (!ids.length) return out;
  const warning = [out.warning, dropWarning(ids)].filter(Boolean).join('; ');
  return /** @type {any} */ (isFailure(out) ? withFields(out, { warning }) : { ...out, warning });
}
