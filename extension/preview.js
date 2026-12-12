// Popup (preview.html): loads tabs + derived views from the worker's ACTIONS registry (src/main.js) and storage.
// A module: the hog list, new-tab URLs, duplicate rule and classifier maths come from src/shared.js (the worker uses its
// hog list and feature maths too).
// Import only side-effect-free modules here (shared.js): cdp.js, tracking.js, visible.js etc. register browser listeners at import
import {
  hogReason, NEW_TAB_URLS, duplicateKey, tabFeatures, centroid, distance, SCRIPT_ALLOWLIST_DEFAULT, COLD_START_DECISIONS, DISPOSE_THRESHOLD,
  MIN_PER_OUTCOME,
} from './src/shared.js';
// The pure helpers marked `export` are exported only for popup.test.mjs; the page itself never imports them

let allTabs = [];
let memoryData = null;
let staleData = [];
let disposableData = [];
let tabTrackingData = {};
let currentView = 'all';
let toastTimer = null;

const STALE_THRESHOLD_HOURS = 2;

const $ = id => document.getElementById(id);

// One request to the worker; resolves with its reply ({ error } when the handler failed)
function send(action, payload = {}) {
  return chrome.runtime.sendMessage({ action, ...payload });
}

// A reply that should be a list: anything else shows as empty
const asList = r => (Array.isArray(r) ? r : []);

// The open tabs from the worker. A failed listing throws, so the popup shows the error instead of an empty list
async function fetchTabs() {
  const r = await send('getTabs');
  if (r?.error) throw new Error(r.error);
  return asList(r);
}

// A favicon the popup may show: the browser's own cached icon for the tab's page, through the favicon permission's
// _favicon URL, so opening the popup requests nothing from any site (a tab's favIconUrl would be fetched from the site,
// with its cookies) or favicon service; none for anything but http(s) pages (browser pages)
function faviconOf(t) {
  const url = t.url ?? allTabs.find(a => a.id === t.id)?.url;
  return /^https?:/.test(url || '') ? chrome.runtime.getURL(`/_favicon/?pageUrl=${encodeURIComponent(url)}&size=16`) : null;
}

// A user action that can fail (the worker gone, a tab closed meanwhile, a refused storage write): the failure shows
// as a toast instead of an unhandled rejection nobody sees
const guard = fn => (...args) => Promise.resolve().then(() => fn(...args)).catch(e => showToast('Error: ' + (e?.message || e)));

// --- Data loading ---

async function init() {
  try {
    // Set profile badge (first: it still shows when the tab listing fails)
    const data = await chrome.storage.local.get(['profileId', 'profileName']);
    const browser = navigator.userAgent.includes('Edg/') ? 'Edge' : 'Chrome';
    $('profile-badge').textContent = `${browser} · ${data.profileId || 'unknown'}`;
    $('profile-name').value = data.profileName || '';

    allTabs = await fetchTabs();

    renderStats();
    renderStatsLoading();
    renderTabs();
    updateTabCounts();

    // Tracking-derived views (stale, disposable) in the background; memory is measured only on demand
    loadExtendedData();
  } catch (e) {
    renderListMessage(`Error: ${e.message}`);
  }
}

// Re-fetch tabs and everything derived from them (Refresh)
async function reloadTabs() {
  allTabs = await fetchTabs();
  memoryData = null; // stale after a refetch; measured again only on demand
  renderStats();
  renderStatsLoading();
  renderTabs();
  await loadExtendedData();
  if (currentView === 'hogs') await loadMemory();
}

// Stale and disposable views, read straight from the tracking data and decision log in storage
async function loadExtendedData() {
  try {
    const store = await chrome.storage.local.get(['tabTracking', 'decisionLog']);
    tabTrackingData = store.tabTracking || {};
    const decisionLog = store.decisionLog || [];
    staleData = findStale(allTabs, tabTrackingData);

    // Compute dispose predictions per tab
    disposableData = computeDisposable(allTabs, tabTrackingData, decisionLog);

    // Update learned stat
    $('stat-decisions').textContent = decisionLog.length;

    updateTabCounts();
    // Re-render the current view, "all" included: its temperature, idle and dispose badges come from this data
    renderTabs();

    // Update stale stat
    renderStaleStat();

  } catch (e) {
    // The stale and disposable views stay empty: say why
    console.warn('Extended data load error:', e);
    showToast('Error loading tracking data: ' + (e?.message || e));
  }
}

