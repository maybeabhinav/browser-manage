// Writes the generated contract modules from contract/*.json (dev-only, plain node, no dependencies):
//   extension/src/gen/contract.js, mcp-server/browser_manage/shared/contract.py, and a copy of every
//   mcp-server/browser_manage/shared/*.py in native-host/bm_shared/ (the host can't import the server's package).
// Usage: node scripts/gen/contract.mjs [--check]
//   (no flag) regenerate; --check: exit 0 when every output is current, 1 naming each stale one; a bad contract exits 2.
// contract/*.json is the one place the facts both sides use are written (spec §1.2): the validator below checks their
// shapes and the timeout-budget invariants (BU1-BU5, spec §3.2) before anything is written.
import { existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';

export const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
export const SOURCES = {
  actions: 'contract/actions.json', subActions: 'contract/sub_actions.json', limits: 'contract/limits.json', rules: 'contract/rules.json',
};
export const JS_OUT = 'extension/src/gen/contract.js';
export const PY_OUT = 'mcp-server/browser_manage/shared/contract.py';
export const SHARED_DIR = 'mcp-server/browser_manage/shared';
export const HOST_COPY_DIR = 'native-host/bm_shared';
const SELF = 'scripts/gen/contract.mjs';

const ACTION_KEYS = ['budget', 'focus', 'inPage', 'payload', 'reply', 'resend', 'source', 'worstCase'];
const SUB_ACTION_KEYS = ['domLimits', 'focus', 'honors', 'input', 'navigation', 'reported', 'tabLevel'];
const SOURCES_OK = ['native', 'popup', 'both'];
const BUDGET_BASES = ['DEFAULT_S', 'ACTION_S', 'SHOT_S', 'CDP_S'];
const BASIC_TYPES = ['int', 'num', 'str', 'bool', 'obj', 'any', 'null'];
// Seconds of slack an IPC wait keeps over the extension's own worst case (BU1, BU3)
const SLACK_S = 2;
const RULE_KEYS = [
  'browserPage', 'newTabUrls', 'hogPatterns', 'featureKeys', 'coldStart', 'disposeThreshold', 'highConfidenceDecisions',
  'staleHours', 'handleName', 'profileName', 'scriptAllowlistDefault', 'failureFields', 'wireProtocol',
];

// ---------- loading ----------

// The four contract files as parsed JSON: { actions, subActions, limits, rules }; a missing or malformed file throws naming it
export function loadContract(root = ROOT) {
  const out = {};
  for (const [key, rel] of Object.entries(SOURCES)) {
    let text;
    try { text = readFileSync(join(root, rel), 'utf8'); } catch (e) { throw new Error(`${rel}: can't read it (${e.code || e.message})`, { cause: e }); }
    try { out[key] = JSON.parse(text); } catch (e) { throw new Error(`${rel}: not JSON (${e.message})`, { cause: e }); }
  }
  return out;
}

// ---------- the type mini-language: int num str bool obj any null, list<T>, a|b, a trailing ? = optional ----------
// Optional means "may be absent, or null" in a payload (BASE sends null for keys it leaves unset) and "may be absent" in a
// reply (a reply field that can be null says so: T|null), as BASE's typed_fields drops a null its shapes don't allow

// A type spec as { optional, alts: [{ kind, item? }] }; throws on a malformed one
export function parseType(spec) {
  if (typeof spec !== 'string' || !spec.trim()) throw new Error(`bad type ${JSON.stringify(spec)}: a non-empty string`);
  const s = spec.trim();
  const optional = s.endsWith('?');
  return { optional, alts: parseUnion(optional ? s.slice(0, -1) : s, spec) };
}

function parseUnion(s, whole) {
  const parts = [];
  let depth = 0, start = 0;
  for (let i = 0; i < s.length; i++) {
    if (s[i] === '<') depth++;
    else if (s[i] === '>') depth--;
    else if (s[i] === '|' && depth === 0) { parts.push(s.slice(start, i)); start = i + 1; }
    if (depth < 0) throw new Error(`bad type ${JSON.stringify(whole)}: unbalanced <>`);
  }
  if (depth) throw new Error(`bad type ${JSON.stringify(whole)}: unbalanced <>`);
  parts.push(s.slice(start));
  return parts.map(p => parseAlt(p.trim(), whole));
}

function parseAlt(p, whole) {
  if (BASIC_TYPES.includes(p)) return { kind: p };
  const m = /^list<(.+)>$/.exec(p);
  if (m) return { kind: 'list', item: parseUnion(m[1], whole) };
  throw new Error(`bad type ${JSON.stringify(whole)}: unknown part ${JSON.stringify(p)} (int num str bool obj any null list<T>, a|b, ?)`);
}

// ---------- limits: values may be expressions over other limits (+ - * / and parentheses) ----------

const TOKEN = /\s*(\d+(?:\.\d+)?|[A-Z][A-Z0-9_]*|[-+*/()])/y;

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

// The value of an expression; lookup(name) gives another limit's value
export function evalExpression(expr, lookup) {
  const tokens = tokenize(expr);
  let i = 0;
  const peek = () => tokens[i];
  const factor = () => {
    const t = tokens[i++];
    if (t === undefined) throw new Error(`bad expression ${JSON.stringify(expr)}: it ends too early`);
    if (t === '-') return -factor();
    if (t === '(') {
      const v = sum();
      if (tokens[i++] !== ')') throw new Error(`bad expression ${JSON.stringify(expr)}: missing )`);
      return v;
    }
    if (/^\d/.test(t)) return Number(t);
    if (/^[A-Z]/.test(t)) return lookup(t);
    throw new Error(`bad expression ${JSON.stringify(expr)}: unexpected ${JSON.stringify(t)}`);
  };
  const product = () => {
    let v = factor();
    while (peek() === '*' || peek() === '/') v = tokens[i++] === '*' ? v * factor() : v / factor();
    return v;
  };
  const sum = () => {
    let v = product();
    while (peek() === '+' || peek() === '-') v = tokens[i++] === '+' ? v + product() : v - product();
    return v;
  };
  const v = sum();
  if (i !== tokens.length) throw new Error(`bad expression ${JSON.stringify(expr)}: unexpected ${JSON.stringify(tokens[i])}`);
  return v;
}

// limits.json with every value, min and max as a number: { NAME: { value, min?, max?, doc } }; throws on a bad entry or a cycle
export function resolveLimits(limits) {
  if (!isPlainObject(limits)) throw new Error(`${SOURCES.limits}: not an object of limits`);
  const done = {}, visiting = new Set();
  const value = name => {
    if (name in done) return done[name].value;
    const entry = limits[name];
    if (!isPlainObject(entry)) throw new Error(`limit ${name}: unknown`);
    if (visiting.has(name)) throw new Error(`limit ${name}: its value refers to itself`);
    visiting.add(name);
    const num = (v, what) => {
      if (typeof v === 'number' && Number.isFinite(v)) return v;
      if (typeof v === 'string') {
        const n = evalExpression(v, value);
        if (!Number.isFinite(n)) throw new Error(`limit ${name}: ${what} ${JSON.stringify(v)} is not a finite number`);
        return n;
      }
      throw new Error(`limit ${name}: ${what} must be a number or an expression over other limits`);
    };
    const out = { value: num(entry.value, 'value') };
    for (const k of ['min', 'max']) if (k in entry) out[k] = num(entry[k], k);
    out.doc = entry.doc;
    visiting.delete(name);
    done[name] = out;
    return out.value;
  };
  for (const name of Object.keys(limits)) value(name);
  return Object.fromEntries(Object.keys(limits).map(n => [n, done[n]]));
}

// ---------- budgets (spec §1.2-1.3, §3.2): the IPC wait the server gives an action ----------

// clampNumber's rule (the extension's): a finite number (not a bool) clamped into lo..hi, else dflt
export function clampNumber(v, lo, hi, dflt) {
  return typeof v === 'number' && Number.isFinite(v) ? Math.min(Math.max(v, lo), hi) : dflt;
}

const finite = v => typeof v === 'number' && Number.isFinite(v);

// One plusMs term's milliseconds for payload p: "key" (its value, 0 when not a number), { key, limit } (clamped into the
// limit's min..max, its value when not a number; nonPositive: "default" also counts a value <= 0 as the limit's value,
// as script.js clamps timeoutMs), { key, upTo } (clamped into 0..the limit; when not a number 0, or the value of the
// limit `default` names); `when: { k: v }` counts it only while every p[k] === v
export function termMs(term, p, lim) {
  if (typeof term === 'string') return finite(p[term]) ? p[term] : 0;
  if (term.when && Object.entries(term.when).some(([k, v]) => p[k] !== v)) return 0;
  const v = p[term.key];
  if (term.limit) {
    const l = lim[term.limit];
    return term.nonPositive === 'default' && !(finite(v) && v > 0) ? l.value : clampNumber(v, l.min, l.max, l.value);
  }
  if (term.upTo) return clampNumber(v, 0, lim[term.upTo].value, term.default ? lim[term.default].value : 0);
  return finite(v) ? v : 0;
}

const seconds = (x, lim) => (typeof x === 'number' ? x : lim[x].value);

// The budget's own seconds for payload p, before extra_s, the load wait and the cap
function ownSeconds(budget, p, lim) {
  let s = budget.base ? lim[budget.base].value : 0;
  for (const name of budget.s || []) s += lim[name].value;
  for (const term of budget.plusMs || []) s += termMs(term, p, lim) / 1000;
  s += budget.plusS || 0;
  if (budget.transferIf === true || (typeof budget.transferIf === 'string' && p[budget.transferIf])) s += lim.TRANSFER_S.value;
  if (budget.perItem && Array.isArray(p[budget.perItem.key])) s += p[budget.perItem.key].length * seconds(budget.perItem.s, lim);
  if (budget.maxS) s = Math.min(s, lim[budget.maxS].value);
  return s;
}

// The effective IPC wait in seconds of `action` with payload p: its budget, plus extraS (a call site's addition), plus
// LOAD_WAIT_S unless its inPage is false, at most MAX_TIMEOUT_S. limits: resolveLimits' answer
export function budgetS(contract, limits, action, p = {}, extraS = 0) {
  const a = contract.actions[action];
  const load = a.inPage === false ? 0 : limits.LOAD_WAIT_S.value;
  return Math.min(ownSeconds(a.budget, p, limits) + extraS + load, limits.MAX_TIMEOUT_S.value);
}

// ---------- validation (CT2) ----------

const isPlainObject = v => !!v && typeof v === 'object' && !Array.isArray(v);
const isName = s => typeof s === 'string' && /^[a-z][A-Za-z0-9]*$/.test(s);

// Every problem with the contract, as text (empty when it is sound): shapes, names that refer to nothing, and BU1-BU5
export function validateContract(c) {
  const problems = [];
  const bad = (where, why) => problems.push(`${where}: ${why}`);
  for (const [key, rel] of Object.entries(SOURCES)) if (!isPlainObject(c?.[key])) bad(rel, 'must be a JSON object');
  if (problems.length) return problems;
  let lim = null;
  try { lim = resolveLimits(c.limits); } catch (e) { bad(SOURCES.limits, e.message); }
  if (lim) checkLimits(c.limits, lim, bad);
  for (const [name, a] of Object.entries(c.actions)) checkAction(name, a, lim, bad);
  checkSubActions(c, bad);
  checkRules(c.rules, bad);
  if (lim && !problems.length) checkInvariants(c, lim, bad);
  return problems;
}

function checkLimits(raw, lim, bad) {
  const flat = new Set(Object.keys(raw));
  for (const [name, entry] of Object.entries(raw)) {
    const where = `${SOURCES.limits}: ${name}`;
    if (!/^[A-Z][A-Z0-9_]*$/.test(name)) bad(where, 'the name must be UPPER_SNAKE_CASE');
    const extra = Object.keys(entry).filter(k => !['value', 'min', 'max', 'doc'].includes(k));
    if (extra.length) bad(where, `unknown keys ${extra.join(', ')} (value, min, max, doc)`);
    // One line: it becomes a // and # comment in the generated files
    if (typeof entry.doc !== 'string' || !entry.doc.trim() || /[\r\n]/.test(entry.doc)) bad(where, 'needs a doc of one line');
    const r = lim[name];
    if ('min' in r && r.min > r.value) bad(where, `min ${r.min} is above value ${r.value}`);
    if ('max' in r && r.max < r.value) bad(where, `max ${r.max} is below value ${r.value}`);
    for (const k of ['min', 'max']) if (k in r && flat.has(`${name}_${k.toUpperCase()}`)) bad(where, `${name}_${k.toUpperCase()} is also a limit's name`);
  }
}

function checkType(where, spec, bad) {
  try { parseType(spec); return true; } catch (e) { bad(where, e.message); return false; }
}

function checkAction(name, a, lim, bad) {
  const where = `${SOURCES.actions}: ${name}`;
  if (!isName(name)) bad(where, 'the name must be a camelCase identifier');
  if (!isPlainObject(a)) { bad(where, 'must be an object'); return; }
  const keys = Object.keys(a).sort();
  if (keys.join() !== ACTION_KEYS.join()) bad(where, `needs exactly ${ACTION_KEYS.join(', ')} (has ${keys.join(', ')})`);
  if (!isPlainObject(a.payload)) { bad(where, 'payload must be an object of key: type'); return; }
  for (const [k, t] of Object.entries(a.payload)) checkType(`${where}: payload.${k}`, t, bad);
  const has = k => Object.hasOwn(a.payload, k);
  if (!SOURCES_OK.includes(a.source)) bad(where, `source must be one of ${SOURCES_OK.join(', ')}`);
  checkInPage(where, a.inPage, has, bad);
  if (!(a.resend === 'safe' || a.resend === 'unsafe' || (isPlainObject(a.resend) && Object.keys(a.resend).join() === 'safeUnless'
    && has(a.resend.safeUnless)))) bad(where, 'resend must be "safe", "unsafe" or {"safeUnless": <payload key>}');
  if (!(a.focus === null || (isPlainObject(a.focus) && Object.keys(a.focus).join() === 'whenKey' && has(a.focus.whenKey)))) {
    bad(where, 'focus must be null or {"whenKey": <payload key>}');
  }
  checkBudget(`${where}: budget`, a.budget, has, lim, bad, true);
  checkBudget(`${where}: worstCase`, a.worstCase, has, lim, bad, false);
  checkReply(`${where}: reply`, a.reply, bad);
}

function checkInPage(where, v, has, bad) {
  if (v === true || v === false) return;
  const k = isPlainObject(v) ? Object.keys(v) : [];
  if (k.length === 1 && k[0] === 'anyKey' && Array.isArray(v.anyKey) && v.anyKey.length && v.anyKey.every(has)) return;
  if (k.length === 1 && k[0] === 'equals' && isPlainObject(v.equals) && Object.keys(v.equals).length
    && Object.keys(v.equals).every(has)) return;
  if (k.length === 1 && k[0] === 'subAction' && v.subAction === 'notTabLevel' && has('action')) return;
  bad(where, 'inPage must be true, false, {"anyKey": [payload keys]}, {"equals": {payload key: value}} or {"subAction": "notTabLevel"}');
}

function checkTerms(where, terms, has, lim, bad) {
  if (!Array.isArray(terms)) { bad(where, 'plusMs must be a list'); return; }
  for (const t of terms) {
    if (typeof t === 'string') { if (!has(t)) bad(where, `plusMs key ${t} is not a payload key`); continue; }
    if (!isPlainObject(t) || !has(t.key)) { bad(where, `plusMs term ${JSON.stringify(t)} needs a payload key`); continue; }
    const extra = Object.keys(t).filter(k => !['key', 'limit', 'upTo', 'when', 'nonPositive', 'default'].includes(k));
    if (extra.length) bad(where, `plusMs term ${t.key}: unknown keys ${extra.join(', ')}`);
    if (t.limit && t.upTo) bad(where, `plusMs term ${t.key}: limit or upTo, not both`);
    if ('nonPositive' in t && !(t.limit && t.nonPositive === 'default')) bad(where, `plusMs term ${t.key}: nonPositive is "default", with limit only`);
    if ('default' in t && !(t.upTo && lim && t.default in lim)) bad(where, `plusMs term ${t.key}: default is a limit, with upTo only`);
    if (t.limit && lim && !(t.limit in lim && 'min' in lim[t.limit] && 'max' in lim[t.limit])) {
      bad(where, `plusMs term ${t.key}: limit ${t.limit} must be a limit with min and max`);
    }
    if (t.upTo && lim && !(t.upTo in lim)) bad(where, `plusMs term ${t.key}: upTo ${t.upTo} is not a limit`);
    if (t.when && !(isPlainObject(t.when) && Object.keys(t.when).every(has))) bad(where, `plusMs term ${t.key}: when needs payload keys`);
  }
}

function checkBudget(where, b, has, lim, bad, isBudget) {
  if (!isPlainObject(b)) { bad(where, 'must be an object'); return; }
  const allowed = isBudget ? ['base', 'plusMs', 'plusS', 'transferIf', 'perItem', 'maxS'] : ['s', 'plusMs', 'plusS', 'slackS', 'note'];
  const extra = Object.keys(b).filter(k => !allowed.includes(k));
  if (extra.length) bad(where, `unknown keys ${extra.join(', ')} (${allowed.join(', ')})`);
  const isLimit = n => !lim || n in lim;
  if (isBudget && !BUDGET_BASES.includes(b.base)) bad(where, `base must be one of ${BUDGET_BASES.join(', ')}`);
  if (isBudget && !isLimit(b.base)) bad(where, `base ${b.base} is not a limit`);
  if ('s' in b && !(Array.isArray(b.s) && b.s.every(n => typeof n === 'string' && isLimit(n)))) bad(where, 's must be a list of limits');
  if ('plusMs' in b) checkTerms(where, b.plusMs, has, lim, bad);
  if ('plusS' in b && !(finite(b.plusS) && b.plusS >= 0)) bad(where, 'plusS must be a number >= 0');
  if ('transferIf' in b && !(b.transferIf === true || has(b.transferIf))) bad(where, 'transferIf must be true or a payload key');
  if ('perItem' in b && !(isPlainObject(b.perItem) && has(b.perItem.key)
    && (finite(b.perItem.s) || (typeof b.perItem.s === 'string' && isLimit(b.perItem.s))))) {
    bad(where, 'perItem must be {"key": <payload key>, "s": <seconds or a limit>}');
  }
  if ('maxS' in b && !(typeof b.maxS === 'string' && isLimit(b.maxS))) bad(where, 'maxS must be a limit');
  if ('note' in b && typeof b.note !== 'string') bad(where, 'note must be text');
  // A BU1 exception: less slack than SLACK_S, only with a note saying why
  if ('slackS' in b && !(finite(b.slackS) && b.slackS >= 0 && b.slackS < SLACK_S && typeof b.note === 'string' && b.note.trim())) {
    bad(where, `slackS (a BU1 exception) must be a number in 0..${SLACK_S} with a note saying why`);
  }
}

function checkReply(where, r, bad) {
  if (!isPlainObject(r) || typeof r.is !== 'string') { bad(where, 'must be {"is": <type>, "fields"?: {...}}'); return; }
  const extra = Object.keys(r).filter(k => !['is', 'fields'].includes(k));
  if (extra.length) bad(where, `unknown keys ${extra.join(', ')} (is, fields)`);
  if (!checkType(`${where}.is`, r.is, bad)) return;
  if (!('fields' in r)) return;
  if (!['obj', 'list<obj>'].includes(r.is)) bad(where, 'fields only go with "is": "obj" or "list<obj>"');
  if (!isPlainObject(r.fields)) { bad(where, 'fields must be an object of key: type'); return; }
  for (const [k, t] of Object.entries(r.fields)) {
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(k)) bad(`${where}.fields.${k}`, 'must be an identifier');
    checkType(`${where}.fields.${k}`, t, bad);
  }
}

