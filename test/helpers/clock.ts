/** A time zone where it is about `hour` o'clock right now, so a test that
 * depends on quiet hours (9pm to 8am in the coach's zone) behaves the same
 * whenever it runs. Etc/GMT signs are the other way round: Etc/GMT-3 is
 * three hours ahead of UTC. */
export function zoneAt(hour: number, now = new Date()): string {
  let offset = hour - now.getUTCHours();
  if (offset > 12) offset -= 24;
  if (offset < -11) offset += 24;
  return offset === 0 ? 'Etc/UTC' : `Etc/GMT${offset > 0 ? '-' : '+'}${Math.abs(offset)}`;
}

/** Waits, when needed, until at least `needMs` are left in the current
 * fixed window of `windowMs` (src/domain/requestLimits.ts counts requests
 * in windows that start on whole multiples of their length, in UTC). A test
 * that expects a second request inside a window to be refused calls this
 * first, so the two requests never fall on either side of a window's edge. */
export async function clearOfWindowEdge(windowMs: number, needMs = 15_000, now = Date.now()): Promise<void> {
  const left = windowMs - (now % windowMs);
  if (left < needMs) await new Promise((resolve) => setTimeout(resolve, left + 50));
}