// Memory is measured only on demand (Hogs view, Memory card): it attaches the debugger to every tab, which
// flashes the "debugging" infobar, so opening the popup shouldn't trigger it
async function loadMemory() {
  $('stat-memory').textContent = '...';
  memoryData = await send('getTabsWithMemory');
  // No debugger, or the scan failed: say why (an unsupported reply still lists the tabs, hogs by URL)
  if (memoryData?.error) showToast('Error: ' + memoryData.error);
  const gb = memoryData?.total_memory_gb;
  const memCard = $('stat-memory').closest('.stat-card');
  $('stat-memory').textContent = gb != null ? gb + 'G' : '-';
  memCard.classList.toggle('warn', gb > 2);
  memCard.classList.toggle('danger', gb > 4);
  updateTabCounts();
  if (currentView === 'hogs') renderTabs();
}

// Tabs idle longer than STALE_THRESHOLD_HOURS, with their idle minutes
export function findStale(tabs, tracking) {
  const now = Date.now();
  const threshold = STALE_THRESHOLD_HOURS * 3600000;
  return tabs
    .filter(t => tracking[t.id] && (now - tracking[t.id].lastVisitedAt) > threshold)
    .map(t => ({ ...t, idle_mins: Math.round((now - tracking[t.id].lastVisitedAt) / 60000) }));
}

// Nearest centroid over the decision log: closer to past 'closed' than 'kept' tabs = disposable (> DISPOSE_THRESHOLD),
// from COLD_START_DECISIONS decisions on, with MIN_PER_OUTCOME of each outcome: the server's predictions (analysis.py)
// use the same rule
export function computeDisposable(tabs, tracking, log) {
  const closed = log.filter(d => d.outcome === 'closed');
  const kept = log.filter(d => d.outcome === 'kept');
  if (closed.length + kept.length < COLD_START_DECISIONS || Math.min(closed.length, kept.length) < MIN_PER_OUTCOME) return [];

  // Compute centroids for numeric features
  const closedC = centroid(closed);
  const keptC = centroid(kept);
  const now = Date.now();
  const results = [];

  for (const t of tabs) {
    const tr = tracking[t.id];
    if (!tr) continue;
    const features = tabFeatures(tr, tracking, now);
    const dClose = distance(features, closedC);
    const dKept = distance(features, keptC);
    const prob = (dClose + dKept) > 0 ? dKept / (dClose + dKept) : 0.5;
    results.push({ ...t, dispose_probability: prob, domain: tr.domain || '' });
  }
  return results.filter(t => t.dispose_probability > DISPOSE_THRESHOLD).sort((a, b) => b.dispose_probability - a.dispose_probability);
}

// New tab pages, plus every tab of a URL after its first
export function findDuplicates(tabs) {
  const sameKey = new Map();
  for (const tab of tabs) {
    const key = duplicateKey(tab.url);
    if (!sameKey.has(key)) sameKey.set(key, []);
    sameKey.get(key).push(tab);
  }
  const toClose = [];
  for (const same of sameKey.values()) {
    if (NEW_TAB_URLS.some(nt => same[0].url.startsWith(nt))) toClose.push(...same.map(t => t.id));
    else if (same.length > 1) toClose.push(...same.slice(1).map(t => t.id));
  }
  return toClose;
}

// Forget tabs closed from here in every view, so they don't linger until the next refresh
function dropTabs(ids) {
  const keep = t => !ids.includes(t.id);
  allTabs = allTabs.filter(keep);
  staleData = staleData.filter(keep);
  disposableData = disposableData.filter(keep);
  if (memoryData?.tabs) memoryData.tabs = memoryData.tabs.filter(keep);
}

// --- Rendering ---

function renderStats() {
  $('stat-total').textContent = allTabs.length;
  // Count unique groups
  const groups = new Set(allTabs.filter(t => t.groupId && t.groupId !== -1).map(t => t.groupId));
  $('stat-groups').textContent = groups.size;
}

function renderStaleStat() {
  $('stat-stale').textContent = staleData.length;
  $('stat-stale').closest('.stat-card').classList.toggle('warn', staleData.length > 3);
}

// Memory (until measured on demand) and stale (until loadExtendedData fills it in) placeholders
function renderStatsLoading() {
  $('stat-memory').textContent = '-';
  $('stat-stale').textContent = '-';
}

// Memory hogs as measured, or before memory is measured the URL-pattern guess
function hogTabs() {
  if (memoryData?.tabs) return memoryData.tabs.filter(t => t.hog);
  return allTabs.filter(t => hogReason(t.url));
}

function updateTabCounts() {
  const counts = { all: allTabs.length, hogs: hogTabs().length, stale: staleData.length, disposable: disposableData.length };
  document.querySelectorAll('.tab-btn').forEach(btn => {
    const count = counts[btn.dataset.view] || 0;
    const countEl = btn.querySelector('.count');
    if (countEl) countEl.textContent = count;
    else btn.innerHTML = `${btn.textContent.trim()} <span class="count">${count}</span>`;
  });
}