function checkSubActions(c, bad) {
  const actionPayload = c.actions.action?.payload;
  if (!isPlainObject(actionPayload)) { bad(SOURCES.subActions, 'actions.json needs the "action" action (browser_action)'); return; }
  if (!Object.keys(c.subActions).length) bad(SOURCES.subActions, 'has no sub-actions');
  for (const [name, s] of Object.entries(c.subActions)) {
    const where = `${SOURCES.subActions}: ${name}`;
    if (!isName(name)) bad(where, 'the name must be a camelCase identifier');
    if (!isPlainObject(s)) { bad(where, 'must be an object'); continue; }
    const keys = Object.keys(s).sort();
    if (keys.join() !== SUB_ACTION_KEYS.join()) bad(where, `needs exactly ${SUB_ACTION_KEYS.join(', ')} (has ${keys.join(', ')})`);
    for (const t of ['input', 'tabLevel', 'navigation', 'reported', 'focus']) if (typeof s[t] !== 'boolean') bad(where, `${t} must be true or false`);
    checkHonors(where, s, actionPayload, bad);
  }
}

function checkHonors(where, s, actionPayload, bad) {
  const h = s.honors;
  if (!isPlainObject(h) || Object.keys(h).sort().join() !== 'cdp,dom') { bad(where, 'honors must be {"cdp": [...], "dom": [...] or null}'); return; }
  const list = (v, what) => {
    if (!Array.isArray(v) || new Set(v).size !== v.length) { bad(where, `honors.${what} must be a list of distinct fields`); return []; }
    for (const f of v) if (!Object.hasOwn(actionPayload, f)) bad(where, `honors.${what}: ${f} is not a payload key of "action"`);
    return v;
  };
  const cdp = list(h.cdp, 'cdp');
  const limits = s.domLimits;
  if (!isPlainObject(limits) || !Object.values(limits).every(r => typeof r === 'string' && r.trim())) {
    bad(where, 'domLimits must be an object of field: reason');
    return;
  }
  if (h.dom === null) {
    if (Object.keys(limits).join() !== '*') bad(where, 'with honors.dom null (unavailable without the debugger), domLimits must be {"*": reason}');
    return;
  }
  const dom = list(h.dom, 'dom');
  for (const f of dom) if (!cdp.includes(f)) bad(where, `honors.dom has ${f}, which honors.cdp lacks`);
  const cdpOnly = cdp.filter(f => !dom.includes(f)).sort();
  const listed = Object.keys(limits).sort();
  if (cdpOnly.join() !== listed.join()) {
    bad(where, `domLimits must name exactly the cdp-only fields [${cdpOnly.join(', ')}], not [${listed.join(', ')}]`);
  }
}

