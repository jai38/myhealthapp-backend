import type { NextFunction, Request, Response } from 'express';
import { getPrismaClient, inOneScope } from '../persistence/database.js';
import { runAsSystem } from '../persistence/patient-context.js';
import { patientNameOrNull } from '../auth/patient-profile-repository.js';
import { isUuid } from '../../middleware/ids.js';

/**
 * Who did it (Phase 12 B3). Services return the plain user ids they stored (recordedByUserId on a dose,
 * createdByUserId and checkedByUserId on a record or a reading). This step, on the way out, turns each id into
 * `{ name, isYou, isProfileOwner }` under a new key and removes the id:
 *   recordedByUserId -> recordedBy,  createdByUserId -> addedBy,  checkedByUserId -> checkedBy.
 * A name is returned only for people tied to this profile: its owner, or anyone who holds or held a link to it. That is
 * always the case for the profile's own viewers. Anyone else, or an account that no longer exists, gets `name: null`.
 */
const KEYS: Record<string, string> = { recordedByUserId: 'recordedBy', createdByUserId: 'addedBy', checkedByUserId: 'checkedBy' };

export interface Attribution {
  name: string | null;
  isYou: boolean;
  isProfileOwner: boolean;
}

function collect(node: unknown, ids: Set<string>, seen: { any: boolean }): void {
  if (Array.isArray(node)) return node.forEach((n) => collect(n, ids, seen));
  if (!node || typeof node !== 'object') return;
  for (const [k, v] of Object.entries(node as Record<string, unknown>)) {
    if (k in KEYS) {
      seen.any = true;
      if (typeof v === 'string' && isUuid(v)) ids.add(v);
    } else if (v && typeof v === 'object') collect(v, ids, seen);
  }
}

function apply(node: unknown, who: Map<string, Attribution>): unknown {
  if (Array.isArray(node)) return node.map((n) => apply(n, who));
  if (!node || typeof node !== 'object') return node;
  const out: Record<string, unknown> = {};
  const src = node as Record<string, unknown>;
  for (const [k, v] of Object.entries(src)) {
    const target = KEYS[k];
    if (target && (v === null || typeof v === 'string')) {
      // Never overwrite a field the response already has under that name.
      if (!(target in src)) out[target] = typeof v === 'string' ? (who.get(v) ?? { name: null, isYou: false, isProfileOwner: false }) : null;
      continue;
    }
    out[k] = v && typeof v === 'object' ? apply(v, who) : v;
  }
  return out;
}

/** The people in `ids` whose names this profile's viewers may see, with their names. */
export async function resolveActors(patientProfileId: string, viewerUserId: string, ids: string[]): Promise<Map<string, Attribution>> {
  const result = new Map<string, Attribution>();
  if (ids.length === 0) return result;
  const prisma = getPrismaClient();
  await runAsSystem(() => inOneScope(prisma, async () => {
    const profile = await prisma.patientProfile.findUnique({ where: { id: patientProfileId }, select: { userId: true } });
    const linked = new Set((await prisma.profileGrant.findMany({ where: { patientProfileId, granteeUserId: { in: ids } }, select: { granteeUserId: true } })).map((g) => g.granteeUserId));
    const allowed = ids.filter((id) => id === profile?.userId || linked.has(id));
    const named = allowed.length ? await prisma.patientProfile.findMany({ where: { userId: { in: allowed } }, select: { userId: true, fullName: true } }) : [];
    const names = new Map(named.map((p) => [p.userId, patientNameOrNull(p.fullName)]));
    for (const id of ids) {
      result.set(id, { name: allowed.includes(id) ? (names.get(id) ?? null) : null, isYou: id === viewerUserId, isProfileOwner: id === profile?.userId });
    }
  }));
  return result;
}

/** Middleware: rewrites `data` of every JSON answer on the patient routes (see above). Costs nothing when no id is present. */
export function attributeActors(req: Request, res: Response, next: NextFunction): void {
  const json = res.json.bind(res);
  res.json = ((body: unknown): Response => {
    const ctx = req.authContext;
    const data = body && typeof body === 'object' ? (body as { data?: unknown }).data : undefined;
    if (!ctx || data === undefined) return json(body);
    const ids = new Set<string>();
    const seen = { any: false };
    collect(data, ids, seen);
    if (!seen.any) return json(body);
    res.json = json as typeof res.json;
    resolveActors(ctx.patientProfileId, ctx.userId, [...ids])
      .then((who) => json({ ...(body as object), data: apply(data, who) }))
      .catch((err: unknown) => next(err));
    return res;
  }) as typeof res.json;
  next();
}
