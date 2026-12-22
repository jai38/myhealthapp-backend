import { Prisma } from '@prisma/client';

/** The server is full, not broken (T7-07): answered 503 BUSY with Retry-After, so the app can try again. */
export class ServiceBusyError extends Error {
  constructor(message = 'Service busy', readonly retryAfterSeconds = 2) {
    super(message);
    this.name = 'ServiceBusyError';
  }
}

/** Prisma could not get a connection or a transaction in time (P2024, P2028). The transaction did not commit. */
export function isBusy(err: unknown): boolean {
  if (err instanceof ServiceBusyError) return true;
  return err instanceof Prisma.PrismaClientKnownRequestError && (err.code === 'P2024' || err.code === 'P2028');
}
