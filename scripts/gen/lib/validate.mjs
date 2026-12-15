// @ts-check
// The contract validator (CT2; scripts/gen/contract.mjs's helpers): every problem with contract/*.json as text, shapes,
// names that refer to nothing, and the timeout-budget invariants BU1-BU5 (architecture.md §3.2), before anything is
// written.
import { SLACK_S, budgetS, ownSeconds, samplePayloads } from './budget.mjs';
import { resolveLimits } from './limits.mjs';
import { SOURCES, finite, isName, isPlainObject, parseType } from './types.mjs';

/** @typedef {import('./types.mjs').Obj} Obj */
/** @typedef {import('./types.mjs').Limits} Limits */
/** @typedef {import('./types.mjs').Contract} Contract */
/**
 * Reports one problem: where (a file, an entry in it) and why
 * @typedef {(where: string, why: string) => void} Bad
 */
/**
 * What checking one budget (or worst case) needs: its payload's keys, the limits (null when they didn't resolve),
 * and a problem reporter bound to the budget's place
 * @typedef {{ has: (k: unknown) => boolean, lim: Limits | null, isLimit: (n: unknown) => boolean,
 *   bad: (why: string) => void }} BudgetCtx
 */

const ACTION_KEYS = ['budget', 'focus', 'inPage', 'payload', 'reply', 'resend', 'source', 'worstCase'];
const SUB_ACTION_KEYS = ['domLimits', 'focus', 'honors', 'input', 'navigation', 'reported', 'tabLevel'];
const SUB_ACTION_TRAITS = ['input', 'tabLevel', 'navigation', 'reported', 'focus'];
const SOURCES_OK = ['native', 'popup', 'both'];
const BUDGET_BASES = ['DEFAULT_S', 'ACTION_S', 'SHOT_S', 'CDP_S'];
const BUDGET_KEYS = ['base', 'plusMs', 'plusS', 'transferIf', 'perItem', 'maxS'];
const WORST_CASE_KEYS = ['s', 'plusMs', 'plusS', 'slackS', 'note'];
const TERM_KEYS = ['key', 'limit', 'upTo', 'when', 'nonPositive', 'default'];
const RULE_KEYS = [
  'browserPage', 'newTabUrls', 'hogPatterns', 'featureKeys', 'coldStart', 'disposeThreshold', 'highConfidenceDecisions',
  'staleHours', 'handleName', 'profileName', 'scriptAllowlistDefault', 'failureFields', 'wireProtocol',
];
// The limits checkInvariants reads
const INVARIANT_LIMITS = ['LOAD_WAIT_S', 'MAX_TIMEOUT_S', 'TRANSFER_S', 'PENDING_TTL_S', 'WAIT_SLICE_MS', 'CDP_S',
  'WAIT_MAX_MS', 'DOWNLOAD_MAX_BYTES', 'FIELDS_ROOM_BYTES', 'MAX_FROM_EXTENSION_BYTES', 'UPLOAD_FALLBACK_MAX',
  'MAX_TO_EXTENSION_BYTES'];

/** @type {(o: Obj, allowed: string[]) => string[]} */
const unknownKeys = (o, allowed) => Object.keys(o).filter(k => !allowed.includes(k));

/**
 * Every problem with the contract, as text (empty when it is sound): shapes, names that refer to nothing, and BU1-BU5
 * @param {any} c the four files as parsed JSON
 * @returns {string[]}
 */
export function validateContract(c) {
  /** @type {string[]} */
  const problems = [];
  /** @type {Bad} */
  const bad = (where, why) => { problems.push(`${where}: ${why}`); };
  for (const [key, rel] of Object.entries(SOURCES)) if (!isPlainObject(c?.[key])) bad(rel, 'must be a JSON object');
  if (problems.length) return problems;
  /** @type {Limits | null} */
  let lim = null;
  try { lim = resolveLimits(c.limits); } catch (e) { bad(SOURCES.limits, /** @type {Error} */ (e).message); }
  if (lim) checkLimits(c.limits, lim, bad);
  for (const [name, a] of Object.entries(c.actions)) checkAction(name, a, lim, bad);
  checkSubActions(c, bad);
  checkRules(c.rules, bad);
  if (lim && !problems.length) checkInvariants(c, lim, bad);
  return problems;
}

