import type { Request } from 'express';
import { Prisma } from '@prisma/client';
import { isUuid } from './ids.js';

/**
 * Phase 10 D15: "Updated on another device". Each covered resource exposes `updatedAt`. A covered edit route accepts an
 * optional `If-Match: "<updatedAt as ISO ms>"`. A header that no longer matches is 409 CHANGED_ELSEWHERE with nothing
 * written, and `details.updatedAt` says what the row is now. A missing header behaves exactly as before, so older
 * clients are unaffected.
 */

/** The header asked for a version of the row; undefined means no header was sent. */
export type IfMatch = { at: Date } | undefined;

/** The header was there but is not an ISO timestamp with milliseconds. */
export class IfMatchInvalid extends Error {
  constructor() {
    super('If-Match must be the updatedAt you were given');
  }
}

/** The row is not the version the person was looking at. Nothing was written. */
export class ChangedElsewhere extends Error {
  constructor(readonly updatedAt: string | null) {
    super('This was changed on another device');
  }
}

const ISO_MS = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;

/** Reads `If-Match`. Quotes and a weak marker are allowed around the value; `*` means "any version" (no check). */
export function readIfMatch(req: Request): IfMatch {
  const raw = req.header('if-match');
  if (raw === undefined) return undefined;
  const value = raw.trim().replace(/^W\//, '').replace(/^"(.*)"$/, '$1');
  if (value === '*') return undefined;
  if (!ISO_MS.test(value)) throw new IfMatchInvalid();
  const at = new Date(value);
  if (Number.isNaN(at.getTime())) throw new IfMatchInvalid();
  return { at };
}

/** Compares the header with the row's current `updatedAt` (null when the row does not exist yet). Throws on a mismatch. */
export function checkIfMatch(ifMatch: IfMatch, current: Date | null | undefined): void {
  if (!ifMatch) return;
  if (!current || current.getTime() !== ifMatch.at.getTime()) throw new ChangedElsewhere(current ? current.toISOString() : null);
}

/** The tables a covered route guards, with the column that finds the row. */
const GUARDED = {
  health_records: 'id',
  courses: 'id',
  conditions: 'id',
  allergies: 'id',
  health_profiles: 'patient_profile_id',
  emergency_contacts: 'patient_profile_id',
  emergency_card_settings: 'patient_profile_id',
  patient_profiles: 'user_id',
} as const;

export type GuardedTable = keyof typeof GUARDED;

/**
 * Inside the caller's transaction: locks the row, then compares its `updatedAt` with the header. The lock makes the check
 * and the write one step, so a second phone cannot slip a change between them. No header means no query at all. A row that
 * is not there counts as changed: callers that need a 404 for a missing or foreign row look it up first.
 */
export async function assertFresh(tx: Prisma.TransactionClient, table: GuardedTable, id: string, ifMatch: IfMatch): Promise<void> {
  if (!ifMatch || !isUuid(id)) return;
  const column = GUARDED[table];
  const rows = await tx.$queryRaw<Array<{ updated_at: Date }>>(
    Prisma.sql`SELECT updated_at FROM ${Prisma.raw(table)} WHERE ${Prisma.raw(column)} = ${id}::uuid FOR UPDATE`,
  );
  // A row that was there when the person looked and is gone now has changed too: it is never written back over.
  checkIfMatch(ifMatch, rows[0]?.updated_at ?? null);
}