function checkRules(r, bad) {
  const where = SOURCES.rules;
  const missing = RULE_KEYS.filter(k => !(k in r));
  if (missing.length) { bad(where, `missing ${missing.join(', ')}`); return; }
  const strings = v => Array.isArray(v) && v.length && v.every(x => typeof x === 'string' && x) && new Set(v).size === v.length;
  const regex = (what, src) => { try { new RegExp(src); } catch (e) { bad(where, `${what} is not a regex: ${e.message}`); } };
  if (!isPlainObject(r.browserPage) || typeof r.browserPage.pattern !== 'string' || !Array.isArray(r.browserPage.except)) {
    bad(where, 'browserPage must be {"pattern": regex, "except": [urls]}');
  } else regex('browserPage.pattern', r.browserPage.pattern);
  for (const k of ['newTabUrls', 'featureKeys', 'scriptAllowlistDefault', 'failureFields']) if (!strings(r[k])) bad(where, `${k} must be a list of distinct strings`);
  if (Array.isArray(r.failureFields) && r.failureFields.includes('error')) bad(where, 'failureFields lists the fields beside "error", not "error" itself');
  if (!isPlainObject(r.hogPatterns) || !Object.values(r.hogPatterns).every(v => typeof v === 'string')) bad(where, 'hogPatterns must be {pattern: reason}');
  if (!isPlainObject(r.coldStart) || !Number.isInteger(r.coldStart.decisions) || !Number.isInteger(r.coldStart.minPerOutcome)) {
    bad(where, 'coldStart must be {"decisions": int, "minPerOutcome": int}');
  }
  if (!(finite(r.disposeThreshold) && r.disposeThreshold > 0 && r.disposeThreshold < 1)) bad(where, 'disposeThreshold must be in 0..1');
  for (const k of ['highConfidenceDecisions', 'staleHours']) if (!(finite(r[k]) && r[k] > 0)) bad(where, `${k} must be a number > 0`);
  if (!(Number.isInteger(r.wireProtocol) && r.wireProtocol > 0)) bad(where, 'wireProtocol must be an integer > 0');
  if (!isPlainObject(r.handleName) || typeof r.handleName.pattern !== 'string') bad(where, 'handleName must be {"pattern": regex}');
  else regex('handleName.pattern', r.handleName.pattern);
  if (!isPlainObject(r.profileName) || typeof r.profileName.drop !== 'string' || !Number.isInteger(r.profileName.maxLength)) {
    bad(where, 'profileName must be {"drop": regex, "maxLength": int}');
  } else regex('profileName.drop', r.profileName.drop);
}

