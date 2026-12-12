import type { PrismaClient } from '@prisma/client';
import { runTransaction } from '../persistence/database.js';
import { parseAnyPhone } from '../phone-auth/phone.js';
import { recordAudit } from './audit.js';
import { assertFresh, type IfMatch } from '../../middleware/if-match.js';

/**
 * Plan v2 D4 and PR-01: one emergency contact with a name, a relationship and a phone number (E.164).
 * Each part is optional on its own and a missing part stays missing (rule 13), but a contact with no
 * part at all is not stored: removing it is a DELETE. Only the patient sees it in Phase 3. The values
 * are never logged and never written to an audit row.
 */
export interface EmergencyContactRow {
  patientProfileId: string;
  name: string | null;
  relationship: string | null;
  phoneE164: string | null;
  createdAt: Date;
  updatedAt: Date;
}

export interface EmergencyContactStore {
  get(patientProfileId: string): Promise<EmergencyContactRow | null>;
  /** Replaces the whole contact; the audit code says created or updated. */
  put(patientProfileId: string, value: { name: string | null; relationship: string | null; phoneE164: string | null }, userId: string, ifMatch?: IfMatch): Promise<EmergencyContactRow>;
  /** False when there was nothing to delete. */
  delete(patientProfileId: string, userId: string): Promise<boolean>;
}

export class PrismaEmergencyContactStore implements EmergencyContactStore {
  constructor(private readonly prisma: PrismaClient) {}

  async get(patientProfileId: string): Promise<EmergencyContactRow | null> {
    return (await this.prisma.emergencyContact.findUnique({ where: { patientProfileId } })) as EmergencyContactRow | null;
  }

  async put(patientProfileId: string, value: { name: string | null; relationship: string | null; phoneE164: string | null }, userId: string, ifMatch?: IfMatch): Promise<EmergencyContactRow> {
    return runTransaction(this.prisma, async (tx) => {
      // Phase 10 D15: a stale If-Match writes nothing, and a contact removed elsewhere is not brought back by an old screen.
      await assertFresh(tx, 'emergency_contacts', patientProfileId, ifMatch);
      const existing = await tx.emergencyContact.findUnique({ where: { patientProfileId }, select: { patientProfileId: true } });
      const row = await tx.emergencyContact.upsert({ where: { patientProfileId }, create: { patientProfileId, ...value }, update: value });
      await recordAudit(tx, { userId, kind: existing ? 'EMERGENCY_CONTACT_UPDATED' : 'EMERGENCY_CONTACT_CREATED', resourceId: patientProfileId });
      return row as EmergencyContactRow;
    });
  }

  async delete(patientProfileId: string, userId: string): Promise<boolean> {
    return runTransaction(this.prisma, async (tx) => {
      const removed = await tx.emergencyContact.deleteMany({ where: { patientProfileId } });
      if (removed.count !== 1) return false;
      await recordAudit(tx, { userId, kind: 'EMERGENCY_CONTACT_DELETED', resourceId: patientProfileId });
      return true;
    });
  }
}

export interface EmergencyContactBody {
  name?: string | null;
  relationship?: string | null;
  phone?: string | null;
}

export type EmergencyContactResult =
  | { ok: true; value: ReturnType<typeof emergencyContactView> }
  | { ok: false; status: 400; code: string; message: string; fields: { path: string; message: string }[] };

export class EmergencyContactService {
  constructor(private readonly store: EmergencyContactStore) {}

  async view(patientProfileId: string) {
    const row = await this.store.get(patientProfileId);
    return row ? emergencyContactView(row) : null;
  }

  /** PUT replaces the contact: a part left out is stored as missing. */
  async save(userId: string, patientProfileId: string, body: EmergencyContactBody, ifMatch?: IfMatch): Promise<EmergencyContactResult> {
    const fail = (path: string, message: string): EmergencyContactResult => ({ ok: false, status: 400, code: 'VALIDATION_ERROR', message: 'Invalid emergency contact', fields: [{ path, message }] });
    let phoneE164: string | null = null;
    if (body.phone !== undefined && body.phone !== null) {
      const parsed = parseAnyPhone(body.phone);
      if (!parsed.ok) return fail('phone', 'Enter a valid mobile number');
      phoneE164 = parsed.phone.e164;
    }
    const value = { name: body.name ?? null, relationship: body.relationship ?? null, phoneE164 };
    if (value.name === null && value.relationship === null && value.phoneE164 === null) {
      return fail('name', 'Add at least a name, a relationship or a phone number, or remove the contact');
    }
    return { ok: true, value: emergencyContactView(await this.store.put(patientProfileId, value, userId, ifMatch)) };
  }

  async remove(userId: string, patientProfileId: string): Promise<boolean> {
    return this.store.delete(patientProfileId, userId);
  }
}

export function emergencyContactView(c: EmergencyContactRow) {
  return { name: c.name, relationship: c.relationship, phone: c.phoneE164, updatedAt: c.updatedAt.toISOString() };
}