/**
 * @param {Obj} raw limits.json as written
 * @param {Limits} lim its numbers resolved
 * @param {Bad} bad
 */
function checkLimits(raw, lim, bad) {
  const flat = new Set(Object.keys(raw));
  for (const [name, entry] of Object.entries(raw)) checkLimit(name, entry, lim[name], flat, bad);
}

/**
 * One limit: its name, its keys, a one-line doc, value within min..max, no NAME_MIN/NAME_MAX clash with another limit
 * @param {string} name
 * @param {Obj} entry as written
 * @param {import('./types.mjs').Limit} r its numbers resolved
 * @param {Set<string>} flat every limit's name
 * @param {Bad} bad
 */
function checkLimit(name, entry, r, flat, bad) {
  const where = `${SOURCES.limits}: ${name}`;
  if (!/^[A-Z][A-Z0-9_]*$/.test(name)) bad(where, 'the name must be UPPER_SNAKE_CASE');
  const extra = unknownKeys(entry, ['value', 'min', 'max', 'doc']);
  if (extra.length) bad(where, `unknown keys ${extra.join(', ')} (value, min, max, doc)`);
  // One line: it becomes a // and # comment in the generated files
  const doc = entry.doc;
  if (typeof doc !== 'string' || !doc.trim() || /[\r\n]/.test(doc)) bad(where, 'needs a doc of one line');
  checkRange(where, name, r, flat, bad);
}

/**
 * A limit's range holds its value, and NAME_MIN / NAME_MAX (the generated range constants) name no other limit
 * @param {string} where
 * @param {string} name
 * @param {import('./types.mjs').Limit} r
 * @param {Set<string>} flat
 * @param {Bad} bad
 */
function checkRange(where, name, r, flat, bad) {
  if (r.min !== undefined && r.min > r.value) bad(where, `min ${r.min} is above value ${r.value}`);
  if (r.max !== undefined && r.max < r.value) bad(where, `max ${r.max} is below value ${r.value}`);
  for (const k of ['min', 'max']) {
    const twin = `${name}_${k.toUpperCase()}`;
    if (k in r && flat.has(twin)) bad(where, `${twin} is also a limit's name`);
  }
}

/**
 * Whether spec is a type of the mini-language (reported when not)
 * @param {string} where
 * @param {unknown} spec
 * @param {Bad} bad
 */
function checkType(where, spec, bad) {
  try { parseType(spec); return true; } catch (e) { bad(where, /** @type {Error} */ (e).message); return false; }
}

/**
 * One action of actions.json: exactly its eight keys, then each of them
 * @param {string} name
 * @param {unknown} a
 * @param {Limits | null} lim
 * @param {Bad} bad
 */
function checkAction(name, a, lim, bad) {
  const where = `${SOURCES.actions}: ${name}`;
  if (!isName(name)) bad(where, 'the name must be a camelCase identifier');
  if (!isPlainObject(a)) { bad(where, 'must be an object'); return; }
  const keys = Object.keys(a).sort();
  if (keys.join() !== ACTION_KEYS.join()) {
    bad(where, `needs exactly ${ACTION_KEYS.join(', ')} (has ${keys.join(', ')})`);
  }
  if (!isPlainObject(a.payload)) { bad(where, 'payload must be an object of key: type'); return; }
  for (const [k, t] of Object.entries(a.payload)) checkType(`${where}: payload.${k}`, t, bad);
  /** @type {(k: unknown) => boolean} */
  const has = k => Object.hasOwn(a.payload, String(k));
  if (!SOURCES_OK.includes(a.source)) bad(where, `source must be one of ${SOURCES_OK.join(', ')}`);
  checkInPage(where, a.inPage, has, bad);
  checkResendFocus(where, a, has, bad);
  checkBudget(a.budget, budgetCtx(`${where}: budget`, has, lim, bad), true);
  checkBudget(a.worstCase, budgetCtx(`${where}: worstCase`, has, lim, bad), false);
  checkReply(`${where}: reply`, a.reply, bad);
}

/**
 * @param {string} where
 * @param {(k: unknown) => boolean} has
 * @param {Limits | null} lim
 * @param {Bad} bad
 * @returns {BudgetCtx}
 */
