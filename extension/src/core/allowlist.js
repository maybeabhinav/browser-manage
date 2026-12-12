// @ts-check
// The script allowlist rule (run_script, and download's page fetches). The list itself is written only by the popup,
// so the MCP side can't widen it. Pure.
import { RULES } from '../gen/contract.js';

// The allowlist when the user never set one in the popup: every site. The one definition (frozen, from the contract),
// read by the worker and the popup alike
export const SCRIPT_ALLOWLIST_DEFAULT = RULES.scriptAllowlistDefault;

/**
 * Whether scripts may run on host: '*' allows every site; otherwise the exact host or a true subdomain of a listed
 * domain ('evil-github.com' must not match 'github.com'). A stored value that isn't a list (corrupted) allows nothing.
 * @param {string} host
 * @param {unknown} list
 */
export function hostAllowed(host, list) {
  if (!Array.isArray(list)) return false;
  return list.includes('*') || list.some(d => host === d || host.endsWith('.' + d));
}
