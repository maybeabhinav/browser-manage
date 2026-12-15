// @ts-check
// Budgets (architecture.md §1.2-1.3, §3.2; scripts/gen/contract.mjs's helpers): the IPC wait the server gives an
// action, and the payloads that exercise every term of one.
import { finite } from './types.mjs';

/** @typedef {import('./types.mjs').Obj} Obj */
/** @typedef {import('./types.mjs').Limit} Limit */
/** @typedef {import('./types.mjs').Limits} Limits */
/** @typedef {import('./types.mjs').Contract} Contract */

// Seconds of slack an IPC wait keeps over the extension's own worst case (BU1, BU3)
export const SLACK_S = 2;

/**
 * clampNumber's rule (the extension's): a finite number (not a bool) clamped into lo..hi, else dflt
 * @param {unknown} v
 * @param {number} lo
 * @param {number} hi
 * @param {number} dflt
 */
export function clampNumber(v, lo, hi, dflt) {
  return typeof v === 'number' && Number.isFinite(v) ? Math.min(Math.max(v, lo), hi) : dflt;
}

/**
 * One plusMs term's milliseconds for payload p: "key" (its value, 0 when not a number), { key, limit } (clamped into
 * the limit's min..max, its value when not a number; nonPositive: "default" also counts a value <= 0 as the limit's
 * value, as script.js clamps timeoutMs), { key, upTo } (clamped into 0..the limit; when not a number 0, or the value of
 * the limit `default` names); `when: { k: v }` counts it only while every p[k] === v
 * @param {string | Obj} term
 * @param {Obj} p
 * @param {Limits} lim
 * @returns {number}
 */
export function termMs(term, p, lim) {
  if (typeof term === 'string') return finite(p[term]) ? p[term] : 0;
  if (term.when && Object.entries(term.when).some(([k, v]) => p[k] !== v)) return 0;
  const v = p[term.key];
  if (term.limit) return limitTermMs(term, v, lim[term.limit]);
  if (term.upTo) return clampNumber(v, 0, lim[term.upTo].value, term.default ? lim[term.default].value : 0);
  return finite(v) ? v : 0;
}

/**
 * A { key, limit } term's milliseconds for the key's value v (the validator made sure the limit has min and max)
 * @param {Obj} term
 * @param {unknown} v
 * @param {Limit} l
 */
function limitTermMs(term, v, l) {
  if (term.nonPositive === 'default' && !(finite(v) && v > 0)) return l.value;
  return clampNumber(v, Number(l.min), Number(l.max), l.value);
}

/** @type {(x: number | string, lim: Limits) => number} */
const seconds = (x, lim) => (typeof x === 'number' ? x : lim[x].value);

/**
 * TRANSFER_S when the budget's transferIf holds for p (true, or a payload key that is set), else 0
 * @param {Obj} budget
 * @param {Obj} p
 * @param {Limits} lim
 */
function transferS(budget, p, lim) {
  const on = budget.transferIf === true || (typeof budget.transferIf === 'string' && p[budget.transferIf]);
  return on ? lim.TRANSFER_S.value : 0;
}

/**
 * perItem's seconds for each item of the payload's list (0 without one)
 * @param {Obj} budget
 * @param {Obj} p
 * @param {Limits} lim
 */
function perItemS(budget, p, lim) {
  const items = budget.perItem && p[budget.perItem.key];
  return Array.isArray(items) ? items.length * seconds(budget.perItem.s, lim) : 0;
}

/**
 * The budget's own seconds for payload p, before extra_s, the load wait and the cap
 * @param {Obj} budget
 * @param {Obj} p
 * @param {Limits} lim
 */
export function ownSeconds(budget, p, lim) {
  let s = budget.base ? lim[budget.base].value : 0;
  for (const name of budget.s || []) s += lim[name].value;
  for (const term of budget.plusMs || []) s += termMs(term, p, lim) / 1000;
  // Summed in this order (adding 0 for an absent term changes nothing): transport/budget.py adds them so too
  s += budget.plusS || 0;
  s += transferS(budget, p, lim);
  s += perItemS(budget, p, lim);
  return budget.maxS ? Math.min(s, lim[budget.maxS].value) : s;
}