// Payloads that exercise every term of an action's budget and worst case (absent, 0, the range ends, huge)
function samplePayloads(a, lim) {
  const choices = {};
  const add = (k, vs) => { choices[k] = [...new Set([...(choices[k] || [undefined]), ...vs])]; };
  for (const b of [a.budget, a.worstCase]) {
    for (const t of b.plusMs || []) {
      const key = typeof t === 'string' ? t : t.key;
      const ref = typeof t === 'string' ? null : lim[t.limit || t.upTo];
      add(key, [0, -1, 1e9, ...(ref ? [ref.value, ref.max ?? ref.value] : [])]);
      for (const [k, v] of Object.entries((typeof t === 'object' && t.when) || {})) add(k, [v, `not-${v}`]);
    }
    if (typeof b.transferIf === 'string') add(b.transferIf, [true]);
    if (b.perItem) add(b.perItem.key, [[], Array(1000).fill(1)]);
  }
  let out = [{}];
  for (const [k, vs] of Object.entries(choices)) {
    out = out.flatMap(p => vs.map(v => (v === undefined ? p : { ...p, [k]: v })));
  }
  return out;
}

function checkInvariants(c, lim, bad) {
  const need = ['LOAD_WAIT_S', 'MAX_TIMEOUT_S', 'TRANSFER_S', 'PENDING_TTL_S', 'WAIT_SLICE_MS', 'CDP_S', 'WAIT_MAX_MS',
    'DOWNLOAD_MAX_BYTES', 'FIELDS_ROOM_BYTES', 'MAX_FROM_EXTENSION_BYTES', 'UPLOAD_FALLBACK_MAX', 'MAX_TO_EXTENSION_BYTES'];
  const missing = need.filter(n => !(n in lim));
  if (missing.length) { bad(SOURCES.limits, `the invariants need ${missing.join(', ')}`); return; }
  const v = n => lim[n].value;
  // BU1: every action's IPC wait outlasts its extension worst case (plus the load wait when in the page) by SLACK_S, or by
  // the worst case's own slackS (a documented exception)
  for (const [name, a] of Object.entries(c.actions)) {
    const load = a.inPage === false ? 0 : v('LOAD_WAIT_S');
    const slack = a.worstCase.slackS ?? SLACK_S;
    for (const p of samplePayloads(a, lim)) {
      const wait = budgetS(c, lim, name, p), worst = ownSeconds(a.worstCase, p, lim) + load + slack;
      if (wait < worst) bad(`${SOURCES.actions}: ${name}`, `BU1: budget ${wait}s < worst case + ${slack}s = ${worst}s for payload ${JSON.stringify(p)}`);
    }
  }
  // BU2: the host keeps a request's bookkeeping longer than any client waits
  if (!(v('PENDING_TTL_S') > v('MAX_TIMEOUT_S'))) bad(SOURCES.limits, 'BU2: PENDING_TTL_S must be > MAX_TIMEOUT_S');
  // BU3: a wait_for slice's IPC wait fits the cap, and a slice fits one waitFor call
  const slice = v('WAIT_SLICE_MS') / 1000 + v('CDP_S') + SLACK_S + v('LOAD_WAIT_S');
  if (slice > v('MAX_TIMEOUT_S')) bad(SOURCES.limits, `BU3: a wait_for slice's IPC wait ${slice}s is over MAX_TIMEOUT_S`);
  if (v('WAIT_SLICE_MS') > v('WAIT_MAX_MS')) bad(SOURCES.limits, 'BU3: WAIT_SLICE_MS must be <= WAIT_MAX_MS');
  // BU4, BU5: base64 of the largest file plus the other fields fits one native message, each way
  const b64 = n => Math.ceil(n / 3) * 4 + v('FIELDS_ROOM_BYTES');
  if (b64(v('DOWNLOAD_MAX_BYTES')) > v('MAX_FROM_EXTENSION_BYTES')) bad(SOURCES.limits, 'BU4: a DOWNLOAD_MAX_BYTES file does not fit one message from the extension');
  if (b64(v('UPLOAD_FALLBACK_MAX')) > v('MAX_TO_EXTENSION_BYTES')) bad(SOURCES.limits, 'BU5: UPLOAD_FALLBACK_MAX bytes do not fit one message to the extension');
}

