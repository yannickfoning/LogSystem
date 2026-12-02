/**
 * Timezone-aware timestamp parsing for log imports.
 *
 * Naive timestamps (no 'Z' or ±hh:mm offset) must be interpreted in
 * LOG_TIMEZONE — NOT in the server's local timezone. On Render (UTC)
 * a naive "2026-05-18 00:02:56" was stored as 00:02:56 UTC even when
 * the source system writes in Africa/Douala (UTC+1) → +1h error.
 *
 * LOG_TIMEZONE defaults to 'UTC' (previous behavior, no regression).
 */

const LOG_TIMEZONE = (() => {
  const tz = process.env.LOG_TIMEZONE || 'UTC';
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: tz });
    return tz;
  } catch {
    return 'UTC';
  }
})();

const dtfCache = new Map();
function getDtf(timeZone) {
  if (!dtfCache.has(timeZone)) {
    dtfCache.set(timeZone, new Intl.DateTimeFormat('en-US', {
      timeZone,
      hourCycle: 'h23',
      year: 'numeric', month: '2-digit', day: '2-digit',
      hour: '2-digit', minute: '2-digit', second: '2-digit',
    }));
  }
  return dtfCache.get(timeZone);
}

// Offset (ms) of `timeZone` at instant `utcMs`: wall-clock-in-tz minus utc.
function tzOffsetMs(utcMs, timeZone) {
  const parts = {};
  for (const { type, value } of getDtf(timeZone).formatToParts(new Date(utcMs))) {
    parts[type] = value;
  }
  const wallAsUtc = Date.UTC(
    Number(parts.year), Number(parts.month) - 1, Number(parts.day),
    Number(parts.hour) % 24, Number(parts.minute), Number(parts.second)
  );
  return wallAsUtc - utcMs;
}

// Convert naive wall-clock components in `timeZone` to a UTC instant (ms).
function zonedWallToUtcMs(wall, timeZone) {
  let utc = Date.UTC(wall.y, wall.mo - 1, wall.d, wall.h, wall.mi, wall.s, wall.ms || 0);
  for (let i = 0; i < 3; i++) {
    utc = Date.UTC(wall.y, wall.mo - 1, wall.d, wall.h, wall.mi, wall.s, wall.ms || 0)
      - tzOffsetMs(utc, timeZone);
  }
  return utc;
}

/**
 * True when the timestamp string carries its own zone info
 * (unix epoch digits, trailing 'Z', or ±hh:mm / ±hhmm offset).
 * Everything else is "naive" and must be read in LOG_TIMEZONE.
 */
export function hasExplicitTimezone(str) {
  const s = String(str).trim();
  if (/^\d{10}(?:\.\d+)?$/.test(s) || /^\d{13}(?:\.\d+)?$/.test(s)) return true;
  return /(?:[zZ]|[+-]\d{2}:?\d{2})\s*$/.test(s);
}

/**
 * Convert a Date that was parsed in the SERVER's local timezone
 * (i.e. its local components equal the naive wall time) into the
 * correct UTC instant, interpreting the wall time in LOG_TIMEZONE.
 * Returns MySQL DATETIME format 'YYYY-MM-DD HH:mm:ss'.
 */
export function naiveDateToMysqlUtc(date) {
  const wall = {
    y: date.getFullYear(), mo: date.getMonth() + 1, d: date.getDate(),
    h: date.getHours(), mi: date.getMinutes(), s: date.getSeconds(),
    ms: date.getMilliseconds(),
  };
  return new Date(zonedWallToUtcMs(wall, LOG_TIMEZONE))
    .toISOString().slice(0, 19).replace('T', ' ');
}

/**
 * Normalize any parsed timestamp to MySQL DATETIME, honoring LOG_TIMEZONE
 * for naive inputs. `rawStr` is the original timestamp string (used only
 * to detect explicit zone info); `date` is the Date produced by the caller.
 */
export function toMysqlUtc(date, rawStr) {
  if (!date || Number.isNaN(date.getTime())) return null;
  if (rawStr != null && !hasExplicitTimezone(rawStr)) {
    return naiveDateToMysqlUtc(date);
  }
  return date.toISOString().slice(0, 19).replace('T', ' ');
}

export { LOG_TIMEZONE };
