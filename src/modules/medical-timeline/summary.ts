import type { PrismaClient } from '@prisma/client';
import { compareKeys, keyOf, loadTimeline } from './service.js';
import { sortDay } from './dates.js';

/**
 * The timeline row of `GET /records/summary` (R-00, D20): a count and the newest dated entry's type and date only.
 * Never a title, a name, a value or a judgement. A date in the future (a course that starts later) is not "latest".
 */
export async function timelineSummary(prisma: PrismaClient, pid: string, now: Date = new Date()) {
  const loaded = await loadTimeline(prisma, pid);
  const today = new Date(now.getTime() + 330 * 60_000).toISOString().slice(0, 10);
  const dated = loaded.builts.filter((b) => b.entry.date !== null && sortDay(b.entry.date) <= today);
  dated.sort((a, b) => compareKeys(keyOf(a), keyOf(b)));
  const top = dated[0]?.entry;
  return {
    count: loaded.builts.length,
    latest: top ? { type: top.type, kind: top.kind, filterType: top.filterType, date: top.date } : null,
  };
}