// ---------- rendering ----------

const HEADER = 'GENERATED by scripts/gen/contract.mjs from contract/{actions,sub_actions,limits,rules}.json: do not edit.';
const REGEN = 'Edit the JSON, then run `node scripts/gen/contract.mjs` (`scripts/gen/all --check` fails while this file is stale).';

// The contract with limits resolved, for rendering: limits as { NAME: { value, min?, max? } } and their docs apart
function prepared(c) {
  const problems = validateContract(c);
  if (problems.length) throw new Error(`the contract has ${problems.length} problem(s):\n  ${problems.join('\n  ')}`);
  const resolved = resolveLimits(c.limits);
  const limits = {}, docs = {};
  for (const [n, r] of Object.entries(resolved)) {
    limits[n] = Object.fromEntries(Object.entries(r).filter(([k]) => k !== 'doc'));
    docs[n] = r.doc;
  }
  return { ...c, limits, docs };
}

// Flat constants for the limits: NAME, and NAME_MIN / NAME_MAX for a range: [[name, value, doc]]
function flatLimits(p) {
  const out = [];
  for (const [n, r] of Object.entries(p.limits)) {
    out.push([n, r.value, p.docs[n]]);
    if ('min' in r) out.push([`${n}_MIN`, r.min, null]);
    if ('max' in r) out.push([`${n}_MAX`, r.max, null]);
  }
  return out;
}

