// @ts-check
// The popup (popup.html): wires its elements to api.js (the browser), state.js (one state object and what it derives)
// and views.js (the renderers). Tabs come from the worker, the stale and disposable views from the tracking data in
// storage, and memory only on demand: measuring attaches the debugger to every tab, which flashes the "debugging"
// infobar, so opening the popup shouldn't trigger it.
/* global document, navigator, setTimeout, clearTimeout, console */
import * as api from './api.js';
import { allowlistDomain, createState, dropTabs, findDuplicates, groupCount } from './state.js';
import { setTracking, viewCounts } from './state.js';
import { allowlistRows, countLabel, listMessage, loadingMessage, tabList } from './views.js';

const TOAST_MS = 2000;
// Memory card colours: amber over this many GB in all, red over the second
const MEMORY_WARN_GB = 2;
const MEMORY_DANGER_GB = 4;
// The stale card turns amber over this many stale tabs
const STALE_WARN = 3;

const state = createState();
let toastTimer = 0;

/**
 * The element with this id.
 * @param {string} id
 * @returns {any}
 */
const $ = id => document.getElementById(id);

/**
 * A failure's text for the user: its message, else the thrown value itself.
 * @param {unknown} e
 */
const errorText = e => String(/** @type {any} */ (e)?.message || e);

/** @returns {import('./views.js').Env} */
const env = () => ({ now: Date.now(), faviconBase: api.faviconBase() });

/** @param {string} msg */
function showToast(msg) {
  const toast = $('toast');
  toast.textContent = msg;
  toast.classList.add('show');
  // Restart the timer so an older toast's timeout doesn't hide this one early
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => toast.classList.remove('show'), TOAST_MS);
}

/**
 * A user action that can fail (the worker gone, a tab closed meanwhile, a refused storage write): the failure shows as
 * a toast instead of an unhandled rejection nobody sees.
 * @template {unknown[]} A
 * @param {(...args: A) => unknown} fn
 * @returns {(...args: A) => Promise<void>}
 */
const guard = fn => (...args) => Promise.resolve().then(() => fn(...args))
  .then(() => {}, e => showToast('Error: ' + errorText(e)));

/**
 * Disable an action button with a busy label while fn runs.
 * @param {any} btn
 * @param {string} busyLabel
 * @param {() => Promise<void>} fn
 */
async function withBusy(btn, busyLabel, fn) {
  const label = btn.textContent;
  btn.disabled = true;
  btn.textContent = busyLabel;
  try {
    await fn();
  } finally {
    btn.textContent = label;
    btn.disabled = false;
  }
}

// --- Rendering ---

/** @param {string} text */
const renderListMessage = text => { $('tab-list').innerHTML = String(listMessage(text)); };

function renderStats() {
  $('stat-total').textContent = state.tabs.length;
  $('stat-groups').textContent = groupCount(state.tabs);
}

function renderStaleStat() {
  $('stat-stale').textContent = state.stale.length;
  $('stat-stale').closest('.stat-card').classList.toggle('warn', state.stale.length > STALE_WARN);
}

// Memory (until measured on demand) and stale (until the tracking data is in) placeholders
function renderStatsLoading() {
  $('stat-memory').textContent = '-';
  $('stat-stale').textContent = '-';
}

function renderCounts() {
  const counts = /** @type {Record<string, number>} */ (viewCounts(state));
  document.querySelectorAll('.tab-btn').forEach(/** @param {any} btn */ btn => {
    const count = counts[btn.dataset.view] || 0;
    const countEl = btn.querySelector('.count');
    if (countEl) countEl.textContent = count;
    else btn.innerHTML = String(countLabel(btn.textContent.trim(), count));
  });
}

function renderTabs() {
  $('tab-list').innerHTML = String(tabList(state, env()));
}

// Stats, nav counts and the list, from what's already loaded
function rerender() {
  renderStats();
  renderStaleStat();
  renderCounts();
  renderTabs();
}

// --- Data loading ---

// The open tabs from the worker; a failed listing throws, so the popup shows the error instead of an empty list
async function loadTabs() {
  const tabs = await api.call('getTabs');
  state.tabs = Array.isArray(tabs) ? tabs : [];
}

// The stale and disposable views, from the tracking data and decision log in storage
async function loadTracking() {
  try {
    const { tracking, decisions } = await api.trackingData();
    setTracking(state, tracking, decisions, Date.now());
    $('stat-decisions').textContent = state.decisions;
    renderCounts();
    // Re-render the current view, "all" included: its temperature, idle and dispose badges come from this data
    renderTabs();
    renderStaleStat();
  } catch (e) {
    // The stale and disposable views stay empty: say why
    console.warn('Extended data load error:', e);
    showToast('Error loading tracking data: ' + errorText(e));
  }
}

// Memory, measured on demand (Hogs view, Memory card). No debugger, or the scan failed: its reply still lists the
// tabs (hogs by URL), and the toast says why
async function loadMemory() {
  $('stat-memory').textContent = '...';
  try {
    state.memory = await api.call('getTabsWithMemory');
  } catch (e) {
    if (!(e instanceof api.ReplyError)) throw e;
    state.memory = e.reply;
    showToast('Error: ' + e.message);
  }
  const gb = state.memory?.total_memory_gb;
  const card = $('stat-memory').closest('.stat-card');
  $('stat-memory').textContent = gb != null ? gb + 'G' : '-';
  card.classList.toggle('warn', Number(gb) > MEMORY_WARN_GB);
  card.classList.toggle('danger', Number(gb) > MEMORY_DANGER_GB);
  renderCounts();
  if (state.view === 'hogs') renderTabs();
}

