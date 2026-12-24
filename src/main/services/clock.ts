const two = (n: number) => String(n).padStart(2, '0');

/** "2026-12-24 18:00" in the computer's time zone. */
export function formatLocal(date: Date): string {
  return `${date.getFullYear()}-${two(date.getMonth() + 1)}-${two(date.getDate())} ${two(date.getHours())}:${two(date.getMinutes())}`;
}

/** Reads "YYYY-MM-DD HH:MM" (local time; a date alone means the end of that day). Null if it isn't one. */
export function parseLocal(text: string): Date | null {
  const match = /^(\d{4})-(\d{2})-(\d{2})(?:[ T](\d{2}):(\d{2})(?::\d{2})?)?$/.exec(text.trim());
  if (!match) return null;
  const [year, month, day, hour, minute] = match.slice(1).map((part) => (part === undefined ? undefined : Number(part)));
  const date = new Date(year!, month! - 1, day!, hour ?? 23, minute ?? 59);
  // Rejects dates like 02-31, which Date would move to the next month.
  const valid = date.getMonth() === month! - 1 && date.getDate() === day && date.getHours() === (hour ?? 23) && date.getMinutes() === (minute ?? 59);
  return valid ? date : null;
}

/** "Thursday, 2026-12-24 18:00 (Europe/Istanbul)" */
export function describeNow(now: Date): string {
  const day = now.toLocaleDateString('en-US', { weekday: 'long' });
  return `${day}, ${formatLocal(now)} (${Intl.DateTimeFormat().resolvedOptions().timeZone})`;
}
