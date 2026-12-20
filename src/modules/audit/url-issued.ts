import { getPrismaClient } from '../persistence/database.js';

/**
 * EG-07: every signed link to a stored file (a document, a record page, a rendered page, a timeline document, an export) is
 * audited when it is issued: who (the account), which profile, what kind of thing, and its id. Ids, an action code and a
 * time only (rule 8): never the link, a file name or a key.
 *
 * Fail closed: the caller writes this BEFORE it answers with the link, so if the row can't be written the request errors and
 * no link leaves the server.
 */
export const DOCUMENT_URL_ISSUED = 'DOCUMENT_URL_ISSUED';

export type UrlResourceType = 'DOCUMENT' | 'HEALTH_RECORD_PAGE' | 'TIMELINE_EVENT' | 'DATA_EXPORT';

export async function auditUrlIssued(target: { userId: string; patientProfileId: string; resourceType: UrlResourceType; resourceId: string }): Promise<void> {
  await getPrismaClient().auditEvent.create({
    data: { userId: target.userId, action: DOCUMENT_URL_ISSUED, resourceType: target.resourceType, resourceId: target.resourceId, patientProfileId: target.patientProfileId },
  });
}