async function init() {
  try {
    // The profile badge first: it still shows when the tab listing fails
    const { profileId, profileName } = await api.profileInfo();
    const browser = navigator.userAgent.includes('Edg/') ? 'Edge' : 'Chrome';
    $('profile-badge').textContent = `${browser} · ${profileId || 'unknown'}`;
    $('profile-name').value = profileName || '';
    await loadTabs();
    renderStats();
    renderStatsLoading();
    renderTabs();
    renderCounts();
    // The tracking views in the background; memory is measured only on demand
    loadTracking();
  } catch (e) {
    renderListMessage(`Error: ${errorText(e)}`);
  }
}

// Re-fetch tabs and everything derived from them (Refresh)
async function reloadTabs() {
  await loadTabs();
  state.memory = null; // stale after a refetch; measured again only on demand
  renderStats();
  renderStatsLoading();
  renderTabs();
  await loadTracking();
  if (state.view === 'hogs') await loadMemory();
}

// --- Tab actions ---

/**
 * Close tab buttons. Through the worker, like Close Duplicates: retried while the user drags a tab, and logged as the
 * extension's close.
 * @param {number} tabId
 */
async function closeTab(tabId) {
  await api.call('closeTabs', { tabIds: [tabId] });
  dropTabs(state, [tabId]);
  rerender();
  showToast('Tab closed');
}

/** @param {number} tabId */
async function activateTab(tabId) {
  await api.activateTab(tabId, state.tabs.find(t => t.id === tabId)?.windowId);
}

async function closeDuplicates() {
  const toClose = findDuplicates(state.tabs);
  if (toClose.length === 0) {
    showToast('No duplicates found');
    return;
  }
  // Through the worker: retried while the user drags a tab, and logged as the extension's close, not a manual one
  await api.call('closeTabs', { tabIds: toClose });
  dropTabs(state, toClose);
  rerender();
  showToast(`Closed ${toClose.length} duplicate tabs`);
}

async function refresh() {
  $('tab-list').innerHTML = String(loadingMessage('Refreshing...'));
  try {
    await reloadTabs();
  } catch (e) {
    renderListMessage(`Error: ${errorText(e)}`);
    throw e;
  }
  showToast('Refreshed');
}

// Profile name: Enter saves it (agents can then pass --profile=<name>)
/** @param {any} e */
async function saveProfileName(e) {
  if (e.key !== 'Enter') return;
  const r = await api.call('setProfileName', { name: $('profile-name').value });
  $('profile-name').value = r?.name || '';
  showToast(r?.name ? `Profile named "${r.name}"` : 'Profile name cleared');
}

// --- Script allowlist: the only place it can be edited (deliberately not exposed over MCP) ---

async function renderAllowlist() {
  const list = await api.allowlist();
  $('script-allow-count').textContent = list.length;
  $('script-allow-list').innerHTML = String(allowlistRows(list));
}

/** @param {any} e */
async function removeAllowed(e) {
  const btn = e.target.closest('[data-domain]');
  if (!btn) return;
  await api.updateAllowlist(list => list.filter(x => x !== btn.dataset.domain));
  await renderAllowlist();
}

async function addAllowed() {
  const input = $('script-allow-input');
  const domain = allowlistDomain(input.value);
  if (!domain) { showToast('Enter a domain like example.com, or * for all sites'); return; }
  await api.updateAllowlist(list => [...new Set([...list, domain])]);
  input.value = '';
  await renderAllowlist();
  showToast(`Scripts allowed on ${domain}`);
}

// --- Event wiring ---

// Rows are re-rendered often, so their clicks are handled once here
/** @param {any} e */
function onListClick(e) {
  const btn = e.target.closest('button[data-tab-id]');
  if (btn) {
    if (btn.classList.contains('btn-close-tab')) guard(closeTab)(parseInt(btn.dataset.tabId, 10));
    return;
  }
  const item = e.target.closest('.tab-item');
  if (item) guard(activateTab)(parseInt(item.dataset.tabId, 10));
}

/** @param {any} e */
function onNavClick(e) {
  const btn = e.target.closest('.tab-btn');
  if (!btn) return;
  document.querySelectorAll('.tab-btn').forEach(/** @param {any} b */ b => b.classList.remove('active'));
  btn.classList.add('active');
  state.view = btn.dataset.view;
  renderTabs();
  if (state.view === 'hogs') guard(loadMemory)();
}

function wire() {
  $('tab-list').addEventListener('click', onListClick);
  // Hide favicons that fail to load. The MV3 popup CSP blocks inline onerror; error doesn't bubble, so capture
  $('tab-list').addEventListener('error', /** @param {any} e */ e => {
    if (e.target.classList?.contains('favicon')) e.target.style.display = 'none';
  }, true);
  $('tabs-nav').addEventListener('click', onNavClick);
  $('stat-memory').closest('.stat-card').addEventListener('click', guard(loadMemory));
  $('profile-name').addEventListener('keydown', guard(saveProfileName));
  $('btn-dupes').addEventListener('click', guard(() => withBusy($('btn-dupes'), 'Finding...', closeDuplicates)));
  $('btn-refresh').addEventListener('click', guard(refresh));
  $('script-allow-list').addEventListener('click', guard(removeAllowed));
  $('script-allow-add').addEventListener('click', guard(addAllowed));
}

wire();
guard(renderAllowlist)();
init();
