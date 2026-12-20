import type { Prisma, PrismaClient } from '@prisma/client';
import {
  S3Client,
  PutObjectCommand,
  ListObjectsV2Command,
  DeleteObjectsCommand,
  GetObjectCommand,
} from '@aws-sdk/client-s3';
import { resolveS3ClientConfig, validateStorageKey } from '../../modules/storage/storage-keys.js';
import { PASSWORD_HASH_PLACEHOLDER, SEED_EMAIL_DOMAIN, World } from './builder.js';
import { RenderedFile, inspectImage, renderPdf, renderPlaceholderPng, sha256 } from './files.js';
import { runAsPatient } from '../../modules/persistence/patient-context.js';
import { runTransaction } from '../../modules/persistence/database.js';
import { createItem } from '../../modules/notifications/events.js';
import { collectExport } from '../../modules/account/export/collect.js';
import { buildExportZip } from '../../modules/account/export/builder.js';
import { S3ExportStore } from '../../modules/account/export/export-store.js';

/** Where generated prescription images live in the bucket, outside documents/ so no patient key can reach them. */
export const SEED_ASSETS_PREFIX = 'seed-assets/';

export class SeedStorage {
  private readonly client: S3Client;
  readonly bucket: string;

  constructor() {
    const resolved = resolveS3ClientConfig();
    this.client = new S3Client(resolved.clientConfig);
    this.bucket = resolved.bucket;
  }

  async put(storageKey: string, patientProfileId: string, bytes: Buffer, mimeType: string): Promise<void> {
    validateStorageKey(storageKey, patientProfileId);
    await this.client.send(new PutObjectCommand({ Bucket: this.bucket, Key: storageKey, Body: bytes, ContentType: mimeType }));
  }

  /** Removes a seeded person's documents and Phase 10 export files. */
  async deletePatientFiles(patientProfileId: string): Promise<void> {
    await this.deletePrefix(`documents/${patientProfileId}/`);
    await this.deletePrefix(`exports/${patientProfileId}/`);
  }

  private async deletePrefix(prefix: string): Promise<void> {
    let token: string | undefined;
    do {
      const list = await this.client.send(new ListObjectsV2Command({ Bucket: this.bucket, Prefix: prefix, ContinuationToken: token }));
      const keys = (list.Contents ?? []).map((o) => o.Key).filter((k): k is string => Boolean(k) && (k as string).startsWith(prefix));
      if (keys.length > 0) {
        await this.client.send(new DeleteObjectsCommand({ Bucket: this.bucket, Delete: { Objects: keys.map((Key) => ({ Key })), Quiet: true } }));
      }
      token = list.IsTruncated ? list.NextContinuationToken : undefined;
    } while (token);
  }

  /** A generated template image from seed-assets/<ID>.png|jpg, or null when there is none. */
  async getSeedAsset(templateId: string): Promise<Buffer | null> {
    for (const ext of ['png', 'jpg', 'jpeg']) {
      try {
        const res = await this.client.send(new GetObjectCommand({ Bucket: this.bucket, Key: `${SEED_ASSETS_PREFIX}${templateId}.${ext}` }));
        if (res.Body) return Buffer.from(await res.Body.transformToByteArray());
      } catch {
        // Not there: try the next extension.
      }
    }
    return null;
  }
}

export type ImageSource = (templateId: string) => Promise<Buffer | null>;

export interface WriteOptions {
  passwordHash: string;
  storage: SeedStorage | null;
  images: ImageSource | null;
  reset: boolean;
  /** Add to what exists: skip the "already seeded" refusal and remove nothing. Used by --add-random and --reset-number. */
  append?: boolean;
  log: (line: string) => void;
}

const CHUNK = 2000;

async function inChunks<T>(rows: T[], insert: (batch: T[]) => Promise<unknown>): Promise<void> {
  for (let i = 0; i < rows.length; i += CHUNK) await insert(rows.slice(i, i + CHUNK));
}

async function pool<T>(items: T[], size: number, fn: (item: T) => Promise<void>): Promise<void> {
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(size, items.length) }, async () => {
    while (next < items.length) {
      const item = items[next++] as T;
      await fn(item);
    }
  }));
}

