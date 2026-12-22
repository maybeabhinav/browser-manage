// @ts-check
// Saying so when a call removed other extensions' frames to get the debugger (platform/cdp.js C11).
import { isFailure, withFields } from '../core/errors.js';

/** @typedef {import('../platform/cdp.js').OnDrop} OnDrop */

// How much of the ids the warning lists: they come from the page's frame URLs, which a page can make up in any number
// and length (a real extension id has 32 characters)
const IDS_SHOWN = 5;
const ID_CHARS = 32;

/**
 * The warning for the frames removed, by the id of the extension each was from (the first IDS_SHOWN). Pure.
 * @param {string[]} ids
 */
export function dropWarning(ids) {
  const from = [...new Set(ids.map(id => id.slice(0, ID_CHARS)))];
  const more = from.length > IDS_SHOWN ? ` and ${from.length - IDS_SHOWN} more` : '';
  return `removed ${ids.length} frame(s) of other extensions (${from.slice(0, IDS_SHOWN).join(', ')}${more}) `
    + 'so the debugger could attach; that extension may add them back';
}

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