// Stats, nav counts and the list, from what's already loaded
function rerender() {
  renderStats();
  renderStaleStat();
  updateTabCounts();
  renderTabs();
}

function tabsForView(view) {
  switch (view) {
    case 'hogs': return hogTabs();
    case 'stale': return staleData;
    case 'disposable': return disposableData;
    default: return allTabs;
  }
}

function renderTabs() {
  const tabs = tabsForView(currentView);
  if (tabs.length === 0) {
    renderListMessage(currentView === 'all' ? 'No tabs found' : `No ${currentView} tabs found`);
    return;
  }
  $('tab-list').innerHTML = tabs.map(tabItemHtml).join('');
}

function renderListMessage(text) {
  $('tab-list').innerHTML = `<div class="empty">${escapeHtml(text)}</div>`;
}

// Every untrusted string (title, URL/domain, group name) goes through escapeHtml, attributes included
function tabItemHtml(t) {
  const disposable = disposableData.find(d => d.id === t.id);
  const domain = getDomain(t.url);
  const favicon = faviconOf(t);
  const title = t.title || 'Untitled';

  return `
      <div class="tab-item" data-tab-id="${t.id}">
        ${favicon ? `<img class="favicon" src="${escapeHtml(favicon)}">` : '<span class="favicon"></span>'}
        <div class="info">
          <div class="title">${escapeHtml(title)}</div>
          <div class="url">${escapeHtml(domain)}</div>
        </div>
        <div class="meta">
          ${tabBadges(t, disposable).join('')}
          <button class="btn-close-tab" data-tab-id="${t.id}" title="Close tab">&times;</button>
        </div>
      </div>
    `;
}

function tabBadges(t, disposable) {
  const badges = [];
  // Temperature badge from tracking data
  const tr = tabTrackingData[t.id];
  if (tr && tr.lastVisitedAt) {
    const temp = temperature((Date.now() - tr.lastVisitedAt) / 60000);
    badges.push(`<span class="badge badge-${temp}">${temp}</span>`);
  }
  // Dispose probability badge
  if (disposable) {
    const pct = Math.round(disposable.dispose_probability * 100);
    const cls = pct > 80 ? 'badge-dispose' : pct > 60 ? 'badge-maybe' : 'badge-safe';
    badges.push(`<span class="badge ${cls}">${pct}%</span>`);
  }
  // Memory badge from memoryData
  const memTab = memoryData?.tabs?.find(m => m.id === t.id);
  if (memTab && memTab.memory_mb > 0) {
    const cls = memTab.hog ? 'badge-hog' : 'badge-memory';
    badges.push(`<span class="badge ${cls}">${memTab.memory_mb}MB</span>`);
  }
  const stale = staleData.find(s => s.id === t.id);
  if (stale) {
    const mins = stale.idle_mins;
    badges.push(`<span class="badge badge-stale">${mins >= 60 ? Math.round(mins/60) + 'h' : mins + 'm'} idle</span>`);
  }
  if (t.groupInfo) {
    badges.push(`<span class="badge badge-group">${escapeHtml(t.groupInfo.title || t.groupInfo.color)}</span>`);
  }
  return badges;
}

// Idle minutes -> hot (up to 2h), warm (up to 1 day), cold (up to 7 days), frozen
export function temperature(idleMins) {
  if (idleMins > 10080) return 'frozen';
  if (idleMins > 1440) return 'cold';
  if (idleMins > 120) return 'warm';
  return 'hot';
}

// --- Tab row actions ---

// Close tab buttons. Through the worker, like Close Duplicates: retried while the user drags a tab, and logged as
// the extension's close
async function closeTab(tabId) {
  const r = await send('closeTabs', { tabIds: [tabId] });
  if (r?.error) { showToast('Error: ' + r.error); return; }
  dropTabs([tabId]);
  rerender();
  showToast('Tab closed');
}

// Click to activate tab
async function activateTab(tabId) {
  await chrome.tabs.update(tabId, { active: true });
  const tab = allTabs.find(t => t.id === tabId);
  if (tab) await chrome.windows.update(tab.windowId, { focused: true });
}

// --- Event wiring ---

// Rows are re-rendered often, so their clicks are handled once here
$('tab-list').addEventListener('click', (e) => {
  const btn = e.target.closest('button[data-tab-id]');
  if (btn) {
    const tabId = parseInt(btn.dataset.tabId);
    if (btn.classList.contains('btn-close-tab')) guard(closeTab)(tabId);
    return;
  }
  const item = e.target.closest('.tab-item');
  if (item) guard(activateTab)(parseInt(item.dataset.tabId));
});

// Hide favicons that fail to load. The MV3 popup CSP blocks inline onerror; error doesn't bubble, so capture
$('tab-list').addEventListener('error', (e) => {
  if (e.target.classList?.contains('favicon')) e.target.style.display = 'none';
}, true);