/** Deletes every seeded account (and its files). Real sign-ups in dev are left alone. */
/** The synthetic block every seed and dev test number sits in: never a real person's number. */
export const SEED_TEST_PHONE_PREFIX = '+91999990';

export async function removeSeedUsers(prisma: PrismaClient, storage: SeedStorage | null, log: (l: string) => void): Promise<number> {
  return removeUsersWhere(prisma, storage, log, { OR: [{ email: { endsWith: `@${SEED_EMAIL_DOMAIN}` } }, { phoneE164: { startsWith: SEED_TEST_PHONE_PREFIX } }] });
}

/** Removes the account on one reserved test number (and the dependents it created, and their files). Returns 0 or 1. */
export async function removeUserOnPhone(prisma: PrismaClient, storage: SeedStorage | null, log: (l: string) => void, phone: string): Promise<number> {
  if (!/^\+91999990\d{4}$/.test(phone)) throw new Error('Only a number in the reserved block +91 99999 0xxxx can be reset.');
  return removeUsersWhere(prisma, storage, log, { phoneE164: phone });
}

async function removeUsersWhere(prisma: PrismaClient, storage: SeedStorage | null, log: (l: string) => void, where: Prisma.UserWhereInput): Promise<number> {
  // Seed accounts, plus any account on the synthetic test-number block (+91 99999 0xxxx). Those are phone sign-ups made
  // while testing dev with the fixed OTP numbers: they have no seed email, and left in place they would hold the
  // numbers the seed's own accounts need (the phone is unique), so a reset could never restore them.
  const users = await prisma.user.findMany({
    where,
    select: { id: true, patientProfile: { select: { id: true } } },
  });
  if (users.length === 0) return 0;
  const ids = users.map((u) => u.id);
  // Phase 12: a dependent (a child with no login) belongs to no user row, so it is found through the seeded guardian that made it.
  const dependents = await prisma.patientProfile.findMany({ where: { kind: 'DEPENDENT', userId: null, createdByUserId: { in: ids } }, select: { id: true } });
  if (storage) {
    const profileIds = [...users.map((u) => u.patientProfile?.id), ...dependents.map((d) => d.id)].filter((id): id is string => Boolean(id));
    await pool(profileIds, 8, (id) => storage.deletePatientFiles(id));
  }
  await prisma.auditEvent.deleteMany({ where: { userId: { in: ids } } });
  // Profiles first: deleting them cascades documents, prescriptions, courses and intake entries. Deleting
  // the users first fails once any prescription exists, because prescriptions.confirmed_by_user_id
  // is ON DELETE RESTRICT and Postgres checks it before the cascade through the profile removes the
  // row. That broke every re-seed (--reset) on a database that already held seed data.
  await prisma.patientProfile.deleteMany({ where: { OR: [{ userId: { in: ids } }, { id: { in: dependents.map((d) => d.id) } }] } });
  await prisma.user.deleteMany({ where: { id: { in: ids } } });
  log(`Removed ${users.length} seeded accounts.`);
  return users.length;
}

/** Turns each document's file spec into bytes, then fills size, checksum and dimensions from them. */
export async function renderFiles(world: World, images: ImageSource | null, log: (l: string) => void): Promise<Map<string, RenderedFile>> {
  const rendered = new Map<string, RenderedFile>();
  const templateCache = new Map<string, RenderedFile | null>();
  let usedImages = 0;

  for (const doc of world.documents) {
    const id = doc.id as string;
    const spec = world.files.get(id);
    if (!spec) throw new Error(`No file spec for document ${id}`);

    let file: RenderedFile | undefined;
    if (spec.sameBytesAs) file = rendered.get(spec.sameBytesAs);
    if (!file && spec.templateId && images) {
      if (!templateCache.has(spec.templateId)) {
        const buf = await images(spec.templateId);
        templateCache.set(spec.templateId, buf ? inspectImage(buf, spec.templateId) : null);
      }
      file = templateCache.get(spec.templateId) ?? undefined;
      if (file) usedImages++;
    }
    if (!file) file = spec.kind === 'pdf' ? await renderPdf(spec, id) : renderPlaceholderPng(spec, id);

    rendered.set(id, file);
    doc.mimeType = file.mimeType;
    doc.fileSizeBytes = file.bytes.length;
    doc.sha256Checksum = sha256(file.bytes);
    doc.imageWidth = file.width;
    doc.imageHeight = file.height;
    doc.pageCount = file.pageCount;
    if (spec.templateId && file.mimeType === 'image/jpeg') doc.originalFilename = doc.originalFilename.replace(/\.png$/, '.jpg');
  }
  const found = [...templateCache.values()].filter(Boolean).length;
  log(`Rendered ${rendered.size} files (${usedImages} documents use ${found} generated handwritten images; the rest are PDFs or placeholders).`);
  return rendered;
}

