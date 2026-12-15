// @ts-check
// The one clamp for caller numbers, and the units and number rules several modules (and the popup) share, each
// written once. Pure.

// Bytes in a mebibyte (sizes in messages: "64 MB")
export const MIB = 1024 * 1024;
// Milliseconds in a minute and an hour (ages, idle times, the stale hours)
export const MS_PER_MINUTE = 60_000;
export const MS_PER_HOUR = 3_600_000;
// Results round to tenths (MB, minutes): Math.round(x * TENTHS) / TENTHS
export const TENTHS = 10;
// An HTTP answer with this status or above is an error
export const HTTP_ERROR = 400;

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
