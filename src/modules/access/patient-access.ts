import type { Request, Response, NextFunction, RequestHandler } from 'express';
import type { PrismaClient } from '@prisma/client';
import { runAsPatient } from '../persistence/patient-context.js';

/**
 * The single access guard (Phase 6 task 2). Every patient-data route passes through
 * requirePatientAccess: the patient comes from the verified token (rule 3), and the account must
 * hold a live PatientAccess row for it. Anything else is 404, never 403 (rule 4).
 */
export interface PatientAccessRepository {
  hasAccess(userId: string, patientProfileId: string): Promise<boolean>;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export class PrismaPatientAccessRepository implements PatientAccessRepository {
  constructor(private readonly prisma: PrismaClient) {}

  async hasAccess(userId: string, patientProfileId: string): Promise<boolean> {
    if (!UUID.test(userId) || !UUID.test(patientProfileId)) return false;
    const row = await this.prisma.patientAccess.findFirst({
      where: { userId, patientProfileId, revokedAt: null },
      select: { id: true },
    });
    return row !== null;
  }
}

/**
 * Tests and local runs. Grants are explicit, or come from `implicit` (the mock sign-in maps user X to
 * patient pat_X; phone sign-ins ask their own store). A revoke always wins.
 */
export class InMemoryPatientAccessRepository implements PatientAccessRepository {
  private readonly grants = new Set<string>();
  private readonly revoked = new Set<string>();

  constructor(private readonly implicit: (userId: string, patientProfileId: string) => boolean | Promise<boolean> = () => false) {}

  grant(userId: string, patientProfileId: string): void {
    this.revoked.delete(`${userId}|${patientProfileId}`);
    this.grants.add(`${userId}|${patientProfileId}`);
  }

  revoke(userId: string, patientProfileId: string): void {
    this.grants.delete(`${userId}|${patientProfileId}`);
    this.revoked.add(`${userId}|${patientProfileId}`);
  }

  async hasAccess(userId: string, patientProfileId: string): Promise<boolean> {
    const key = `${userId}|${patientProfileId}`;
    if (this.revoked.has(key)) return false;
    return this.grants.has(key) || (await this.implicit(userId, patientProfileId));
  }
}

export function requirePatientAccess(repo: PatientAccessRepository): RequestHandler {
  return async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    const ctx = req.authContext;
    if (!ctx) {
      res.status(401).json({ error: { code: 'UNAUTHORIZED', message: 'Not authenticated' } });
      return;
    }
    try {
      if (!(await repo.hasAccess(ctx.userId, ctx.patientProfileId))) {
        res.status(404).json({ error: { code: 'NOT_FOUND', message: 'Not found' } });
        return;
      }
    } catch (err) {
      next(err);
      return;
    }
    // Everything after the guard runs scoped to this patient: Postgres row-level security then
    // returns only this patient's rows, even if a query forgets its patient filter (task 3).
    runAsPatient(ctx.patientProfileId, () => next());
  };
}
