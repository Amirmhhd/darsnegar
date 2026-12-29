// Session-clock formatting. Pure logic.

/** Negative and non-finite (NaN/Infinity) clamp to 0. */
function clampMs(ms) {
  return Number.isFinite(ms) ? Math.max(0, ms) : 0;
}

/** ms -> "MM:SS" (or "H:MM:SS" past an hour). */
export function fmtClock(ms) {
  const totalSec = Math.floor(clampMs(ms) / 1000);
  const s = totalSec % 60;
  const m = Math.floor(totalSec / 60) % 60;
  const h = Math.floor(totalSec / 3600);
  const mm = h > 0 ? String(m).padStart(2, '0') : String(m);
  const ss = String(s).padStart(2, '0');
  return h > 0 ? `${h}:${mm}:${ss}` : `${mm}:${ss}`;
}

/**
 * ms -> "MM:SS" (two-digit minutes) under one hour, "H:MM:SS" at/after
 * one hour — never "75:20". Used for transcript timestamps everywhere.
 */
export function fmtTimestamp(ms) {
  const totalSec = Math.floor(clampMs(ms) / 1000);
  const s = totalSec % 60;
  const m = Math.floor(totalSec / 60) % 60;
  const h = Math.floor(totalSec / 3600);
  const mm = String(m).padStart(2, '0');
  const ss = String(s).padStart(2, '0');
  return h > 0 ? `${h}:${mm}:${ss}` : `${mm}:${ss}`;
}