function budgetCtx(where, has, lim, bad) {
  return { has, lim, isLimit: n => !lim || (typeof n === 'string' && n in lim), bad: why => bad(where, why) };
}

/**
 * resend: "safe", "unsafe" or {"safeUnless": <payload key>}; focus: null or {"whenKey": <payload key>}
 * @param {string} where
 * @param {Obj} a
 * @param {(k: unknown) => boolean} has
 * @param {Bad} bad
 */
function checkResendFocus(where, a, has, bad) {
  /** @type {(v: unknown, key: string) => boolean} */
  const oneKey = (v, key) => isPlainObject(v) && Object.keys(v).join() === key && has(v[key]);
  if (!(a.resend === 'safe' || a.resend === 'unsafe' || oneKey(a.resend, 'safeUnless'))) {
    bad(where, 'resend must be "safe", "unsafe" or {"safeUnless": <payload key>}');
  }
  if (!(a.focus === null || oneKey(a.focus, 'whenKey'))) bad(where, 'focus must be null or {"whenKey": <payload key>}');
}

// inPage's object forms: { form: whether its value is sound }
/** @type {Record<string, (v: any, has: (k: unknown) => boolean) => boolean>} */
const IN_PAGE_FORMS = {
  anyKey: (v, has) => Array.isArray(v) && v.length > 0 && v.every(has),
  equals: (v, has) => isPlainObject(v) && Object.keys(v).length > 0 && Object.keys(v).every(has),
  subAction: (v, has) => v === 'notTabLevel' && has('action'),
};

/**
 * @param {string} where
 * @param {unknown} v
 * @param {(k: unknown) => boolean} has
 * @param {Bad} bad
 */
function checkInPage(where, v, has, bad) {
  if (v === true || v === false) return;
  const k = isPlainObject(v) ? Object.keys(v) : [];
  const form = k.length === 1 && Object.hasOwn(IN_PAGE_FORMS, k[0]) ? IN_PAGE_FORMS[k[0]] : null;
  if (isPlainObject(v) && form && form(v[k[0]], has)) return;
  bad(where, 'inPage must be true, false, {"anyKey": [payload keys]}, {"equals": {payload key: value}} or '
    + '{"subAction": "notTabLevel"}');
}

// A plusMs term's rules, in the order their problems are reported: [is it broken?, why]
/** @type {[(t: Obj, c: BudgetCtx) => unknown, (t: Obj) => string][]} */
const TERM_RULES = [
  [t => t.limit && t.upTo, t => `plusMs term ${t.key}: limit or upTo, not both`],
  [t => 'nonPositive' in t && !(t.limit && t.nonPositive === 'default'),
    t => `plusMs term ${t.key}: nonPositive is "default", with limit only`],
  [(t, c) => 'default' in t && !(t.upTo && c.lim && t.default in c.lim),
    t => `plusMs term ${t.key}: default is a limit, with upTo only`],
  [(t, c) => t.limit && c.lim && !(t.limit in c.lim && 'min' in c.lim[t.limit] && 'max' in c.lim[t.limit]),
    t => `plusMs term ${t.key}: limit ${t.limit} must be a limit with min and max`],
  [(t, c) => t.upTo && c.lim && !(t.upTo in c.lim), t => `plusMs term ${t.key}: upTo ${t.upTo} is not a limit`],
  [(t, c) => t.when && !(isPlainObject(t.when) && Object.keys(t.when).every(c.has)),
    t => `plusMs term ${t.key}: when needs payload keys`],
];

/**
 * A budget's plusMs: a list of payload keys or { key, limit | upTo, when?, nonPositive?, default? } terms
 * @param {unknown} terms
 * @param {BudgetCtx} c
 */
function checkTerms(terms, c) {
  if (!Array.isArray(terms)) { c.bad('plusMs must be a list'); return; }
  for (const t of terms) {
    if (typeof t === 'string') { if (!c.has(t)) c.bad(`plusMs key ${t} is not a payload key`); continue; }
    if (!isPlainObject(t) || !c.has(t.key)) { c.bad(`plusMs term ${JSON.stringify(t)} needs a payload key`); continue; }
    const extra = unknownKeys(t, TERM_KEYS);
    if (extra.length) c.bad(`plusMs term ${t.key}: unknown keys ${extra.join(', ')}`);
    for (const [broken, why] of TERM_RULES) if (broken(t, c)) c.bad(why(t));
  }
}

