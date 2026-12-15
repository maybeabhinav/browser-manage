// @ts-check
// The one clamp for caller numbers, and the one MIB. Pure.

// Bytes in a mebibyte (sizes in messages: "64 MB")
export const MIB = 1024 * 1024;

/**
 * A caller's number clamped into min..max; dflt when it's missing or not a finite number (NaN, Infinity, a string).
 * @param {unknown} v
 * @param {number} min
 * @param {number} max
 * @param {number} dflt
 */
export function clampNumber(v, min, max, dflt) {
  const n = typeof v === 'number' ? v : NaN;
  return Number.isFinite(n) ? Math.min(Math.max(n, min), max) : dflt;
}

/**
 * The same with a contract limit's range and default (LIMITS.X: { value, min, max }).
 * @param {unknown} v
 * @param {{ value: number, min?: number, max?: number }} limit
 */
export const clampTo = (v, limit) =>
  clampNumber(v, limit.min ?? -Infinity, limit.max ?? Infinity, limit.value);
