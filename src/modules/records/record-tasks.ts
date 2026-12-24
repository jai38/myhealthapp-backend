import type { Prisma } from '@prisma/client';

/**
 * One planned task can stand for the same recommendation on several records (dedupeKey). When the record that holds it is
 * deleted, the task moves to another live record that planned it too, so it stays listed and survives the later purge.
 * Call after the record has been marked deleted, in the same transaction.
 */
export async function reassignTasks(tx: Prisma.TransactionClient, patientProfileId: string, deletedRecordId: string): Promise<void> {
  const tasks = await tx.recordTask.findMany({ where: { patientProfileId, recordId: deletedRecordId, status: 'planned' }, select: { id: true } });
  for (const task of tasks) {
    const other = await tx.reconcileDecision.findFirst({
      where: { patientProfileId, taskId: task.id, recordId: { not: deletedRecordId }, record: { deletedAt: null } },
      orderBy: [{ decidedAt: 'asc' }, { id: 'asc' }],
      select: { recordId: true, itemId: true },
    });
    if (other) await tx.recordTask.update({ where: { id: task.id }, data: { recordId: other.recordId, itemId: other.itemId } });
  }
}