export async function writeWorld(prisma: PrismaClient, world: World, opts: WriteOptions): Promise<void> {
  const existing = await prisma.user.count({ where: { OR: [{ email: { endsWith: `@${SEED_EMAIL_DOMAIN}` } }, { phoneE164: { startsWith: SEED_TEST_PHONE_PREFIX } }] } });
  if (existing > 0 && !opts.reset && !opts.append) {
    throw new Error(`${existing} seeded accounts already exist. Re-run with --reset to replace them.`);
  }
  if (opts.reset) await removeSeedUsers(prisma, opts.storage, opts.log);

  const files = await renderFiles(world, opts.images, opts.log);

  for (const u of world.users) {
    if (u.passwordHash === PASSWORD_HASH_PLACEHOLDER) u.passwordHash = opts.passwordHash;
  }

  const steps: Array<[string, () => Promise<void>]> = [
    ['users', () => inChunks(world.users, (data) => prisma.user.createMany({ data }))],
    ['consents', () => inChunks(world.consents, (data) => prisma.consentRecord.createMany({ data }))],
    ['patient profiles', () => inChunks(world.profiles, (data) => prisma.patientProfile.createMany({ data }))],
    // Each seeded patient is owned by the account that created it (Phase 6 access table).
    ['patient access', () => inChunks(world.profiles.filter((p) => p.userId).map((p) => ({ userId: p.userId!, patientProfileId: p.id!, role: 'OWNER' as const })), (data) => prisma.patientAccess.createMany({ data }))],
    // Phase 12: family access. Grants and their add-only consent receipts, pending invites, emergency contacts.
    ['profile grants', () => inChunks(world.grants, (data) => prisma.profileGrant.createMany({ data }))],
    ['profile grant events', () => inChunks(world.grantEvents, (data) => prisma.profileGrantEvent.createMany({ data }))],
    ['profile invites', () => inChunks(world.profileInvites, (data) => prisma.profileInvite.createMany({ data }))],
    ['emergency contacts', () => inChunks(world.emergencyContacts, (data) => prisma.emergencyContact.createMany({ data }))],
    ['documents', () => inChunks(world.documents, (data) => prisma.document.createMany({ data }))],
    ['upload intents', () => inChunks(world.uploadIntents, (data) => prisma.uploadIntent.createMany({ data }))],
    ['prescriptions', () => inChunks(world.prescriptions, (data) => prisma.prescription.createMany({ data }))],
    ['prescription items', () => inChunks(world.items, (data) => prisma.prescriptionItem.createMany({ data }))],
    ['courses', () => inChunks(world.courses, (data) => prisma.course.createMany({ data }))],
    ['schedule versions', () => inChunks(world.schedules, (data) => prisma.scheduleVersion.createMany({ data }))],
    ['course events', () => inChunks(world.courseEvents, (data) => prisma.courseEvent.createMany({ data }))],
    ['intake entries', () => inChunks(world.intakes, (data) => prisma.intakeEntry.createMany({ data }))],
    ['health records', () => inChunks(world.healthRecords, (data) => prisma.healthRecord.createMany({ data }))],
    ['health record pages', () => inChunks(world.healthRecordPages, (data) => prisma.healthRecordPage.createMany({ data }))],
    ['readings', () => inChunks(world.readings, (data) => prisma.recordReading.createMany({ data }))],
    ['reading items', () => inChunks(world.readingItems, (data) => prisma.recordReadingItem.createMany({ data }))],
    ['reading fields', () => inChunks(world.readingFields, (data) => prisma.recordReadingField.createMany({ data }))],
    ['conditions', () => inChunks(world.conditions, (data) => prisma.condition.createMany({ data }))],
    ['condition record links', () => inChunks(world.conditionRecordLinks, (data) => prisma.conditionRecordLink.createMany({ data }))],
    ['measurements', () => inChunks(world.measurements, (data) => prisma.measurement.createMany({ data }))],
    ['allergies', () => inChunks(world.allergies, (data) => prisma.allergy.createMany({ data }))],
    ['allergy reactions', () => inChunks(world.allergyReactions, (data) => prisma.allergyReaction.createMany({ data }))],
    ['health profiles', () => inChunks(world.healthProfiles, (data) => prisma.healthProfile.createMany({ data }))],
    ['emergency card settings', () => inChunks(world.emergencyCardSettings, (data) => prisma.emergencyCardSettings.createMany({ data }))],
    ['account pauses', () => inChunks(world.accountPauses, (data) => prisma.accountPause.createMany({ data }))],
    // A ready export needs its file: with --no-files there is none, so no export row is written either.
    ['data exports', () => inChunks(opts.storage ? world.dataExports : [], (data) => prisma.dataExport.createMany({ data }))],
    ['timeline events', () => inChunks(world.timeline, (data) => prisma.timelineEvent.createMany({ data }))],
    ['audit events', () => inChunks(world.audits, (data) => prisma.auditEvent.createMany({ data }))],
  ];
  for (const [name, run] of steps) {
    await run();
    opts.log(`  wrote ${name}`);
  }

  if (opts.storage) {
    const storage = opts.storage;
    let done = 0;
    await pool(world.documents, 16, async (doc) => {
      const file = files.get(doc.id as string);
      if (!file) return;
      await storage.put(doc.storageKey, doc.patientProfileId, file.bytes, file.mimeType);
      done++;
      if (done % 500 === 0) opts.log(`  uploaded ${done}/${world.documents.length} files`);
    });
    opts.log(`Uploaded ${done} files to bucket ${storage.bucket}.`);
    await writeSeedExports(prisma, world, files, opts.log);
  } else {
    opts.log('Files not uploaded (--no-files): documents will show as missing in the viewer.');
  }
}