// Tab navigation
$('tabs-nav').addEventListener('click', (e) => {
  const btn = e.target.closest('.tab-btn');
  if (!btn) return;
  document.querySelectorAll('.tab-btn').forEach(b => b.classList.remove('active'));
  btn.classList.add('active');
  currentView = btn.dataset.view;
  renderTabs();
  if (currentView === 'hogs') guard(loadMemory)();
});

$('stat-memory').closest('.stat-card').addEventListener('click', guard(loadMemory));

// Disable an action button with a busy label while fn runs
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

// Profile name: Enter saves it (agents can then pass --profile=<name>)
$('profile-name').addEventListener('keydown', guard(async (e) => {
  if (e.key !== 'Enter') return;
  const r = await send('setProfileName', { name: $('profile-name').value });
  if (r?.error) { showToast('Error: ' + r.error); return; }
  $('profile-name').value = r?.name || '';
  showToast(r?.name ? `Profile named "${r.name}"` : 'Profile name cleared');
}));

// Close duplicates
$('btn-dupes').addEventListener('click', guard(() => withBusy($('btn-dupes'), 'Finding...', async () => {
  const toClose = findDuplicates(allTabs);
  if (toClose.length === 0) {
    showToast('No duplicates found');
    return;
  }
  // Through the worker: retried while the user drags a tab, and logged as the extension's close, not a manual one
  const r = await send('closeTabs', { tabIds: toClose });
  if (r?.error) { showToast('Error: ' + r.error); return; }
  dropTabs(toClose);
  rerender();
  showToast(`Closed ${toClose.length} duplicate tabs`);
})));

// Refresh
$('btn-refresh').addEventListener('click', guard(async () => {
  $('tab-list').innerHTML = '<div class="loading"><div class="spinner"></div>Refreshing...</div>';
  try {
    await reloadTabs();
  } catch (e) {
    renderListMessage(`Error: ${e.message}`);
    throw e;
  }
  showToast('Refreshed');
}));

// --- Script allowlist: the only place it can be edited (deliberately not exposed over MCP) ---
const DOMAIN_RE = /^(\*|([a-z0-9-]+\.)+[a-z]{2,}|localhost|\d{1,3}(\.\d{1,3}){3})$/;

// Unset means the default (allowed everywhere), the one the worker uses too
async function getScriptAllowlist() {
  const { scriptAllowlist = SCRIPT_ALLOWLIST_DEFAULT } = await chrome.storage.local.get('scriptAllowlist');
  return scriptAllowlist;
}

async function renderScriptAllowlist() {
  const scriptAllowlist = await getScriptAllowlist();
  $('script-allow-count').textContent = scriptAllowlist.length;
  const el = $('script-allow-list');
  el.innerHTML = scriptAllowlist.map(d =>
    `<div class="tab-item"><div class="info"><div class="title">${escapeHtml(d)}</div></div>`
    + `<button class="btn-close-tab" data-domain="${escapeHtml(d)}" title="Remove">&times;</button></div>`
  ).join('') || '<div class="empty">No domains allowed — scripts are blocked everywhere</div>';
}

// Remove buttons: one delegated handler, like the tab list (the list is re-rendered on every change)
$('script-allow-list').addEventListener('click', guard(async (e) => {
  const btn = e.target.closest('[data-domain]');
  if (!btn) return;
  const cur = await getScriptAllowlist();
  await chrome.storage.local.set({ scriptAllowlist: cur.filter(x => x !== btn.dataset.domain) });
  await renderScriptAllowlist();
}));

$('script-allow-add').addEventListener('click', guard(async () => {
  const input = $('script-allow-input');
  const domain = input.value.trim().toLowerCase().replace(/^https?:\/\//, '').split(/[/:]/)[0].replace(/^www\./, '');
  if (!DOMAIN_RE.test(domain)) { showToast('Enter a domain like example.com, or * for all sites'); return; }
  const scriptAllowlist = await getScriptAllowlist();
  await chrome.storage.local.set({ scriptAllowlist: [...new Set([...scriptAllowlist, domain])] });
  input.value = '';
  await renderScriptAllowlist();
  showToast(`Scripts allowed on ${domain}`);
}));
guard(renderScriptAllowlist)();

// --- Helpers ---

function showToast(msg) {
  const toast = $('toast');
  toast.textContent = msg;
  toast.classList.add('show');
  // Restart the timer so an older toast's timeout doesn't hide this one early
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => toast.classList.remove('show'), 2000);
}

export function escapeHtml(str) {
  if (!str) return '';
  return str.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

export function getDomain(url) {
  try { return new URL(url).hostname; } catch { return url || ''; }
}

init();
