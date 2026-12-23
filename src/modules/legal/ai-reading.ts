import { coversAiReading } from './notices.js';

interface Answer {
  action: 'GRANTED' | 'WITHDRAWN';
  version: string;
  acceptedAt: Date;
}

/**
 * Whether AI reading is on for an account. The latest AI_READING answer decides, so a withdrawal in Settings holds.
 * With no AI_READING row, a granted health-data notice that covers AI reading switches it on. Otherwise it is off.
 */
export function aiReadingState(ai: Pick<Answer, 'action' | 'acceptedAt'> | null, health: Answer | null): { enabled: boolean; changedAt?: string } {
  if (ai) return { enabled: ai.action === 'GRANTED', changedAt: ai.acceptedAt.toISOString() };
  if (health?.action === 'GRANTED' && coversAiReading(health.version)) return { enabled: true, changedAt: health.acceptedAt.toISOString() };
  return { enabled: false };
}
