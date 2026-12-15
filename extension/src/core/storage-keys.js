// @ts-check
// The chrome.storage keys both the worker and the popup use, named once: the worker owns them (features/profile.js,
// features/tracking/, services/evaluate.js) and the popup reads them (and writes the allowlist, PU4), so a renamed key
// can't leave one side on the old name. Pure.
export const STORAGE_KEYS = Object.freeze({
  profileId: 'profileId',
  profileName: 'profileName',
  tabTracking: 'tabTracking',
  decisionLog: 'decisionLog',
  scriptAllowlist: 'scriptAllowlist',
});
