import { BUSINESS_ZONE, businessToday, InstantLike } from './date.util';

/**
 * logistics-dispatch's own date rules, built on the date module (date.util.ts, the same file in every service: choice-doc
 * plans/DATES-AND-TIME.md section 12). Each works in the business zone, never the machine's.
 */

/** The calendar year of today's business date, as trip numbers write it: "2026" (TRIP-2026-0012). */
export function calendarYear(now: InstantLike = new Date()): string {
  return businessToday(BUSINESS_ZONE, now).slice(0, 4);
}
