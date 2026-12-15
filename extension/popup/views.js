// @ts-check
// The popup's renderers: pure functions from the state to HTML. Every value interpolated into a template goes through
// the html tag, which escapes it unless it is HTML another html`` built (spec PU1): a hostile tab title, URL or group
// name stays text.
import { MS_PER_MINUTE } from '../src/core/numbers.js';
import { browserName } from '../src/core/urls.js';
import { temperature, viewTabs } from './state.js';

/**
 * @typedef {import('./state.js').PopupState} PopupState
 * @typedef {import('./state.js').Tab} Tab
 * @typedef {{ now: number, faviconBase: string }} Env  the time to render at; api.faviconBase()
 */

const MINS_PER_HOUR = 60;
const PERCENT = 100;
// Dispose badges: over this many percent likely to be closed is red, over the second amber, else green
const DISPOSE_PCT = 80;
const MAYBE_PCT = 60;

/** HTML that html`` built: inserted as it is by html``, unlike any other value */
export class SafeHtml {
  /** @param {string} text */
  constructor(text) { this.text = text; }
  toString() { return this.text; }
}

/**
 * Text with every character that could end an attribute or open a tag escaped ('' for an empty or missing one).
 * @param {unknown} str
 */
export function escapeHtml(str) {
  if (!str) return '';
  return String(str).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/**
 * A value as html`` inserts it: SafeHtml as it is, a list item by item, nothing for null, undefined or false, anything
 * else escaped as text (0 included).
 * @param {unknown} v
 * @returns {string}
 */
const insert = v => {
  if (v instanceof SafeHtml) return v.text;
  if (Array.isArray(v)) return v.map(insert).join('');
  if (v == null || v === false) return '';
  return escapeHtml(String(v));
};

/**
 * The escaping template tag: html`<b>${title}</b>`.
 * @param {TemplateStringsArray} strings
 * @param {...unknown} values
 * @returns {SafeHtml}
 */
export function html(strings, ...values) {
  return new SafeHtml(strings.reduce((out, s, i) => out + insert(values[i - 1]) + s));
}

/**
 * A URL's host as a row shows it (the text itself when it isn't a URL).
 * @param {string | undefined} url
 */
export function hostOf(url) {
  try { return new URL(String(url)).hostname; } catch { return url || ''; }
}

/** @param {string} text */
export const listMessage = text => html`<div class="empty">${text}</div>`;

/** @param {string} text */
export const loadingMessage = text => html`<div class="loading"><div class="spinner"></div>${text}</div>`;

/**
 * The browser's cached favicon of a tab's page, through the extension's own _favicon URL; null for anything but an
 * http(s) page (browser pages). A memory-scan row without a url takes its tab's.
 * @param {Tab} t
 * @param {PopupState} state
 * @param {Env} env
 */
export function faviconSrc(t, state, env) {
  const url = t.url ?? state.tabs.find(a => a.id === t.id)?.url;
  return url && /^https?:/.test(url) ? `${env.faviconBase}?pageUrl=${encodeURIComponent(url)}&size=16` : null;
}

/**
 * Idle time as a badge shows it: minutes, or hours from 60 minutes on.
 * @param {number} mins
 */
const idleText = mins => (mins >= MINS_PER_HOUR ? Math.round(mins / MINS_PER_HOUR) + 'h' : mins + 'm');

/**
 * The temperature and dispose badges of a row (from the tracking data and the classifier).
 * @param {Tab} t
 * @param {PopupState} state
 * @param {Env} env
 * @returns {SafeHtml[]}
 */
function learnedBadges(t, state, env) {
  const badges = [];
  const tr = state.tracking[t.id];
  if (tr && tr.lastVisitedAt) {
    const temp = temperature((env.now - tr.lastVisitedAt) / MS_PER_MINUTE);
    badges.push(html`<span class="badge badge-${temp}">${temp}</span>`);
  }
  const disposable = state.disposable.find(d => d.id === t.id);
  if (disposable) {
    const pct = Math.round(disposable.dispose_probability * PERCENT);
    const cls = pct > DISPOSE_PCT ? 'badge-dispose' : pct > MAYBE_PCT ? 'badge-maybe' : 'badge-safe';
    badges.push(html`<span class="badge ${cls}">${pct}%</span>`);
  }
  return badges;
}

/**
 * The memory, idle and group badges of a row.
 * @param {Tab} t
 * @param {PopupState} state
 * @returns {SafeHtml[]}
 */
function measuredBadges(t, state) {
  const badges = [];
  const mem = state.memory?.tabs?.find(m => m.id === t.id);
  if (mem && Number(mem.memory_mb) > 0) {
    badges.push(html`<span class="badge ${mem.hog ? 'badge-hog' : 'badge-memory'}">${mem.memory_mb}MB</span>`);
  }
  const stale = state.stale.find(s => s.id === t.id);
  if (stale) badges.push(html`<span class="badge badge-stale">${idleText(stale.idle_mins)} idle</span>`);
  if (t.groupInfo) badges.push(html`<span class="badge badge-group">${t.groupInfo.title || t.groupInfo.color}</span>`);
  return badges;
}

/**
 * One tab's row: favicon, title, host, badges, close button.
 * @param {Tab} t
 * @param {PopupState} state
 * @param {Env} env
 */
export function tabRow(t, state, env) {
  const icon = faviconSrc(t, state, env);
  return html`
      <div class="tab-item" data-tab-id="${t.id}">
        ${icon ? html`<img class="favicon" src="${icon}">` : html`<span class="favicon"></span>`}
        <div class="info">
          <div class="title">${t.title || 'Untitled'}</div>
          <div class="url">${hostOf(t.url)}</div>
        </div>
        <div class="meta">
          ${[...learnedBadges(t, state, env), ...measuredBadges(t, state)]}
          <button class="btn-close-tab" data-tab-id="${t.id}" title="Close tab">&times;</button>
        </div>
      </div>
    `;
}

/**
 * The list of the state's view: a row per tab, or why there is none.
 * @param {PopupState} state
 * @param {Env} env
 */
export function tabList(state, env) {
  const tabs = viewTabs(state);
  if (!tabs.length) return listMessage(state.view === 'all' ? 'No tabs found' : `No ${state.view} tabs found`);
  return html`${tabs.map(t => tabRow(t, state, env))}`;
}

/**
 * A nav button's content: its label and count.
 * @param {string} label
 * @param {number} count
 */
export const countLabel = (label, count) => html`${label} <span class="count">${count}</span>`;

/**
 * The profile badge's text: the browser (core/urls.js browserName, as identify names it to the host, capitalized) and
 * this profile's id.
 * @param {string} ua the user agent
 * @param {string | null} profileId
 */
export function profileBadge(ua, profileId) {
  const browser = browserName(ua);
  return `${browser.charAt(0).toUpperCase()}${browser.slice(1)} · ${profileId || 'unknown'}`;
}

/**
 * An allowlist row's remove button.
 * @param {string} d
 */
const removeButton = d => html`<button class="btn-close-tab" data-domain="${d}" title="Remove">&times;</button>`;

/**
 * One allowlist row: the domain and its remove button.
 * @param {string} d
 */
const allowRow = d => {
  const title = html`<div class="info"><div class="title">${d}</div></div>`;
  return html`<div class="tab-item">${title}${removeButton(d)}</div>`;
};

/**
 * The script allowlist's rows, each with its remove button, or why scripts can't run anywhere.
 * @param {string[]} list
 */
export function allowlistRows(list) {
  if (!list.length) return listMessage('No domains allowed — scripts are blocked everywhere');
  return html`${list.map(allowRow)}`;
}
