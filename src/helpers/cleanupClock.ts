// Keep the public store contract in absolute Dates. The Mongo driver can additionally use
// these private markers to evaluate retention and implicit deadlines on its own clock.
const retentionByDeadline = new WeakMap<Date, number>();
const implicitTimes = new WeakSet<Date>();

export function cleanupDeadline(retentionMs: number): Date {
  if (retentionMs === 0) {
    // Due on every clock: a drain right after the write may have to compare it with an
    // application clock that is behind the server's.
    return new Date(0);
  }
  const deadline = new Date(Date.now() + retentionMs);
  retentionByDeadline.set(deadline, retentionMs);
  return deadline;
}

export function retentionOf(deadline: Date): number | undefined {
  return retentionByDeadline.get(deadline);
}

export function cleanupNow(): Date {
  const now = new Date();
  implicitTimes.add(now);
  return now;
}

export function isImplicitCleanupTime(now: Date): boolean {
  return implicitTimes.has(now);
}
