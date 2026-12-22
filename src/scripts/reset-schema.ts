/**
 * T6-01: the one-shot schema reset used by the deploy workflows. Replaces `DROP OWNED BY CURRENT_USER CASCADE`, which
 * removes everything the database login owns in EVERY schema and so could empty prod from a dev run (or dev from a
 * prod run) while the two share a database instance.
 *
 * It drops and recreates exactly one schema, named by the target, and nothing else:
 *   dev   needs DEPLOYMENT_ENV "dev", DATABASE_URL naming schema=dev, and a live current_schema() of "dev". Drops "dev".
 *   prod  needs DEPLOYMENT_ENV "prod", a DATABASE_URL on schema public (or none), a host that is not a "-dev" host,
 *         and a live current_schema() of "public". Drops "public". The prod workflow adds its own gates (PROD_LIVE and
 *         a typed confirmation) before this ever runs.
 * Anything else is refused with exit code 1 and nothing is executed. `prisma migrate deploy` follows in the same task.
 * Never prints the connection string.
 *
 *   node dist/scripts/reset-schema.js dev|prod
 */
import { PrismaClient } from '@prisma/client';

export type ResetTarget = 'dev' | 'prod';

export class SchemaResetRefused extends Error {
  constructor(reason: string) {
    super(`Schema reset refused: ${reason}`);
    this.name = 'SchemaResetRefused';
  }
}

export interface ResetInput {
  target: string | undefined;
  deploymentEnv: string | undefined;
  databaseUrl: string | undefined;
}

/** The schema this target may reset. */
export function schemaFor(target: ResetTarget): string {
  return target === 'dev' ? 'dev' : 'public';
}

/** The static checks. Pure, so every refusal can be tested without a database. Returns the schema to reset. */
export function assertSchemaResetAllowed(input: ResetInput): { target: ResetTarget; schema: string } {
  const target = input.target;
  if (target !== 'dev' && target !== 'prod') {
    throw new SchemaResetRefused('the target must be "dev" or "prod".');
  }
  if (input.deploymentEnv !== target) {
    throw new SchemaResetRefused(`DEPLOYMENT_ENV must be exactly "${target}".`);
  }
  if (!input.databaseUrl) throw new SchemaResetRefused('DATABASE_URL is not set.');
  let url: URL;
  try {
    url = new URL(input.databaseUrl);
  } catch {
    throw new SchemaResetRefused('DATABASE_URL is not a valid URL.');
  }
  if (url.protocol !== 'postgresql:' && url.protocol !== 'postgres:') {
    throw new SchemaResetRefused('DATABASE_URL is not PostgreSQL.');
  }
  const schema = url.searchParams.get('schema');
  const expected = schemaFor(target);
  if (target === 'dev' && schema !== expected) {
    throw new SchemaResetRefused('DATABASE_URL must name schema=dev.');
  }
  if (target === 'prod') {
    if (schema !== null && schema !== expected) throw new SchemaResetRefused('DATABASE_URL must be on schema public.');
    if (/(^|[-.])dev([-.]|$)/.test(url.hostname.toLowerCase())) throw new SchemaResetRefused('DATABASE_URL points at a dev host.');
  }
  return { target, schema: expected };
}

/** The statements that run, in order. The schema name comes from the two constants above, never from input. */
export function resetStatements(schema: string): string[] {
  if (schema !== 'dev' && schema !== 'public') throw new SchemaResetRefused('unknown schema.');
  return [`DROP SCHEMA IF EXISTS "${schema}" CASCADE`, `CREATE SCHEMA "${schema}"`];
}

export async function resetSchema(
  prisma: Pick<PrismaClient, '$queryRawUnsafe' | '$executeRawUnsafe'>,
  input: ResetInput,
): Promise<void> {
  const { schema } = assertSchemaResetAllowed(input);
  const rows = (await prisma.$queryRawUnsafe('SELECT current_schema() AS s')) as Array<{ s: string | null }>;
  if (rows[0]?.s !== schema) {
    throw new SchemaResetRefused(`the live connection is not on schema ${schema}.`);
  }
  for (const statement of resetStatements(schema)) {
    await prisma.$executeRawUnsafe(statement);
  }
}

async function main(): Promise<number> {
  const input: ResetInput = { target: process.argv[2], deploymentEnv: process.env.DEPLOYMENT_ENV, databaseUrl: process.env.DATABASE_URL };
  try {
    assertSchemaResetAllowed(input);
  } catch (err) {
    console.error((err as Error).message);
    return 1;
  }
  const prisma = new PrismaClient();
  try {
    await resetSchema(prisma, input);
    console.log(`Schema ${schemaFor(input.target as ResetTarget)} dropped and recreated.`);
    return 0;
  } catch (err) {
    console.error(err instanceof SchemaResetRefused ? err.message : 'Schema reset failed.');
    return 1;
  } finally {
    await prisma.$disconnect();
  }
}

if (process.argv[1] && /reset-schema\.(js|ts)$/.test(process.argv[1])) {
  main().then((code) => process.exit(code));
}
