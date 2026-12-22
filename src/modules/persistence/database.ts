import { Prisma, PrismaClient } from '@prisma/client';
import { currentPatientContext, rlsSettings, runInTransactionScope, runWithHeldScope } from './patient-context.js';

let prismaInstance: PrismaClient | null = null;
let baseInstance: PrismaClient | null = null;
/** Scoped client -> the unscoped client under it. */
const rlsClients = new WeakMap<object, PrismaClient>();

/** Default per-task pool in production. RDS db.t4g.micro allows about 80 connections in total. */
export const DEFAULT_PRODUCTION_CONNECTION_LIMIT = 5;

/**
 * Returns the connection URL with a Prisma `connection_limit` applied.
 * A limit already present in the URL wins, so an operator can override it per task.
 * Returns undefined when no limit applies (local and test keep Prisma's own default).
 */
export function resolveDatabaseUrl(
  processEnv: Record<string, string | undefined> = process.env
): string | undefined {
  const url = processEnv.DATABASE_URL;
  if (!url) return undefined;

  const configured = processEnv.DB_CONNECTION_LIMIT?.trim();
  const limit = configured
    ? parseInt(configured, 10)
    : processEnv.NODE_ENV === 'production'
      ? DEFAULT_PRODUCTION_CONNECTION_LIMIT
      : undefined;

  if (limit === undefined || !Number.isInteger(limit) || limit < 1) return undefined;
  if (/[?&]connection_limit=/.test(url)) return url;

  return `${url}${url.includes('?') ? '&' : '?'}connection_limit=${limit}`;
}

/** The plain client, with no row-level-security scoping. Only for code that sets the scope itself. */
export function getBasePrismaClient(): PrismaClient {
  if (!baseInstance) {
    const datasourceUrl = resolveDatabaseUrl();
    const client = new PrismaClient({
      ...(datasourceUrl ? { datasourceUrl } : {}),
      // Events, not Prisma's own stdout: its text quotes the query and can hold values.
      log: [
        { emit: 'event', level: 'error' },
        { emit: 'event', level: 'warn' },
      ],
    });
    const quiet = (level: 'error' | 'warn') => (e: { target: string }) =>
      console.error(JSON.stringify({ level, event: 'prisma', target: e.target }));
    client.$on('error', quiet('error'));
    client.$on('warn', quiet('warn'));
    baseInstance = client;
  }
  return baseInstance;
}

/**
 * The client every repository uses. Each model query runs in a short transaction that first tells
 * Postgres the current patient (or "system"), so the row-level security policies apply to it
 * (Phase 6 task 3). Interactive transactions use runTransaction, which sets the scope once.
 */
export function getPrismaClient(): PrismaClient {
  if (!prismaInstance) {
    prismaInstance = withRowLevelSecurity(getBasePrismaClient());
  }
  return prismaInstance;
}

/**
 * Phase 12 audit: every audit row written inside a patient scope carries the acting profile, so no call site passes it by
 * hand. The actor (`userId`) is already the verified token's user. An id set by the caller wins.
 */
function withActingProfile(model: string | undefined, operation: string, args: any): any {
  if (model !== 'AuditEvent' || (operation !== 'create' && operation !== 'createMany')) return args;
  const patientProfileId = currentPatientContext()?.patientProfileId;
  if (!patientProfileId || !args?.data) return args;
  const stamp = (row: Record<string, unknown>) => (row.patientProfileId === undefined ? { ...row, patientProfileId } : row);
  return { ...args, data: Array.isArray(args.data) ? args.data.map(stamp) : stamp(args.data) };
}

/**
 * Private conditions (Phase 12 B4). While an adult manager the owner has not shared them with is acting, every query on a
 * condition, or on a row that belongs to one (its wordings, record and medicine links, history), is narrowed to the
 * conditions that are not private. A private condition is then simply not there: a read finds nothing (404), a write
 * touches nothing. Creating or making one private is refused outright. The rule sits here, below every route, so a new
 * route cannot forget it.
 */
