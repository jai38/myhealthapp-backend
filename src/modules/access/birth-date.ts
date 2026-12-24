import type { Prisma, PrismaClient } from '@prisma/client';

/**
 * T06-02: nothing about a person can be dated before they were born. A profile with no date of birth is not checked
 * (nothing is guessed, rule 13). The date of birth is the acting profile's, never one the client sends.
 */
export const DATE_BEFORE_BIRTH = 'DATE_BEFORE_BIRTH';
export const BEFORE_BIRTH_MESSAGE = 'The date can’t be before the date of birth';

/** The profile's date of birth as YYYY-MM-DD, or null. */
export async function birthDateOf(db: PrismaClient | Prisma.TransactionClient, patientProfileId: string): Promise<string | null> {
  const p = await db.patientProfile.findUnique({ where: { id: patientProfileId }, select: { dateOfBirth: true } });
  return p?.dateOfBirth ? p.dateOfBirth.toISOString().slice(0, 10) : null;
}

/** A year, or a year and month, that ended before the person was born. */
export function beforeBirth(year: number, month: number | null | undefined, birthDate: string | null): boolean {
  if (!birthDate) return false;
  const birthYear = Number(birthDate.slice(0, 4));
  return year < birthYear || (year === birthYear && month != null && month < Number(birthDate.slice(5, 7)));
}

/** An instant that falls before the day of birth (India's calendar day, the latest the app's people are on). */
export function instantBeforeBirth(at: Date, birthDate: string | null): boolean {
  return birthDate !== null && new Date(at.getTime() + 330 * 60_000).toISOString().slice(0, 10) < birthDate;
}