/**
 * Plan v2 Phase 10 T5: builds each seeded ready export the way the API does (same collector and ZIP builder), stores it
 * at exports/<patientProfileId>/<id>, records its size and adds the "Your Ayoreni file is ready" item.
 */
export async function writeSeedExports(
  prisma: PrismaClient,
  world: World,
  files: Map<string, RenderedFile>,
  log: (l: string) => void,
  store: Pick<S3ExportStore, 'put'> = new S3ExportStore(),
): Promise<void> {
  const byKey = new Map<string, Buffer>();
  for (const d of world.documents) {
    const f = files.get(d.id as string);
    if (f) byKey.set(d.storageKey, f.bytes);
  }
  for (const e of world.dataExports) {
    if (e.status !== 'ready' || !e.storageKey) continue;
    const pid = e.patientProfileId;
    const data = await collectExport(prisma, { userId: e.userId, patientProfileId: pid, includeGenetic: e.includeGenetic ?? false, now: e.readyAt as Date });
    const zip = buildExportZip(data, async (f) => {
      const bytes = byKey.get(f.storageKey);
      if (!bytes) throw new Error('Seed file missing');
      return bytes;
    });
    const bytes = await store.put(e.storageKey, pid, zip);
    await runAsPatient(pid, () =>
      runTransaction(prisma, async (tx) => {
        await tx.dataExport.update({ where: { id: e.id as string }, data: { sizeBytes: BigInt(bytes) } });
        await createItem(tx, { patientProfileId: pid, type: 'download_ready', dedupeKey: `download_ready:${e.id}` });
      }),
    );
  }
  if (world.dataExports.length > 0) log(`  wrote ${world.dataExports.length} export file(s)`);
}
