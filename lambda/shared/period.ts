/**
 * Period helpers for token-budget accounting.
 *
 * Budgets are bucketed by Japan Standard Time (JST, UTC+9) rather than UTC so
 * that the daily and weekly counters reset on boundaries that line up with the
 * Japanese working calendar:
 *   - the daily bucket rolls over at JST 00:00 (UTC 15:00 the previous day);
 *   - the weekly bucket rolls over at JST 00:00 on Monday.
 *
 * JST has no daylight saving time, so a fixed +9h offset is exact year-round.
 */

const JST_OFFSET_MS = 9 * 60 * 60 * 1000;

/** Returns a Date whose UTC fields read as the JST wall-clock for `now`. */
function jstClock(now: number): Date {
  return new Date(now + JST_OFFSET_MS);
}

/** Current calendar date in JST as `YYYY-MM-DD`. */
export function jstDateString(now: number = Date.now()): string {
  return jstClock(now).toISOString().slice(0, 10);
}

/**
 * Monday (start) of the current JST week as `YYYY-MM-DD`.
 * The week runs Monday 00:00 JST through the following Sunday 23:59:59 JST.
 */
export function jstWeekStartString(now: number = Date.now()): string {
  const clock = jstClock(now);
  const dayOfWeek = clock.getUTCDay(); // 0=Sun .. 6=Sat, read in JST wall-clock
  const daysSinceMonday = (dayOfWeek + 6) % 7; // Mon=0 .. Sun=6
  clock.setUTCDate(clock.getUTCDate() - daysSinceMonday);
  return clock.toISOString().slice(0, 10);
}

/** Formats a JST date string (`YYYY-MM-DD`) as a JST midnight ISO-8601 instant. */
function jstMidnightIso(dateString: string): string {
  return `${dateString}T00:00:00+09:00`;
}

/**
 * The next daily reset: tomorrow's JST 00:00, as an ISO-8601 string with the
 * +09:00 offset. This is when the daily cost bucket rolls over to zero.
 */
export function jstNextDailyResetIso(now: number = Date.now()): string {
  const clock = jstClock(now);
  clock.setUTCDate(clock.getUTCDate() + 1);
  return jstMidnightIso(clock.toISOString().slice(0, 10));
}

/**
 * The next weekly reset: next Monday's JST 00:00, as an ISO-8601 string with the
 * +09:00 offset. This is when the weekly cost bucket rolls over to zero.
 */
export function jstNextWeeklyResetIso(now: number = Date.now()): string {
  const clock = jstClock(now);
  const dayOfWeek = clock.getUTCDay();
  const daysSinceMonday = (dayOfWeek + 6) % 7;
  clock.setUTCDate(clock.getUTCDate() - daysSinceMonday + 7);
  return jstMidnightIso(clock.toISOString().slice(0, 10));
}