// One checker per budget / worst-case key, in the order their problems are reported (each runs when its key is there)
/** @type {Record<string, (b: Obj, c: BudgetCtx) => void>} */
const BUDGET_CHECKS = {
  s: (b, c) => {
    const limits = Array.isArray(b.s) && b.s.every(n => typeof n === 'string' && c.isLimit(n));
    if (!limits) c.bad('s must be a list of limits');
  },
  plusMs: (b, c) => checkTerms(b.plusMs, c),
  plusS: (b, c) => { if (!(finite(b.plusS) && b.plusS >= 0)) c.bad('plusS must be a number >= 0'); },
  transferIf: (b, c) => {
    if (!(b.transferIf === true || c.has(b.transferIf))) c.bad('transferIf must be true or a payload key');
  },
  perItem: (b, c) => {
    const p = b.perItem;
    const s = isPlainObject(p) && (finite(p.s) || (typeof p.s === 'string' && c.isLimit(p.s)));
    if (!(s && c.has(p.key))) c.bad('perItem must be {"key": <payload key>, "s": <seconds or a limit>}');
  },
  maxS: (b, c) => { if (!(typeof b.maxS === 'string' && c.isLimit(b.maxS))) c.bad('maxS must be a limit'); },
  note: (b, c) => { if (typeof b.note !== 'string') c.bad('note must be text'); },
  // A BU1 exception: less slack than SLACK_S, only with a note saying why
  slackS: (b, c) => {
    if (!(finite(b.slackS) && b.slackS >= 0 && b.slackS < SLACK_S && typeof b.note === 'string' && b.note.trim())) {
      c.bad(`slackS (a BU1 exception) must be a number in 0..${SLACK_S} with a note saying why`);
    }
  },
};

/**
 * An action's budget (isBudget) or worst case: the keys each may have, then each key's checker
 * @param {unknown} b
 * @param {BudgetCtx} c
 * @param {boolean} isBudget
 */
function checkBudget(b, c, isBudget) {
  if (!isPlainObject(b)) { c.bad('must be an object'); return; }
  const allowed = isBudget ? BUDGET_KEYS : WORST_CASE_KEYS;
  const extra = unknownKeys(b, allowed);
  if (extra.length) c.bad(`unknown keys ${extra.join(', ')} (${allowed.join(', ')})`);
  if (isBudget && !BUDGET_BASES.includes(b.base)) c.bad(`base must be one of ${BUDGET_BASES.join(', ')}`);
  if (isBudget && !c.isLimit(b.base)) c.bad(`base ${b.base} is not a limit`);
  for (const [key, check] of Object.entries(BUDGET_CHECKS)) if (key in b) check(b, c);
}

/**
 * @param {string} where
 * @param {unknown} r
 * @param {Bad} bad
 */
