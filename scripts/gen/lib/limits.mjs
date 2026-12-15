// @ts-check
// limits.json's values (scripts/gen/contract.mjs's helpers): a value, min or max may be an expression over other limits
// (+ - * / and parentheses).
import { SOURCES, isPlainObject } from './types.mjs';

/** @typedef {import('./types.mjs').Limit} Limit */
/** @typedef {import('./types.mjs').Limits} Limits */

const TOKEN = /\s*(\d+(?:\.\d+)?|[A-Z][A-Z0-9_]*|[-+*/()])/y;

/**
 * @param {string} expr
 * @returns {string[]}
 */
function tokenize(expr) {
  const tokens = [];
  TOKEN.lastIndex = 0;
  while (TOKEN.lastIndex < expr.length) {
    const at = TOKEN.lastIndex;
    const m = TOKEN.exec(expr);
    if (!m) {
      if (!expr.slice(at).trim()) break;
      throw new Error(`bad expression ${JSON.stringify(expr)} at ${JSON.stringify(expr.slice(at))}`);
    }
    tokens.push(m[1]);
  }
  return tokens;
}

/**
 * The value of an expression; lookup(name) gives another limit's value
 * @param {string} expr
 * @param {(name: string) => number} lookup
 * @returns {number}
 */
export function evalExpression(expr, lookup) {
  const tokens = tokenize(expr);
  let i = 0;
  const peek = () => tokens[i];
  const bad = (/** @type {string} */ why) => new Error(`bad expression ${JSON.stringify(expr)}: ${why}`);
  /** @returns {number} */
  const factor = () => {
    const t = tokens[i++];
    if (t === undefined) throw bad('it ends too early');
    if (t === '-') return -factor();
    if (t === '(') {
      const v = sum();
      if (tokens[i++] !== ')') throw bad('missing )');
      return v;
    }
    if (/^\d/.test(t)) return Number(t);
    if (/^[A-Z]/.test(t)) return lookup(t);
    throw bad(`unexpected ${JSON.stringify(t)}`);
  };
  const product = () => {
    let v = factor();
    while (peek() === '*' || peek() === '/') v = tokens[i++] === '*' ? v * factor() : v / factor();
    return v;
  };
  /** @returns {number} */
  const sum = () => {
    let v = product();
    while (peek() === '+' || peek() === '-') v = tokens[i++] === '+' ? v + product() : v - product();
    return v;
  };
  const v = sum();
  if (i !== tokens.length) throw bad(`unexpected ${JSON.stringify(tokens[i])}`);
  return v;
}

/**
 * limits.json with every value, min and max as a number: { NAME: { value, min?, max?, doc } }; throws on a bad entry or
 * a cycle
 * @param {unknown} limits
 * @returns {Limits}
 */
export function resolveLimits(limits) {
  if (!isPlainObject(limits)) throw new Error(`${SOURCES.limits}: not an object of limits`);
  /** @type {Limits} */
  const done = {};
  const visiting = new Set();
  /** @type {(name: string) => number} */
  const value = name => {
    if (name in done) return done[name].value;
    const entry = limits[name];
    if (!isPlainObject(entry)) throw new Error(`limit ${name}: unknown`);
    if (visiting.has(name)) throw new Error(`limit ${name}: its value refers to itself`);
    visiting.add(name);
    /** @type {Limit} */
    const out = { value: number(name, entry.value, 'value', value) };
    for (const k of /** @type {const} */ (['min', 'max'])) if (k in entry) out[k] = number(name, entry[k], k, value);
    out.doc = entry.doc;
    visiting.delete(name);
    done[name] = out;
    return out.value;
  };
  for (const name of Object.keys(limits)) value(name);
  return Object.fromEntries(Object.keys(limits).map(n => [n, done[n]]));
}

/**
 * One of a limit's numbers: written as a number, or an expression over other limits
 * @param {string} name the limit, for the error text
 * @param {unknown} v
 * @param {string} what value, min or max
 * @param {(name: string) => number} lookup
 * @returns {number}
 */
function number(name, v, what, lookup) {
  if (typeof v === 'number' && Number.isFinite(v)) return v;
  if (typeof v === 'string') {
    const n = evalExpression(v, lookup);
    if (!Number.isFinite(n)) throw new Error(`limit ${name}: ${what} ${JSON.stringify(v)} is not a finite number`);
    return n;
  }
  throw new Error(`limit ${name}: ${what} must be a number or an expression over other limits`);
}