// Values whose one-line form fits this many characters are written on one line (the rest: one entry per line)
const INLINE_MAX = 100;

// A JSON value as a literal in the target language (py: Python's True/False/None), indented by `step`
function literal(v, py, step, indent = 0) {
  const flat = flatLiteral(v, py);
  if (flat.length + indent <= INLINE_MAX || v === null || typeof v !== 'object') return flat;
  const pad = ' '.repeat(indent + step), end = ' '.repeat(indent);
  const items = Array.isArray(v) ? v.map(x => pad + literal(x, py, step, indent + step))
    : Object.entries(v).map(([k, x]) => `${pad}${JSON.stringify(k)}: ${literal(x, py, step, indent + step)}`);
  const [open, close] = Array.isArray(v) ? ['[', ']'] : ['{', '}'];
  return `${open}\n${items.join(',\n')},\n${end}${close}`;
}

function flatLiteral(v, py) {
  if (v === null) return py ? 'None' : 'null';
  if (typeof v === 'boolean') return py ? (v ? 'True' : 'False') : String(v);
  if (typeof v !== 'object') return JSON.stringify(v);
  if (Array.isArray(v)) return `[${v.map(x => flatLiteral(x, py)).join(', ')}]`;
  return `{${Object.entries(v).map(([k, x]) => `${JSON.stringify(k)}: ${flatLiteral(x, py)}`).join(', ')}}`;
}

const jsLiteral = v => literal(v, false, 2);

