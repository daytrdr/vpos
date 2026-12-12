const minute = 60_000;

/** Calendar time suitable for a datetime-local input in the selected IANA zone. */
export function orbitLocalTime(instant: number, timeZone: string): string {
  if (!timeZone || timeZone.length > 80 || /^[+-]/.test(timeZone)) throw new Error("Choose a time zone.");
  const parts = Object.fromEntries(new Intl.DateTimeFormat("en-US", {
    timeZone, hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit",
    hour: "2-digit", minute: "2-digit",
  }).formatToParts(instant).map(p => [p.type, p.value]));
  return `${parts.year}-${parts.month}-${parts.day}T${parts.hour}:${parts.minute}`;
}

/** Resolve a calendar minute without applying the device's zone. Choose the first occurrence
 * in a fall overlap. For a spring gap return the first real minute after the gap. */
export function orbitInstant(local: string, timeZone: string): number {
  const target = Date.parse(local + ":00Z");
  if (!Number.isFinite(target) || new Date(target).toISOString().slice(0, 16) !== local) {
    throw new Error("Choose a valid date and time.");
  }
  const wall = (at: number) => Date.parse(orbitLocalTime(at, timeZone) + ":00Z");
  const day = 1440 * minute;
  let lo = target - day;
  const candidate = target - (wall(lo) - lo);
  if (wall(candidate) === target) return candidate;
  if (wall(candidate) < target) lo = candidate;
  let hi = target + day;
  while (hi - lo > minute) {
    const mid = lo + Math.floor((hi - lo) / (2 * minute)) * minute;
    if (wall(mid) < target) lo = mid;
    else hi = mid;
  }
  return hi;
}
