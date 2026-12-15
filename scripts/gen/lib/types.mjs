// @ts-check
// The contract's files and value shapes, and its type mini-language (scripts/gen/contract.mjs's helpers): parsing a
// type, and writing one as a Python annotation, a JSDoc type or a JSON Schema.

/**
 * A parsed JSON object (the contract's files are plain JSON, checked by validate.mjs before anything reads them)
 * @typedef {Record<string, any>} Obj
 */
/**
 * One alternative of a type: a basic kind, or `list` of an item type
 * @typedef {{ kind: string, item?: Alt[] }} Alt
 */
/**
 * A parsed type spec
 * @typedef {{ optional: boolean, alts: Alt[] }} Type
 */
/**
 * A limit with its numbers resolved (resolveLimits)
 * @typedef {{ value: number, min?: number, max?: number, doc?: string }} Limit
 */
/** @typedef {Record<string, Limit>} Limits */
/**
 * The four contract files as parsed JSON
 * @typedef {{ actions: Obj, subActions: Obj, limits: Obj, rules: Obj }} Contract
 */

export const SOURCES = {
  actions: 'contract/actions.json', subActions: 'contract/sub_actions.json', limits: 'contract/limits.json',
  rules: 'contract/rules.json',
};
export const BASIC_TYPES = ['int', 'num', 'str', 'bool', 'obj', 'any', 'null'];

/** @type {(v: unknown) => v is Obj} */
export const isPlainObject = v => !!v && typeof v === 'object' && !Array.isArray(v);
/** @param {unknown} s */
export const isName = s => typeof s === 'string' && /^[a-z][A-Za-z0-9]*$/.test(s);
/** @type {(v: unknown) => v is number} */
export const finite = v => typeof v === 'number' && Number.isFinite(v);

// ---------- the type mini-language: int num str bool obj any null, list<T>, a|b, a trailing ? = optional ----------
// Optional means "may be absent, or null" in a payload (BASE sends null for keys it leaves unset) and "may be absent"
// in a reply (a reply field that can be null says so: T|null), as BASE's typed_fields drops a null its shapes don't
// allow

/**
 * A type spec as { optional, alts: [{ kind, item? }] }; throws on a malformed one
 * @param {unknown} spec
 * @returns {Type}
 */
export function parseType(spec) {
  if (typeof spec !== 'string' || !spec.trim()) throw new Error(`bad type ${JSON.stringify(spec)}: a non-empty string`);
  const s = spec.trim();
  const optional = s.endsWith('?');
  return { optional, alts: parseUnion(optional ? s.slice(0, -1) : s, spec) };
}

/**
 * @param {string} s
 * @param {string} whole the spec, for the error text
 * @returns {Alt[]}
 */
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

/**
 * @param {string} p
 * @param {string} whole
 * @returns {Alt}
 */
function parseAlt(p, whole) {
  if (BASIC_TYPES.includes(p)) return { kind: p };
  const m = /^list<(.+)>$/.exec(p);
  if (m) return { kind: 'list', item: parseUnion(m[1], whole) };
  throw new Error(`bad type ${JSON.stringify(whole)}: unknown part ${JSON.stringify(p)} `
    + '(int num str bool obj any null list<T>, a|b, ?)');
}

// Each basic kind as a Python annotation (`list` is built from its item)
/** @type {Record<string, string>} */
const PY_KINDS = {
  int: 'int', num: 'float', str: 'str', bool: 'bool', obj: 'dict[str, Any]', any: 'Any', null: 'None',
};

/**
 * A parsed type as a Python annotation (the typing names it needs go into `used`)
 * @param {{ alts: Alt[] }} type
 * @param {Set<string>} used
 * @param {boolean} [optional] an optional field also takes None
 * @returns {string}
 */
export function pyType({ alts }, used, optional = false) {
  /** @param {Alt} a */
  const one = a => {
    const t = a.kind === 'list' ? `list[${pyType({ alts: a.item ?? [] }, used)}]` : PY_KINDS[a.kind];
    if (t.includes('Any')) used.add('Any');
    return t;
  };
  const types = [...new Set(alts.map(one))];
  if (types.includes('Any')) return 'Any';
  if (optional && !types.includes('None')) types.push('None');
  if (types.length === 1) return types[0];
  if (types.length === 2 && types.includes('None')) {
    used.add('Optional');
    return `Optional[${types.find(t => t !== 'None')}]`;
  }
  used.add('Union');
  return `Union[${types.join(', ')}]`;
}

// Each basic kind as a JSDoc (TypeScript) type (`list` is built from its item)
/** @type {Record<string, string>} */
const JSDOC_KINDS = {
  int: 'number', num: 'number', str: 'string', bool: 'boolean', obj: 'Record<string, any>', any: 'any', null: 'null',
};

/**
 * A parsed type as a JSDoc type (optional: the field may also be null, as an optional payload key may)
 * @param {{ alts: Alt[] }} type
 * @param {boolean} [optional]
 * @returns {string}
 */
export function jsdocType({ alts }, optional = false) {
  /** @param {Alt} a */
  const one = a => (a.kind === 'list' ? `Array<${jsdocType({ alts: a.item ?? [] })}>` : JSDOC_KINDS[a.kind]);
  const types = [...new Set(alts.map(one))];
  if (types.includes('any')) return 'any';
  if (optional && !types.includes('null')) types.push('null');
  return types.join(' | ');
}

// Each basic kind as a JSON Schema (`list` is built from its item)
/** @type {Record<string, Obj>} */
const SCHEMA_KINDS = {
  int: { type: 'integer' }, num: { type: 'number' }, str: { type: 'string' }, bool: { type: 'boolean' },
  obj: { type: 'object' }, any: {}, null: { type: 'null' },
};

/**
 * A parsed type as a JSON Schema (FakeExtension checks payloads with these, additionalProperties false)
 * @param {Type} type
 * @returns {Obj}
 */
function jsonSchema({ alts, optional }) {
  /** @param {Alt} a */
  const one = a => (a.kind === 'list' ? { type: 'array', items: jsonSchema({ alts: a.item ?? [], optional: false }) }
    : { ...SCHEMA_KINDS[a.kind] });
  /** @type {Obj[]} */
  const all = alts.map(one);
  if (optional && !alts.some(a => a.kind === 'null' || a.kind === 'any')) all.push({ type: 'null' });
  return all.length === 1 ? all[0] : { anyOf: all };
}

/**
 * An action's payload as a JSON Schema object (additionalProperties false; the non-optional keys required)
 * @param {Obj} payload key: type spec
 * @returns {Obj}
 */
export function payloadSchema(payload) {
  /** @type {Obj} */
  const props = {};
  const required = [];
  for (const [k, t] of Object.entries(payload)) {
    const parsed = parseType(t);
    props[k] = jsonSchema(parsed);
    if (!parsed.optional) required.push(k);
  }
  return { type: 'object', properties: props, ...(required.length ? { required } : {}), additionalProperties: false };
}