/**
 * The effective IPC wait in seconds of `action` with payload p: its budget, plus extraS (a call site's addition), plus
 * LOAD_WAIT_S unless its inPage is false, at most MAX_TIMEOUT_S. limits: resolveLimits' answer
 * @param {Contract} contract
 * @param {Limits} limits
 * @param {string} action
 * @param {Obj} [p]
 * @param {number} [extraS]
 */
export function budgetS(contract, limits, action, p = {}, extraS = 0) {
  const a = contract.actions[action];
  const load = a.inPage === false ? 0 : limits.LOAD_WAIT_S.value;
  return Math.min(ownSeconds(a.budget, p, limits) + extraS + load, limits.MAX_TIMEOUT_S.value);
}

// Values of a numeric key that aren't a plain number, or are a fraction: a bool and a numeric string count as absent
const ODD_NUMBERS = [true, '5', 2.5];

/**
 * The values worth trying for one plusMs term's key (and the keys its `when` reads)
 * @param {string | Obj} t
 * @param {Limits} lim
 * @param {(key: string, values: unknown[]) => void} add
 */
function termChoices(t, lim, add) {
  if (typeof t === 'string') { add(t, [0, -1, 1e9, ...ODD_NUMBERS]); return; }
  const ref = lim[t.limit || t.upTo];
  add(t.key, [0, -1, 1e9, ...ODD_NUMBERS, ...(ref ? [ref.value, ref.max ?? ref.value] : [])]);
  for (const [k, v] of Object.entries(t.when || {})) add(k, [v, `not-${v}`]);
}

/**
 * The values worth trying for each payload key one budget reads: absent (undefined), 0, the range ends, huge, odd
 * @param {Obj} b a budget or worst case
 * @param {Limits} lim
 * @param {(key: string, values: unknown[]) => void} add
 */
function budgetChoices(b, lim, add) {
  for (const t of b.plusMs || []) termChoices(t, lim, add);
  if (typeof b.transferIf === 'string') add(b.transferIf, [true]);
  // Lists short enough that the per-item rate shows (BUDGET_SAMPLES compares it), and one long enough for maxS
  if (b.perItem) add(b.perItem.key, [[], [1], Array(7).fill(1), Array(1000).fill(1)]);
}

/**
 * Payloads that exercise every term of an action's budget and worst case (absent, 0, the range ends, huge)
 * @param {Obj} a the action
 * @param {Limits} lim
 * @returns {Obj[]}
 */
export function samplePayloads(a, lim) {
  /** @type {Record<string, unknown[]>} */
  const choices = {};
  /** @type {(k: string, vs: unknown[]) => void} */
  const add = (k, vs) => { choices[k] = [...new Set([...(choices[k] || [undefined]), ...vs])]; };
  for (const b of [a.budget, a.worstCase]) budgetChoices(b, lim, add);
  /** @type {Obj[]} */
  let out = [{}];
  for (const [k, vs] of Object.entries(choices)) {
    out = out.flatMap(p => vs.map(v => (v === undefined ? p : { ...p, [k]: v })));
  }
  return out;
}

// The call sites' additions a sample table row tries on each action's empty payload: none, some, past the cap
const SAMPLE_EXTRA_S = [2.5, 500];

/**
 * The budget sample table (BUDGET_SAMPLES in gen/contract_types.py): [action, payload, extraS, budgetS] for every
 * payload samplePayloads gives each action (extraS 0), and its empty payload with each SAMPLE_EXTRA_S.
 * transport/budget.py's budget_s must give the same seconds for every row (tests/unit/test_budget.py, TR3), so the
 * formula the validator checks BU1 with is the one the server runs
 * @param {Contract} c
 * @param {Limits} lim
 * @returns {[string, Obj, number, number][]}
 */
export function budgetSamples(c, lim) {
  /** @type {[string, Obj, number, number][]} */
  const rows = [];
  for (const [name, a] of Object.entries(c.actions)) {
    for (const p of samplePayloads(a, lim)) rows.push([name, p, 0, budgetS(c, lim, name, p)]);
    for (const extra of SAMPLE_EXTRA_S) rows.push([name, {}, extra, budgetS(c, lim, name, {}, extra)]);
  }
  return rows;
}