const CONDITION_CHILDREN = new Set(['ConditionWording', 'ConditionRecordLink', 'ConditionCourseLink', 'ConditionHistory']);
const UNIQUE_OPS = new Set(['findUnique', 'findUniqueOrThrow', 'update', 'delete']);
const NARROWED = new Set([...UNIQUE_OPS, 'findMany', 'findFirst', 'findFirstOrThrow', 'count', 'aggregate', 'groupBy', 'updateMany', 'deleteMany']);
export class PrivateConditionsHidden extends Error {
  constructor() {
    super('Private conditions are not shared with this manager');
  }
}
function withPrivacy(model: string | undefined, operation: string, args: any): any {
  if (!currentPatientContext()?.hidePrivateConditions || !model) return args;
  const isCondition = model === 'Condition';
  if (!isCondition && !CONDITION_CHILDREN.has(model)) return args;
  if (isCondition && (operation === 'create' || operation === 'createMany' || operation === 'upsert')) {
    const rows: any[] = operation === 'createMany' ? (Array.isArray(args?.data) ? args.data : [args?.data]) : operation === 'upsert' ? [args?.create, args?.update] : [args?.data];
    if (rows.some((r) => r && r.isPrivate === true)) throw new PrivateConditionsHidden();
    return args;
  }
  if (!NARROWED.has(operation)) return args;
  if (isCondition && (operation === 'update' || operation === 'updateMany') && args?.data?.isPrivate === true) throw new PrivateConditionsHidden();
  const narrow = isCondition ? { isPrivate: false } : { condition: { isPrivate: false } };
  // A unique lookup keeps its shape (Prisma allows extra filters beside the unique key); everything else is ANDed.
  const where = UNIQUE_OPS.has(operation) ? { ...(args?.where ?? {}), ...narrow } : args?.where ? { AND: [args.where, narrow] } : narrow;
  return { ...args, where };
}

export function withRowLevelSecurity(base: PrismaClient): PrismaClient {
  const scoped = base.$extends({
    query: {
      $allModels: {
        async $allOperations({ model, operation, args, query }) {
          const scopedArgs = (): any => withPrivacy(model, operation, withActingProfile(model, operation, args));
          const context = currentPatientContext();
          if (context?.inTransaction) return query(scopedArgs());
          // T7-04: inside inOneScope the scope is already set on an open transaction, so the query goes there.
          if (context?.held?.base === base && model) {
            const delegate = (context.held.tx as any)[model.charAt(0).toLowerCase() + model.slice(1)];
            return delegate[operation](scopedArgs());
          }
          const { patientId, userId, bypass } = rlsSettings();
          const [, result] = await base.$transaction([
            base.$executeRaw`SELECT app_set_scope(${patientId}, ${userId}, ${bypass})`,
            query(scopedArgs()),
          ]);
          return result;
        },
      },
    },
  }) as unknown as PrismaClient;
  rlsClients.set(scoped, base);
  return scoped;
}

/**
 * Interactive transaction that sets the row-level-security scope first. Use it instead of
 * prisma.$transaction(async (tx) => ...) everywhere: the per-query wrapper can't join an open
 * transaction. Test doubles without RLS just run the transaction.
 */
export async function runTransaction<T>(prisma: PrismaClient, fn: (tx: Prisma.TransactionClient) => Promise<T>): Promise<T> {
  const { patientId, userId, bypass } = rlsSettings();
  const base = rlsClients.get(prisma);
  const scoped = base !== undefined;
  // Inside inOneScope: join its transaction. A second one would need a second connection while this one is held.
  const held = currentPatientContext()?.held;
  if (held && held.base === base) return runInTransactionScope(() => fn(held.tx as Prisma.TransactionClient));
  return runInTransactionScope(() =>
    prisma.$transaction(async (tx: Prisma.TransactionClient) => {
      if (scoped) {
        await tx.$executeRaw`SELECT app_set_scope(${patientId}, ${userId}, ${bypass})`;
      }
      return fn(tx);
    }),
  );
}

/**
 * T7-04: sets the scope once for a group of queries. Every model query `fn` makes (through any repository built on this
 * client) runs in one transaction, as BEGIN, app_set_scope, the queries, COMMIT, instead of four statements each. The
 * scope is transaction-local, so it is gone when the connection returns to the pool.
 *
 * Use it for short groups of database work only: the connection is held until `fn` ends, the queries run one at a time,
 * and `fn` must not catch a failed query and carry on (Postgres has aborted the transaction by then). Do not change scope
 * inside it (runAsSystem from a patient scope): that takes a second connection while this one is held.
 */
export async function inOneScope<T>(prisma: PrismaClient, fn: () => Promise<T>): Promise<T> {
  const base = rlsClients.get(prisma);
  const context = currentPatientContext();
  // Test doubles without RLS, and code already inside a transaction, just run.
  if (!base || context?.inTransaction || context?.held) return fn();
  const { patientId, userId, bypass } = rlsSettings();
  return base.$transaction(
    async (tx) => {
      await tx.$executeRaw`SELECT app_set_scope(${patientId}, ${userId}, ${bypass})`;
      return runWithHeldScope({ base, tx }, async () => await fn());
    },
    { maxWait: 5_000, timeout: 10_000 },
  );
}

export async function checkDatabaseHealth(): Promise<{ isConnected: boolean; error?: string }> {
  try {
    const client = getPrismaClient();
    await client.$queryRaw`SELECT 1`;
    return { isConnected: true };
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : 'Database connection failed';
    return { isConnected: false, error: msg };
  }
}
