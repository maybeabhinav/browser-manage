// @ts-check
// Who this extension is, for the native host's registry: the browser, this profile's id and the name the user gave it
// in the popup (setProfileName, popup-only: naming the profile is the user's call, never an agent's).
import { RULES } from '../gen/contract.js';
import { STORAGE_KEYS } from '../core/storage-keys.js';
import { keys } from '../platform/store.js';
import { postRename } from '../platform/native.js';

// User-agent tokens that name a browser other than Chrome (PF1); anything else is chrome
const BROWSER_TOKENS = Object.freeze([['Edg/', 'edge']]);
const DEFAULT_BROWSER = 'chrome';
// chrome.runtime.id is the same in every profile for an unpacked extension: a profile gets an id of its own, this long
const PROFILE_ID_CHARS = 8;
const DROP = new RegExp(RULES.profileName.drop, 'g');

const identity = keys([STORAGE_KEYS.profileId, STORAGE_KEYS.profileName]);

/**
 * The browser's name from a user-agent string (PF1).
 * @param {string} ua
 */
export const browserName = ua => BROWSER_TOKENS.find(([token]) => ua.includes(token))?.[1] ?? DEFAULT_BROWSER;

/**
 * What identify tells the host: { browser, profile (this profile's id, made on first use), name (the popup's, or
 * null) }. MCP callers pass either as --profile.
 * @returns {Promise<{ browser: string, profile: string, name: string | null }>}
 */
export async function identify() {
  const browser = browserName(globalThis.navigator?.userAgent ?? '');
  /** @type {{ profileId?: string, profileName?: string | null }} */
  const stored = await identity.get();
  let profileId = stored.profileId;
  if (!profileId) {
    profileId = crypto.randomUUID().slice(0, PROFILE_ID_CHARS);
    await identity.set({ profileId });
  }
  return { browser, profile: profileId, name: stored.profileName || null };
}

/**
 * A name as the popup stores it: trimmed, lower-cased, rules.profileName's characters dropped, cut; null when empty.
 * @param {unknown} name
 */
export const profileName = name => String(name || '').trim().toLowerCase().replace(DROP, '')
  .slice(0, RULES.profileName.maxLength) || null;

/**
 * setProfileName (popup): name this profile; the host puts the name in the registry so --profile=<name> finds it.
 * @param {import('../gen/contract.js').SetProfileNamePayload} p
 */
export async function setProfileName(p) {
  const name = profileName(p.name);
  await identity.set({ profileName: name });
  postRename(name);
  return { ok: true, name };
}