// extension/src/gen/contract.js's text
export function renderJs(c) {
  const p = prepared(c);
  const lines = [
    `// ${HEADER}`,
    `// ${REGEN}`,
    "// The extension contract (spec §1.2): every action's traits, browser_action's sub-actions, the limits and rules both",
    '// sides use. Pure data: nothing here touches chrome.*.',
    '',
    '// Frozen all the way down: the contract is read, never changed',
    'const deepFreeze = o => {',
    "  if (o && typeof o === 'object') for (const v of Object.values(o)) deepFreeze(v);",
    '  return Object.freeze(o);',
    '};',
    '',
    `export const ACTIONS = deepFreeze(${jsLiteral(p.actions)});`,
    `export const ACTION_NAMES = deepFreeze(${JSON.stringify(Object.keys(p.actions))});`,
    `export const SUB_ACTIONS = deepFreeze(${jsLiteral(p.subActions)});`,
    `export const SUB_ACTION_NAMES = deepFreeze(${JSON.stringify(Object.keys(p.subActions))});`,
    `export const LIMITS = deepFreeze(${jsLiteral(p.limits)});`,
    `export const RULES = deepFreeze(${jsLiteral(p.rules)});`,
    '// The native-messaging protocol version identify carries (spec §1.1, D2): RULES.wireProtocol',
    `export const WIRE_PROTOCOL = ${JSON.stringify(p.rules.wireProtocol)};`,
    '',
    '// Each limit as a constant (NAME_MIN / NAME_MAX: its range)',
  ];
  for (const [n, value, doc] of flatLimits(p)) {
    if (doc) lines.push(`// ${doc}`);
    lines.push(`export const ${n} = ${JSON.stringify(value)};`);
  }
  return lines.join('\n') + '\n';
}

// A JSON value as a Python literal
export const pyLiteral = v => literal(v, true, 4);

// A parsed type as a Python annotation (the typing names it needs go into `used`)
function pyType({ alts }, used, optional = false) {
  const one = a => {
    switch (a.kind) {
      case 'int': return 'int';
      case 'num': return 'float';
      case 'str': return 'str';
      case 'bool': return 'bool';
      case 'obj': used.add('Any'); return 'dict[str, Any]';
      case 'any': used.add('Any'); return 'Any';
      case 'null': return 'None';
      default: return `list[${pyType({ alts: a.item }, used)}]`;
    }
  };
  const types = [...new Set(alts.map(one))];
  if (types.includes('Any')) return 'Any';
  if (optional && !types.includes('None')) types.push('None');
  if (types.length === 1) return types[0];
  if (types.length === 2 && types.includes('None')) { used.add('Optional'); return `Optional[${types.find(t => t !== 'None')}]`; }
  used.add('Union');
  return `Union[${types.join(', ')}]`;
}

// A parsed type as a JSON Schema (FakeExtension checks payloads with these, additionalProperties false)
function jsonSchema({ alts, optional }) {
  const one = a => {
    switch (a.kind) {
      case 'int': return { type: 'integer' };
      case 'num': return { type: 'number' };
      case 'str': return { type: 'string' };
      case 'bool': return { type: 'boolean' };
      case 'obj': return { type: 'object' };
      case 'any': return {};
      case 'null': return { type: 'null' };
      default: return { type: 'array', items: jsonSchema({ alts: a.item, optional: false }) };
    }
  };
  const all = alts.map(one);
  if (optional && !alts.some(a => a.kind === 'null' || a.kind === 'any')) all.push({ type: 'null' });
  return all.length === 1 ? all[0] : { anyOf: all };
}

export function payloadSchema(payload) {
  const props = {}, required = [];
  for (const [k, t] of Object.entries(payload)) {
    const parsed = parseType(t);
    props[k] = jsonSchema(parsed);
    if (!parsed.optional) required.push(k);
  }
  return { type: 'object', properties: props, ...(required.length ? { required } : {}), additionalProperties: false };
}

const className = (action, suffix) => action[0].toUpperCase() + action.slice(1) + suffix;

// A TypedDict per field set: the required fields in a base class, the optional ones in the class itself (total=False).
// nullable: an optional field also takes None (payloads; a reply field takes None only when its type says null)
function typedDict(name, fields, doc, used, nullable) {
  const req = [], opt = [];
  for (const [k, t] of Object.entries(fields)) {
    const parsed = parseType(t);
    (parsed.optional ? opt : req).push(`    ${k}: ${pyType(parsed, used, nullable && parsed.optional)}`);
  }
  const out = [];
  if (req.length) {
    out.push(`class _${name}Required(TypedDict):`, `    """${name}'s required fields."""`, '', ...req, '', '');
  }
  out.push(`class ${name}(${req.length ? `_${name}Required` : 'TypedDict'}, total=False):`, `    """${doc}"""`);
  if (opt.length) out.push('', ...opt);
  out.push('', '');
  return out;
}

