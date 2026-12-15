import crypto from 'node:crypto';
import { PassThrough, type Readable } from 'node:stream';
import { DeleteObjectsCommand, GetObjectCommand, ListObjectsV2Command, S3Client } from '@aws-sdk/client-s3';
import { Upload } from '@aws-sdk/lib-storage';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import { resolveS3ClientConfig, StorageKeyError } from '../../storage/storage-keys.js';

/**
 * Plan v2 Phase 10 D9: where a data export is stored, and the one guard every export key goes through.
 *
 * Rule 5 (as amended for exports, pending the owner's O1): `exports/<patientProfileId>/<exportId>`, both lowercase
 * UUIDs, with no extension. The download name comes only from Content-Disposition. Exports sit beside `documents/`,
 * never inside it, so the 7-day lifecycle rule can only ever touch exports.
 */
const UUID = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}';
const EXPORT_KEY = new RegExp(`^exports/(${UUID})/(${UUID})$`);
const LOWER_UUID = new RegExp(`^${UUID}$`);

export function exportKey(patientProfileId: string, exportId: string): string {
  if (!LOWER_UUID.test(patientProfileId) || !LOWER_UUID.test(exportId)) throw new StorageKeyError('Invalid export key');
  const key = `exports/${patientProfileId}/${exportId}`;
  assertExportKey(key, patientProfileId);
  return key;
}

/** Throws unless the key is exactly exports/<this patient>/<uuid>. Routes answer the error with 404 (rule 4). */
export function assertExportKey(key: string, patientProfileId: string): void {
  const m = typeof key === 'string' ? EXPORT_KEY.exec(key) : null;
  if (!m || m[1] !== patientProfileId) throw new StorageKeyError('Forbidden: export key does not belong to the patient');
}

/** The patient's whole export prefix, for the purge. */
export function exportPrefix(patientProfileId: string): string {
  if (!LOWER_UUID.test(patientProfileId)) throw new StorageKeyError('Invalid patient id');
  return `exports/${patientProfileId}/`;
}

/** D8: signed downloads last at most 900 seconds (rule 6). */
export const EXPORT_URL_SECONDS = 900;

export interface ExportStore {
  /** Streams the ZIP into storage (a multipart upload on S3). Resolves with the stored byte count. */
  put(key: string, patientProfileId: string, body: Readable): Promise<number>;
  /** A signed GET of at most 900 seconds, downloaded as `filename`. */
  signedDownloadUrl(key: string, patientProfileId: string, filename: string): Promise<string>;
  delete(key: string, patientProfileId: string): Promise<void>;
  /** Deletes every export of the patient (the purge). Throws when anything is left behind (fail closed). */
  deleteAll(patientProfileId: string): Promise<void>;
}

const attachment = (filename: string) => `attachment; filename="${filename.replace(/[^A-Za-z0-9._-]/g, '')}"`;

export class S3ExportStore implements ExportStore {
  private readonly s3: S3Client;
  private readonly bucket: string;

  constructor(options?: { bucket?: string; endpoint?: string; region?: string }) {
    const resolved = resolveS3ClientConfig(options);
    this.bucket = resolved.bucket;
    this.s3 = new S3Client(resolved.clientConfig);
  }

  async put(key: string, patientProfileId: string, body: Readable): Promise<number> {
    assertExportKey(key, patientProfileId);
    let bytes = 0;
    const counted = new PassThrough();
    body.on('data', (c: Buffer) => {
      bytes += c.length;
    });
    body.on('error', (e) => counted.destroy(e));
    body.pipe(counted);
    // Parts of 8 MB, two at a time: the file is never held whole in memory.
    const upload = new Upload({
      client: this.s3,
      params: { Bucket: this.bucket, Key: key, Body: counted, ContentType: 'application/zip' },
      partSize: 8 * 1024 * 1024,
      queueSize: 2,
      leavePartsOnError: false,
    });
    await upload.done();
    return bytes;
  }

  async signedDownloadUrl(key: string, patientProfileId: string, filename: string): Promise<string> {
    assertExportKey(key, patientProfileId);
    const command = new GetObjectCommand({ Bucket: this.bucket, Key: key, ResponseContentDisposition: attachment(filename), ResponseContentType: 'application/zip' });
    return getSignedUrl(this.s3, command, { expiresIn: EXPORT_URL_SECONDS });
  }

  async delete(key: string, patientProfileId: string): Promise<void> {
    assertExportKey(key, patientProfileId);
    await this.deleteKeys([key]);
  }

  async deleteAll(patientProfileId: string): Promise<void> {
    const prefix = exportPrefix(patientProfileId);
    let token: string | undefined;
    do {
      const list = await this.s3.send(new ListObjectsV2Command({ Bucket: this.bucket, Prefix: prefix, ContinuationToken: token }));
      const keys = (list.Contents ?? []).map((o) => o.Key).filter((k): k is string => Boolean(k));
      for (const k of keys) assertExportKey(k, patientProfileId);
      if (keys.length) await this.deleteKeys(keys);
      token = list.IsTruncated ? list.NextContinuationToken : undefined;
    } while (token);
  }

  private async deleteKeys(keys: string[]): Promise<void> {
    const out = await this.s3.send(new DeleteObjectsCommand({ Bucket: this.bucket, Delete: { Objects: keys.map((Key) => ({ Key })), Quiet: true } }));
    if (out.Errors && out.Errors.length > 0) throw new Error(`Failed to delete ${out.Errors.length} export object(s)`);
  }
}

/** Test double: keeps the ZIPs in memory. Tests read them back with `read`. */
export class MemoryExportStore implements ExportStore {
  readonly objects = new Map<string, Buffer>();
  failNextPut = false;
  failDeleteAll = false;

  async put(key: string, patientProfileId: string, body: Readable): Promise<number> {
    assertExportKey(key, patientProfileId);
    const chunks: Buffer[] = [];
    for await (const c of body) chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c));
    if (this.failNextPut) {
      this.failNextPut = false;
      throw new Error('storage unavailable');
    }
    const buf = Buffer.concat(chunks);
    this.objects.set(key, buf);
    return buf.length;
  }

  async signedDownloadUrl(key: string, patientProfileId: string, filename: string): Promise<string> {
    assertExportKey(key, patientProfileId);
    if (!this.objects.has(key)) throw new Error('Export not found in storage');
    const q = new URLSearchParams({ key, token: crypto.randomUUID(), expires: String(EXPORT_URL_SECONDS), 'response-content-disposition': attachment(filename) });
    return `https://mock-s3.local/download?${q.toString()}`;
  }

  async delete(key: string, patientProfileId: string): Promise<void> {
    assertExportKey(key, patientProfileId);
    this.objects.delete(key);
  }

  async deleteAll(patientProfileId: string): Promise<void> {
    const prefix = exportPrefix(patientProfileId);
    if (this.failDeleteAll) throw new Error('storage unavailable');
    for (const k of Array.from(this.objects.keys())) if (k.startsWith(prefix)) this.objects.delete(k);
  }

  read(key: string): Buffer | undefined {
    return this.objects.get(key);
  }
}
