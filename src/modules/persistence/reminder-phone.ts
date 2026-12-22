import type { Prisma } from '@prisma/client';

/**
 * Whether a phone signing in now should be the "Reminders on this phone" one: true when no signed-in phone of the
 * account has reminders on. Call inside the transaction that creates the device; the account row is locked so two
 * first sign-ins cannot both take it.
 */
export async function noPhoneRings(tx: Prisma.TransactionClient, userId: string): Promise<boolean> {
  await tx.$queryRaw`SELECT id FROM users WHERE id = ${userId}::uuid FOR UPDATE`;
  return (await tx.device.count({ where: { userId, revokedAt: null, remindersEnabled: true } })) === 0;
}