function checkReply(where, r, bad) {
  if (!isPlainObject(r) || typeof r.is !== 'string') { bad(where, 'must be {"is": <type>, "fields"?: {...}}'); return; }
  const extra = unknownKeys(r, ['is', 'fields']);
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

/**
 * sub_actions.json: each sub-action's keys, traits and honors
 * @param {Contract} c
 * @param {Bad} bad
 */
function checkSubActions(c, bad) {
  const actionPayload = c.actions.action?.payload;
  if (!isPlainObject(actionPayload)) {
    bad(SOURCES.subActions, 'actions.json needs the "action" action (browser_action)');
    return;
  }
  if (!Object.keys(c.subActions).length) bad(SOURCES.subActions, 'has no sub-actions');
  for (const [name, s] of Object.entries(c.subActions)) {
    const where = `${SOURCES.subActions}: ${name}`;
    if (!isName(name)) bad(where, 'the name must be a camelCase identifier');
    if (!isPlainObject(s)) { bad(where, 'must be an object'); continue; }
    const keys = Object.keys(s).sort();
    if (keys.join() !== SUB_ACTION_KEYS.join()) {
      bad(where, `needs exactly ${SUB_ACTION_KEYS.join(', ')} (has ${keys.join(', ')})`);
    }
    for (const t of SUB_ACTION_TRAITS) if (typeof s[t] !== 'boolean') bad(where, `${t} must be true or false`);
    checkHonors(where, s, actionPayload, bad);
  }
}

/**
 * A sub-action's honors per channel, and domLimits naming exactly the fields cdp honours and dom doesn't
 * @param {string} where
 * @param {Obj} s
 * @param {Obj} actionPayload
 * @param {Bad} bad
 */
function checkHonors(where, s, actionPayload, bad) {
  const h = s.honors;
  if (!isPlainObject(h) || Object.keys(h).sort().join() !== 'cdp,dom') {
    bad(where, 'honors must be {"cdp": [...], "dom": [...] or null}');
    return;
  }
  /** @type {(v: unknown, what: string) => string[]} */
  const list = (v, what) => {
    if (!Array.isArray(v) || new Set(v).size !== v.length) {
      bad(where, `honors.${what} must be a list of distinct fields`);
      return [];
    }
    for (const f of v) {
      if (!Object.hasOwn(actionPayload, f)) bad(where, `honors.${what}: ${f} is not a payload key of "action"`);
    }
    return v;
  };
  const cdp = list(h.cdp, 'cdp');
  const limits = s.domLimits;
  if (!isPlainObject(limits) || !Object.values(limits).every(r => typeof r === 'string' && r.trim())) {
    bad(where, 'domLimits must be an object of field: reason');
    return;
  }
  if (h.dom === null) {
    if (Object.keys(limits).join() !== '*') {
      bad(where, 'with honors.dom null (unavailable without the debugger), domLimits must be {"*": reason}');
    }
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

/** @type {(v: unknown) => boolean} a non-empty list of distinct non-empty strings */
const strings = v => Array.isArray(v) && v.length > 0 && v.every(x => typeof x === 'string' && x)
  && new Set(v).size === v.length;
/** @type {(v: unknown) => boolean} */
const positive = v => finite(v) && v > 0;

// rules.json's checks, in the order their problems are reported; regex(what, src) reports a source that isn't a regex
/** @type {((r: Obj, bad: (why: string) => void, regex: (what: string, src: string) => void) => void)[]} */
const RULE_CHECKS = [
  (r, bad, regex) => {
    const p = r.browserPage;
    if (!isPlainObject(p) || typeof p.pattern !== 'string' || !Array.isArray(p.except)) {
      bad('browserPage must be {"pattern": regex, "except": [urls]}');
    } else regex('browserPage.pattern', p.pattern);
  },
  (r, bad) => {
    for (const k of ['newTabUrls', 'featureKeys', 'scriptAllowlistDefault', 'failureFields']) {
      if (!strings(r[k])) bad(`${k} must be a list of distinct strings`);
    }
    if (Array.isArray(r.failureFields) && r.failureFields.includes('error')) {
      bad('failureFields lists the fields beside "error", not "error" itself');
    }
  },
  (r, bad) => {
    if (!isPlainObject(r.hogPatterns) || !Object.values(r.hogPatterns).every(v => typeof v === 'string')) {
      bad('hogPatterns must be {pattern: reason}');
    }
  },
  (r, bad) => {
    const c = r.coldStart;
    if (!isPlainObject(c) || !Number.isInteger(c.decisions) || !Number.isInteger(c.minPerOutcome)) {
      bad('coldStart must be {"decisions": int, "minPerOutcome": int}');
    }
  },
  (r, bad) => {
    if (!(positive(r.disposeThreshold) && r.disposeThreshold < 1)) bad('disposeThreshold must be in 0..1');
  },
  (r, bad) => {
    for (const k of ['highConfidenceDecisions', 'staleHours']) if (!positive(r[k])) bad(`${k} must be a number > 0`);
  },
  (r, bad) => {
    if (!(Number.isInteger(r.wireProtocol) && r.wireProtocol > 0)) bad('wireProtocol must be an integer > 0');
  },
  (r, bad, regex) => {
    if (!isPlainObject(r.handleName) || typeof r.handleName.pattern !== 'string') {
      bad('handleName must be {"pattern": regex}');
    } else regex('handleName.pattern', r.handleName.pattern);
  },
  (r, bad, regex) => {
    const p = r.profileName;
    if (!isPlainObject(p) || typeof p.drop !== 'string' || !Number.isInteger(p.maxLength)) {
      bad('profileName must be {"drop": regex, "maxLength": int}');
    } else regex('profileName.drop', p.drop);
  },
];

/**
 * rules.json: every rule present, each of the shape its users read
 * @param {Obj} r
 * @param {Bad} bad
 */
function checkRules(r, bad) {
  const where = SOURCES.rules;
  const missing = RULE_KEYS.filter(k => !(k in r));
  if (missing.length) { bad(where, `missing ${missing.join(', ')}`); return; }
  /** @type {(why: string) => void} */
  const here = why => bad(where, why);
  /** @type {(what: string, src: string) => void} */
  const regex = (what, src) => {
    try { new RegExp(src); } catch (e) { here(`${what} is not a regex: ${/** @type {Error} */ (e).message}`); }
  };
  for (const check of RULE_CHECKS) check(r, here, regex);
}

/**
 * The timeout-budget and message-size invariants (architecture.md §3.2)
 * @param {Contract} c
 * @param {Limits} lim
 * @param {Bad} bad
 */
function checkInvariants(c, lim, bad) {
  const missing = INVARIANT_LIMITS.filter(n => !(n in lim));
  if (missing.length) { bad(SOURCES.limits, `the invariants need ${missing.join(', ')}`); return; }
  checkBu1(c, lim, bad);
  /** @type {(n: string) => number} */
  const v = n => lim[n].value;
  // BU2: the host keeps a request's bookkeeping longer than any client waits
  if (!(v('PENDING_TTL_S') > v('MAX_TIMEOUT_S'))) bad(SOURCES.limits, 'BU2: PENDING_TTL_S must be > MAX_TIMEOUT_S');
  // BU3: a wait_for slice's IPC wait fits the cap, and a slice fits one waitFor call
  const slice = v('WAIT_SLICE_MS') / 1000 + v('CDP_S') + SLACK_S + v('LOAD_WAIT_S');
  if (slice > v('MAX_TIMEOUT_S')) {
    bad(SOURCES.limits, `BU3: a wait_for slice's IPC wait ${slice}s is over MAX_TIMEOUT_S`);
  }
  if (v('WAIT_SLICE_MS') > v('WAIT_MAX_MS')) bad(SOURCES.limits, 'BU3: WAIT_SLICE_MS must be <= WAIT_MAX_MS');
  // BU4, BU5: base64 of the largest file plus the other fields fits one native message, each way
  /** @type {(n: number) => number} */
  const b64 = n => Math.ceil(n / 3) * 4 + v('FIELDS_ROOM_BYTES');
  if (b64(v('DOWNLOAD_MAX_BYTES')) > v('MAX_FROM_EXTENSION_BYTES')) {
    bad(SOURCES.limits, 'BU4: a DOWNLOAD_MAX_BYTES file does not fit one message from the extension');
  }
  if (b64(v('UPLOAD_FALLBACK_MAX')) > v('MAX_TO_EXTENSION_BYTES')) {
    bad(SOURCES.limits, 'BU5: UPLOAD_FALLBACK_MAX bytes do not fit one message to the extension');
  }
}

/**
 * BU1: every action's IPC wait outlasts its extension worst case (plus the load wait when in the page) by SLACK_S, or
 * by the worst case's own slackS (a documented exception)
 * @param {Contract} c
 * @param {Limits} lim
 * @param {Bad} bad
 */
function checkBu1(c, lim, bad) {
  for (const [name, a] of Object.entries(c.actions)) {
    const load = a.inPage === false ? 0 : lim.LOAD_WAIT_S.value;
    const slack = a.worstCase.slackS ?? SLACK_S;
    for (const p of samplePayloads(a, lim)) {
      const wait = budgetS(c, lim, name, p), worst = ownSeconds(a.worstCase, p, lim) + load + slack;
      if (wait >= worst) continue;
      bad(`${SOURCES.actions}: ${name}`,
        `BU1: budget ${wait}s < worst case + ${slack}s = ${worst}s for payload ${JSON.stringify(p)}`);
    }
  }
}