// mcp-server/browser_manage/shared/contract.py's text
export function renderPy(c) {
  const p = prepared(c);
  const used = new Set(['Any', 'Final', 'Literal', 'TypedDict']);
  const classes = [];
  const payloadTypes = [], replyTypes = [];
  for (const [name, a] of Object.entries(p.actions)) {
    classes.push(...typedDict(className(name, 'Payload'), a.payload, `The ${name} action's payload.`, used, true));
    payloadTypes.push(`    ${JSON.stringify(name)}: ${className(name, 'Payload')},`);
    if (a.reply.fields) {
      const what = a.reply.is === 'obj' ? `The ${name} action's reply.` : `One item of the ${name} action's reply (a list).`;
      classes.push(...typedDict(className(name, 'Reply'), a.reply.fields, what, used, false));
      replyTypes.push(`    ${JSON.stringify(name)}: ${className(name, 'Reply')},`);
    }
  }
  const schemas = Object.fromEntries(Object.entries(p.actions).map(([n, a]) => [n, payloadSchema(a.payload)]));
  const typing = [...used].sort().join(', ');
  const lines = [
    `# ${HEADER}`,
    `# ${REGEN}`,
    '"""The extension contract (spec §1.2): every action\'s traits, browser_action\'s sub-actions, the shared limits and rules."""',
    '',
    '# Python 3.9-safe (the native host imports its copy in native-host/bm_shared/): annotations stay strings, and only',
    '# typing names that exist on 3.9 are used',
    'from __future__ import annotations',
    '',
    `from typing import ${typing}`,
    '',
    `ActionName = Literal[${Object.keys(p.actions).map(n => JSON.stringify(n)).join(', ')}]`,
    `SubActionName = Literal[${Object.keys(p.subActions).map(n => JSON.stringify(n)).join(', ')}]`,
    '',
    `ACTIONS: Final[dict[str, dict[str, Any]]] = ${pyLiteral(p.actions)}`,
    `SUB_ACTIONS: Final[dict[str, dict[str, Any]]] = ${pyLiteral(p.subActions)}`,
    `LIMITS: Final[dict[str, dict[str, float]]] = ${pyLiteral(p.limits)}`,
    `RULES: Final[dict[str, Any]] = ${pyLiteral(p.rules)}`,
    '# The native-messaging protocol version identify carries (spec §1.1, D2): RULES["wireProtocol"]',
    `WIRE_PROTOCOL: Final = ${JSON.stringify(p.rules.wireProtocol)}`,
    '# Each action\'s payload as a JSON Schema (additionalProperties false): what FakeExtension checks every payload against',
    `PAYLOAD_SCHEMAS: Final[dict[str, dict[str, Any]]] = ${pyLiteral(schemas)}`,
    '',
    '# Each limit as a constant (NAME_MIN / NAME_MAX: its range)',
  ];
  for (const [n, value, doc] of flatLimits(p)) {
    lines.push(`${n}: Final = ${JSON.stringify(value)}${doc ? `  # ${doc}` : ''}`);
  }
  lines.push('', '', ...classes);
  lines.push('# Every action\'s payload TypedDict, and the reply TypedDict of those whose reply is an object (or a list of them)');
  lines.push(`PAYLOAD_TYPES: Final[dict[str, Any]] = {`, ...payloadTypes, '}');
  lines.push(`REPLY_TYPES: Final[dict[str, Any]] = {`, ...replyTypes, '}');
  return lines.join('\n') + '\n';
}

// A shared module's copy for the host: a header line, then the original unchanged
export function hostCopy(name, text) {
  return `# GENERATED copy of ${SHARED_DIR}/${name} by ${SELF}: do not edit; edit the original and regenerate.\n${text}`;
}

// Every output file's expected text: { relative path: text }. The host copies are of the shared dir as it will be
// once contract.py is written (its other modules as they are on disk)
export function outputs(root = ROOT) {
  const c = loadContract(root);
  const js = renderJs(c), py = renderPy(c);
  const out = { [JS_OUT]: js, [PY_OUT]: py };
  const shared = join(root, SHARED_DIR);
  const names = new Set(existsSync(shared) ? readdirSync(shared).filter(f => f.endsWith('.py')) : []);
  names.add('contract.py');
  for (const name of [...names].sort()) {
    const text = name === 'contract.py' ? py : readFileSync(join(shared, name), 'utf8');
    out[`${HOST_COPY_DIR}/${name}`] = hostCopy(name, text);
  }
  return out;
}

// Files in the host copy dir with no original any more (a shared module was removed)
function orphans(root, expected) {
  const dir = join(root, HOST_COPY_DIR);
  if (!existsSync(dir)) return [];
  return readdirSync(dir).filter(f => f.endsWith('.py')).map(f => `${HOST_COPY_DIR}/${f}`).filter(f => !(f in expected));
}

export function main(args, root = ROOT) {
  if (args.some(a => a !== '--check')) { console.error(`usage: node ${SELF} [--check]`); return 2; }
  let files;
  try { files = outputs(root); } catch (e) { console.error(e.message); return 2; }
  const stale = Object.entries(files).filter(([rel, text]) => {
    try { return readFileSync(join(root, rel), 'utf8') !== text; } catch { return true; }
  }).map(([rel]) => rel);
  const extra = orphans(root, files);
  if (args.includes('--check')) {
    if (!stale.length && !extra.length) return 0;
    for (const rel of stale) console.error(`${rel} is stale: run node ${SELF}`);
    for (const rel of extra) console.error(`${rel} copies a module ${SHARED_DIR} no longer has: delete it`);
    return 1;
  }
  for (const rel of stale) {
    mkdirSync(dirname(join(root, rel)), { recursive: true });
    writeFileSync(join(root, rel), files[rel]);
    console.log(`wrote ${rel}`);
  }
  for (const rel of extra) console.error(`${rel} copies a module ${SHARED_DIR} no longer has: delete it`);
  return extra.length ? 1 : 0;
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) process.exitCode = main(process.argv.slice(2));
