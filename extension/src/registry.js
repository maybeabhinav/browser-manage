// @ts-check
// The actions dispatch runs: each contract action (contract/actions.json, through gen/contract.js: its source, inPage,
// focus and the rest) joined with its handler. A handler is (payload, ctx) => data | Failure; features export them,
// and the few that combine features (getTabs with handles, activity with tracking, closes marked as the extension's)
// are composed here. At import, a contract action without a handler or a handler without a contract entry throws.
import { ACTIONS as CONTRACT } from './gen/contract.js';
// In the order BASE's worker loaded these areas, so their import-time listeners register in the same order
import { action } from './features/action/index.js';
import { screenshot, setViewport } from './features/capture.js';
import { getScriptInfo, runScript } from './features/script.js';
import {
  closing, getDecisionLog, getDomainStats, getTabTracking, recordCleanupResult, staleTabs, tabActivity,
} from './features/tracking/reports.js';
import { addToGroup, closeTabs, createGroup, getTabsWithMemory, listTabs, openTabs } from './features/tabs.js';
import { debugCapture } from './features/debug/session.js';
import { readConsole, readNetwork } from './features/debug/read.js';
import { findInPage, getPageText, readPage, waitFor } from './features/read.js';
import { addHandles, resolveTab, tabHandle } from './features/handles.js';
import { download } from './features/download.js';
import { uploadFiles } from './features/upload.js';
import { ping, reloadExtension } from './features/runtime.js';
import { setProfileName } from './features/profile.js';

/** @typedef {import('./core/errors.js').Failure} Failure */
/** @typedef {import('./gen/contract.js').Payloads} Payloads */
/** @typedef {{ source?: string, sender?: unknown }} Ctx */
/**
 * Each action's handler, its payload typed as the contract declares it (CT7), so tsc checks every read of it
 * @typedef {{ [A in keyof Payloads]: (payload: Payloads[A], ctx: Ctx) => unknown }} Handlers
 */
/**
 * A handler as dispatch calls it, with the payload as it came off the wire: handed on as its action's contract type
 * (Handlers), which the server builds it as (its TypedDict, CT7)
 * @typedef {(payload: any, ctx: Ctx) => unknown} Handler
 */
/** @typedef {typeof CONTRACT[keyof typeof CONTRACT] & { name: string, run: Handler }} Action */

/** @type {Handlers} */
const handlers = {
  ping,
  // rows carry the name of the tab's handle (browser_tab), or null
  getTabs: async () => addHandles(await listTabs()),
  // Attaches to tabs itself, skipping browser pages and never-loaded tabs
  getTabsWithMemory,
  // tracking logs these closes as the extension's, not the user's
  closeTabs: (p, ctx) => closeTabs(p, ctx, closing),
  action,
  screenshot,
  runScript,
  getScriptInfo,
  openTabs,
  createGroup,
  addToGroup,
  getTabActivity: async () => tabActivity(await listTabs()),
  getStaleTabs: async p => staleTabs(await listTabs(), p.thresholdHours),
  getDecisionLog,
  getDomainStats,
  getTabTracking,
  recordCleanupResult,
  reloadExtension,
  readPage,
  findInPage,
  getPageText,
  waitFor,
  uploadFiles,
  debugCapture,
  readConsole,
  readNetwork,
  setViewport,
  tabHandle,
  resolveTab,
  download,
  setProfileName,
};
/** @type {Readonly<Handlers>} */
export const HANDLERS = Object.freeze(handlers);

/**
 * Contract ⨝ handlers: { name: { ...traits, name, run } }. Throws when the two sides don't name the same actions.
 * @param {typeof CONTRACT} contract
 * @param {Record<string, Handler>} handlers
 * @returns {Readonly<Record<string, Action>>}
 */
export function buildActions(contract, handlers) {
  const unhandled = Object.keys(contract).filter(n => !Object.hasOwn(handlers, n));
  const uncontracted = Object.keys(handlers).filter(n => !Object.hasOwn(contract, n));
  if (unhandled.length || uncontracted.length) {
    throw new Error(`registry: contract actions without a handler: ${unhandled.join(', ') || 'none'}; `
      + `handlers without a contract entry: ${uncontracted.join(', ') || 'none'}`);
  }
  return Object.freeze(Object.fromEntries(Object.entries(contract)
    .map(([name, traits]) => [name, Object.freeze({ ...traits, name, run: handlers[name] })])));
}

export const ACTIONS = buildActions(CONTRACT, HANDLERS);

/**
 * Whether name is an action this extension answers.
 * @param {unknown} name
 */
export const isAction = name => typeof name === 'string' && Object.hasOwn(ACTIONS, name);
