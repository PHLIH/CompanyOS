/**
 * Time labels of a conversation (Buzz spec §2.4, §2.5, §11.1). Every function
 * takes `now` so a test pins the clock; nothing here reads `Date.now()`.
 */

const DAY_MS = 86_400_000;

function startOfDay(date: Date): number {
  return new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime();
}

/** Whole local calendar days from `date` to `now` (0 today, 1 yesterday). */
export function calendarDaysAgo(date: Date, now: Date): number {
  return Math.round((startOfDay(now) - startOfDay(date)) / DAY_MS);
}

/** Both dates fall on the same local calendar day. */
export function sameDay(a: Date, b: Date): boolean {
  return startOfDay(a) === startOfDay(b);
}

/** "2:34 PM": the byline time. The day divider already names the day. */
export function clockTime(date: Date, locale: string): string {
  return new Intl.DateTimeFormat(locale, { hour: 'numeric', minute: '2-digit' }).format(date);
}

/** "2:34": a continuation row's gutter time, without the day period. */
export function gutterTime(date: Date, locale: string): string {
  const parts = new Intl.DateTimeFormat(locale, { hour: 'numeric', minute: '2-digit' }).formatToParts(date);
  return parts
    .filter((part) => part.type !== 'dayPeriod')
    .map((part) => part.value)
    .join('')
    .trim();
}

/** "Friday, October 2, 2026 at 3:05:09 PM": the hint on every time. */
export function fullTimestamp(date: Date, locale: string): string {
  return new Intl.DateTimeFormat(locale, { dateStyle: 'full', timeStyle: 'medium' }).format(date);
}

export interface DayLabels {
  today: string;
  yesterday: string;
}

/** A day divider: "Today", "Yesterday", "Monday", "Saturday, June 20", "June 20, 2025". */
export function dayLabel(date: Date, now: Date, locale: string, labels: DayLabels): string {
  const days = calendarDaysAgo(date, now);
  if (days <= 0) return labels.today;
  if (days === 1) return labels.yesterday;
  if (days < 7) return new Intl.DateTimeFormat(locale, { weekday: 'long' }).format(date);
  if (date.getFullYear() === now.getFullYear()) {
    return new Intl.DateTimeFormat(locale, { weekday: 'long', month: 'long', day: 'numeric' }).format(date);
  }
  return new Intl.DateTimeFormat(locale, { month: 'long', day: 'numeric', year: 'numeric' }).format(date);
}

/** An elapsed run time that ticks every second: `0s`, `42s`, `3m 05s`, `1h 02m`. */
export function elapsedLabel(fromMs: number, nowMs: number): string {
  const total = Math.max(0, Math.floor((nowMs - fromMs) / 1000));
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const seconds = total % 60;
  if (hours > 0) return `${hours}h ${String(minutes).padStart(2, '0')}m`;
  if (minutes > 0) return `${minutes}m ${String(seconds).padStart(2, '0')}s`;
  return `${seconds}s`;
}

/** A short relative time for lists (inbox, search): `now`, `5m`, `3h`, `Mon`, `Jun 20`, `Jun 20, 2025`. */
export function shortRelative(date: Date, now: Date, locale: string, nowLabel: string): string {
  const diff = now.getTime() - date.getTime();
  if (diff < 60_000) return nowLabel;
  if (diff < 3_600_000) return `${Math.floor(diff / 60_000)}m`;
  if (sameDay(date, now)) return `${Math.floor(diff / 3_600_000)}h`;
  const days = calendarDaysAgo(date, now);
  if (days < 7) return new Intl.DateTimeFormat(locale, { weekday: 'short' }).format(date);
  if (date.getFullYear() === now.getFullYear()) {
    return new Intl.DateTimeFormat(locale, { month: 'short', day: 'numeric' }).format(date);
  }
  return new Intl.DateTimeFormat(locale, { month: 'short', day: 'numeric', year: 'numeric' }).format(date);
}
