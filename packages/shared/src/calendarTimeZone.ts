// A wall Date is a UTC-backed calendar tuple, never a stored event instant.
// Use UTC getters on it; convert back before persisting or comparing instants.
const formatters = new Map<string, Intl.DateTimeFormat>();
const CACHE_LIMIT = 32;

export function normalizeCalendarTimeZone(timezone?: string): string {
  const requested = timezone || Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
  if (formatters.has(requested)) return requested;
  try {
    const formatter = new Intl.DateTimeFormat('en-GB', {
      timeZone: requested, year: 'numeric', month: '2-digit', day: '2-digit',
      hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23',
    });
    if (formatters.size >= CACHE_LIMIT) formatters.delete(formatters.keys().next().value!);
    formatters.set(requested, formatter);
    return requested;
  } catch {
    return normalizeCalendarTimeZone();
  }
}

export function calendarWallDate(instant: Date, timezone?: string): Date {
  const zone = normalizeCalendarTimeZone(timezone);
  const parts = formatters.get(zone)!.formatToParts(instant);
  const number = (type: Intl.DateTimeFormatPartTypes) => Number(parts.find(part => part.type === type)?.value);
  return new Date(Date.UTC(number('year'), number('month') - 1, number('day'), number('hour'), number('minute'), number('second'), instant.getUTCMilliseconds()));
}

export function calendarDateKey(instant: Date, timezone?: string): string {
  return calendarWallDate(instant, timezone).toISOString().slice(0, 10);
}

export function calendarDateTimeInput(instant: Date, timezone?: string): string {
  return calendarWallDate(instant, timezone).toISOString().slice(0, 16);
}

/** Reject gaps; for a fold return the earliest absolute instant. */
export function calendarWallTimeToInstant(wall: string | Date, timezone?: string): Date | null {
  const text = typeof wall === 'string' ? wall : wall.toISOString().slice(0, 23);
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d{3})?)?$/.test(text)) return null;
  const tuple = new Date(`${text}Z`);
  if (!Number.isFinite(tuple.getTime()) || !tuple.toISOString().startsWith(text)) return null;
  const zone = normalizeCalendarTimeZone(timezone);
  const offsets = new Set<number>();
  // Both sides of nearby transitions, including half-hour and date-line jumps.
  // Fixed work per conversion, no minute-by-minute search through UTC instants.
  for (const hours of [-48, -24, 0, 24, 48]) {
    const probe = new Date(tuple.getTime() + hours * 3_600_000);
    offsets.add(calendarWallDate(probe, zone).getTime() - probe.getTime());
  }
  const matches = [...offsets].map(offset => new Date(tuple.getTime() - offset))
    .filter(candidate => calendarWallDate(candidate, zone).getTime() === tuple.getTime())
    .sort((a, b) => a.getTime() - b.getTime());
  return matches[0] ?? null;
}
