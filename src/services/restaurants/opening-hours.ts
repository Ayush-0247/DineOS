const DAY_MS = 24 * 60 * 60 * 1000;
const WEEKDAYS = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'] as const;
const WINDOW_RE = /^([01]\d|2[0-3]):([0-5]\d)-([01]\d|2[0-3]):([0-5]\d)$/;

export const RESTAURANT_CLOSED_MESSAGE =
  'The restaurant is currently closed. New orders can only be placed during opening hours.';

/** Returns a function giving the local wall clock of an instant, encoded as if it were UTC. */
function wallClock(timeZone: string): (instantMs: number) => number {
  const formatter = new Intl.DateTimeFormat('en-US', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hourCycle: 'h23',
  });
  return (instantMs) => {
    const parts = formatter.formatToParts(instantMs);
    const get = (type: string) => Number(parts.find((part) => part.type === type)?.value);
    return Date.UTC(
      get('year'),
      get('month') - 1,
      get('day'),
      get('hour'),
      get('minute'),
      get('second')
    );
  };
}

/**
 * Instant of a local wall-clock time. Follows PostgreSQL's AT TIME ZONE around clock changes:
 * a repeated time means its second occurrence, a skipped one uses the offset before the change.
 */
function wallTimeToInstant(wallMs: number, toWall: (instantMs: number) => number): number {
  const instantUsingOffsetAt = (ms: number) => wallMs - (toWall(ms) - ms);
  const before = instantUsingOffsetAt(wallMs - DAY_MS);
  const after = instantUsingOffsetAt(wallMs + DAY_MS);
  const real = [before, after].filter((instant) => toWall(instant) === wallMs);
  return real.length > 0 ? Math.max(...real) : before;
}

/**
 * Whether `now` falls inside the restaurant's weekly opening hours, evaluated in its own
 * timezone. Opening time is inclusive and closing time exclusive; a closing time earlier
 * than the opening time runs into the next day.
 *
 * Same rules as `floor_within_hours` in SQL, which reservations use: a day that is missing,
 * malformed or has equal times is closed. An unusable timezone or clock is closed too.
 */
export function isRestaurantOpen(
  openingHours: unknown,
  timeZone: string,
  now: Date = new Date()
): boolean {
  const nowMs = now.getTime();
  if (!openingHours || typeof openingHours !== 'object' || !timeZone || Number.isNaN(nowMs)) {
    return false;
  }

  let toWall: (instantMs: number) => number;
  try {
    toWall = wallClock(timeZone);
  } catch {
    return false;
  }

  const hours = openingHours as Record<string, unknown>;
  const today = Math.floor(toWall(nowMs) / DAY_MS) * DAY_MS;

  // Yesterday's window can still be running after midnight.
  return [today, today - DAY_MS].some((day) => {
    const window = hours[WEEKDAYS[new Date(day).getUTCDay()]];
    const match = typeof window === 'string' ? WINDOW_RE.exec(window) : null;
    if (!match) return false;

    const [openHour, openMinute, closeHour, closeMinute] = match.slice(1).map(Number);
    const opens = (openHour * 60 + openMinute) * 60_000;
    const closes = (closeHour * 60 + closeMinute) * 60_000;
    if (opens === closes) return false;

    const closingDay = closes < opens ? day + DAY_MS : day;
    return (
      nowMs >= wallTimeToInstant(day + opens, toWall) &&
      nowMs < wallTimeToInstant(closingDay + closes, toWall)
    );
  });
}
