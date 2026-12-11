import type { Prisma } from '@prisma/client';

/**
 * Audit action codes for notifications, push tokens and reminders (Plan v2 Phase 8). A row holds the account, an
 * action code, a resource type and an id, and nothing else: never a title, a token, a name or a time (rule 8).
 */
export const NOTIFICATION_AUDIT = {
  NOTIFICATION_DISMISSED: ['NOTIFICATION_DISMISSED', 'NOTIFICATION'],
  NOTIFICATION_DISMISS_UNDONE: ['NOTIFICATION_DISMISS_UNDONE', 'NOTIFICATION'],
  NOTIFICATION_THIS_WAS_ME: ['NOTIFICATION_THIS_WAS_ME', 'NOTIFICATION'],
  NOTIFICATION_COURSE_FINISHED: ['NOTIFICATION_COURSE_FINISHED', 'NOTIFICATION'],
  NOTIFICATIONS_READ_ALL: ['NOTIFICATIONS_READ_ALL', 'NOTIFICATION'],
  PUSH_TOKEN_REGISTERED: ['PUSH_TOKEN_REGISTERED', 'DEVICE'],
  PUSH_TOKEN_REMOVED: ['PUSH_TOKEN_REMOVED', 'DEVICE'],
  DEVICE_REMINDERS_CHANGED: ['DEVICE_REMINDERS_CHANGED', 'DEVICE'],
  RECORD_CHECK_REMINDER_SET: ['RECORD_CHECK_REMINDER_SET', 'HEALTH_RECORD'],
  RECORD_CHECK_REMINDER_CLEARED: ['RECORD_CHECK_REMINDER_CLEARED', 'HEALTH_RECORD'],
} as const;

export type NotificationAuditKind = keyof typeof NOTIFICATION_AUDIT;

export async function recordNotificationAudit(
  tx: Pick<Prisma.TransactionClient, 'auditEvent'>,
  target: { userId: string; kind: NotificationAuditKind; resourceId?: string | null },
): Promise<void> {
  const [action, resourceType] = NOTIFICATION_AUDIT[target.kind];
  await tx.auditEvent.create({ data: { userId: target.userId, action, resourceType, resourceId: target.resourceId ?? null } });
}
