import { z } from 'zod';
import dotenv from 'dotenv';
import { vertexViolations } from './vertex-check.js';
import { RESERVED_TEST_NUMBER, parseTestNumberRange } from './test-number-range.js';
import { reviewerViolations } from '../modules/phone-auth/reviewer.js';

dotenv.config();

const semver = z.string().regex(/^\d+\.\d+\.\d+$/, 'must be a semantic version like 1.2.3');

const COUNTRY_LIST = /^\s*([A-Za-z]{2}\s*(,\s*[A-Za-z]{2}\s*)*)?$/;
const countryList = (value: string | undefined): string[] =>
  (value ?? '').split(',').map((c) => c.trim().toUpperCase()).filter(Boolean);

export const envSchema = z.object({
  PORT: z.string().default('4000').transform((val) => parseInt(val, 10)),
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  API_PREFIX: z.string().default('/api/v1'),
  DATABASE_URL: z.string().default('postgresql://healthuser:healthpassword@localhost:5433/myhealthapp_dev?schema=public'),
  AUTH_PROVIDER: z.enum(['mock', 'node-internal']).default(
    process.env.NODE_ENV === 'production' ? 'node-internal' : 'mock'
  ),
  JWT_SECRET: z.string().min(16).default('dev-insecure-jwt-secret-replace-in-production-min-32-chars-long'),
  JWT_EXPIRES_IN: z.string().default('15m'),
  /** EG-11: one extra browser origin allowed on the public web account-deletion routes (a dev copy of the page). The website's own origins are fixed in code. */
  WEB_DELETION_DEV_ORIGIN: z.string().url().optional(),
  CLIENT_URL: z.string().default('http://localhost:8081'),
  GEMINI_API_KEY: z.string().optional(),
  AI_EXTRACTION_PROVIDER: z.string().default('auto'),
  /** Which service reads documents: 'gemini' (Gemini API) or 'vertex' (Vertex AI, Mumbai). Default gemini. */
  AI_PROVIDER: z.enum(['gemini', 'vertex']).default('gemini'),
  VERTEX_PROJECT_ID: z.string().optional(),
  VERTEX_LOCATION: z.string().default('asia-south1'),
  /** Service-account key JSON for Vertex. A secret: never logged. */
  VERTEX_SERVICE_ACCOUNT_JSON: z.string().optional(),
  /** Set when the API sits behind the CloudFront + WAF edge: requests without the matching x-origin-verify header get 404. Secret. */
  ORIGIN_VERIFY_SECRET: z.string().optional(),
  EDGE_ENABLED: z.string().default('false').transform((v) => v === 'true'),
  /** T6-03: email sign-up and login. Unset means on everywhere except prod; prod refuses "true" at startup. */
  EMAIL_AUTH_ENABLED: z.string().optional().transform((v) => (v === undefined || v.trim() === '' ? undefined : v.trim() === 'true')),
  /**
   * The header that carries the client's address for per-IP limits, set (and overwritten) by the infrastructure:
   * 'x-client-ip' by API Gateway (no edge), 'x-viewer-ip' or 'cloudfront-viewer-address' by CloudFront (edge on; trusted
   * only because the origin lock proves the request came from CloudFront). Required when DEPLOYMENT_ENV is prod.
   * An API Gateway HTTP API never passes X-Forwarded-For on, so without this every caller shares the gateway's address.
   */
  CLIENT_IP_HEADER: z
    .enum(['', 'x-client-ip', 'x-viewer-ip', 'cloudfront-viewer-address'])
    .optional()
    .transform((v) => v || undefined),
  /** Used only when CLIENT_IP_HEADER is unset (local, tests): proxies in front of the app that append to X-Forwarded-For. */
  TRUST_PROXY_HOPS: z.coerce.number().int().min(0).max(5).default(1),
  AI_PROVIDER_APPROVED: z.string().default('false').transform((v) => v === 'true'),
  // 'inline' runs extraction inside the API process (local and tests). 'sqs' hands it to the separate worker.
  EXTRACTION_MODE: z.enum(['inline', 'sqs']).default('inline'),
  EXTRACTION_JOBS_QUEUE_URL: z.string().optional(),
  EXTRACTION_RESULTS_QUEUE_URL: z.string().optional(),
  // Plan v2 Phase 10 D16: 'inline' builds data exports inside the API process (local, tests, dev); 'sqs' queues them.
  EXPORT_MODE: z.enum(['inline', 'sqs']).default('inline'),
  EXPORTS_QUEUE_URL: z.string().optional(),
  // Per-process Prisma pool size. Production defaults to 5 (see getPrismaClient); unset elsewhere.
  DB_CONNECTION_LIMIT: z
    .string()
    .optional()
    .transform((v) => (v === undefined || v.trim() === '' ? undefined : parseInt(v, 10)))
    .refine((v) => v === undefined || (Number.isInteger(v) && v >= 1 && v <= 50), {
      message: 'DB_CONNECTION_LIMIT must be an integer between 1 and 50',
    }),
  // Public app-status (force update / maintenance). Defaults never block anyone.
  APP_MIN_VERSION: semver.default('0.0.0'),
  APP_LATEST_VERSION: semver.default('0.0.0'),
  // Only the exact strings "true" or "false" are accepted; anything else fails startup (message names no value).
  APP_MAINTENANCE: z
    .string()
    .default('false')
    .refine((v) => v === 'true' || v === 'false', { message: 'APP_MAINTENANCE must be "true" or "false"' })
    .transform((v) => v === 'true'),
  APP_MAINTENANCE_MESSAGE: z.string().max(280).optional(),
  // Phase 12: profiles managed by another user. Both switches default off; only "true" or "false" are accepted.
  // Off: the access guard ignores grants (only the caller's own profile can be named), so every account acts as today.
  FAMILY_PROFILES_ENABLED: z
    .string()
    .default('false')
    .refine((v) => v === 'true' || v === 'false', { message: 'FAMILY_PROFILES_ENABLED must be "true" or "false"' })
    .transform((v) => v === 'true'),
  // Read by the family flows (B2): only new child profiles are blocked when off; existing children stay reachable.
  FAMILY_CHILD_PROFILES_ENABLED: z
    .string()
    .default('false')
    .refine((v) => v === 'true' || v === 'false', { message: 'FAMILY_CHILD_PROFILES_ENABLED must be "true" or "false"' })
    .transform((v) => v === 'true'),
  // Optional link added to the invite texts the app shares (no SMS is sent by the server).
  FAMILY_INVITE_URL: z.string().url().optional(),
  // From this app version a patient route without X-Profile-Id answers 400 PROFILE_REQUIRED. Unset: never required.
  FAMILY_APP_VERSION: semver.optional(),
  // Which copy of the backend this is. dev and prod share one AWS account; validateProductionConfig
  // refuses a dev deployment wired to prod data or the reverse. Unset means prod in production, local elsewhere.
  DEPLOYMENT_ENV: z.enum(['local', 'dev', 'prod']).optional(),
  // T14-02: writes (POST, PUT, PATCH, DELETE) one signed-in account may send in a minute, counted on each API task.
  // Dose recording has its own, larger count, as a phone sends everything it queued offline in one go.
  WRITE_LIMIT_PER_MINUTE: z.coerce.number().int().min(30).max(100_000).default(120),
  DOSE_WRITE_LIMIT_PER_MINUTE: z.coerce.number().int().min(60).max(100_000).default(600),
  // EG-09: days audit rows are kept after the account they are about is purged. At least 30, so a typo can't erase them at once.
  AUDIT_RETENTION_DAYS: z.coerce.number().int().min(30).max(3650).default(365),

  // --- Phone sign-in with WhatsApp codes (Phase 5) ---
  // 'meta' sends through the Meta Cloud API; 'memory' keeps codes in-process (local and tests only);
  // 'disabled' answers the code routes with 503 OTP_UNAVAILABLE. Production defaults to disabled.
  WHATSAPP_SENDER: z.enum(['disabled', 'memory', 'meta']).default(
    process.env.NODE_ENV === 'production' ? 'disabled' : 'memory'
  ),
  // Key for every keyed hash (codes, numbers, install ids, IPs, recovery codes). Required in production
  // unless the sender is disabled.
  OTP_HMAC_SECRET: z.string().default('dev-insecure-otp-hmac-secret-replace-in-production'),
  META_WHATSAPP_TOKEN: z.string().optional(),
  META_WHATSAPP_PHONE_NUMBER_ID: z.string().optional(),
  META_WHATSAPP_TEMPLATE_NAME: z.string().optional(),
  /** EG-03: an approved WhatsApp template with no variables, for "your deactivated account will be removed". Optional: without it nothing is purged for exceeding the hold. */
  META_WHATSAPP_NOTICE_TEMPLATE_NAME: z.string().optional(),
  /** An approved WhatsApp template with no variables: "your recovery code or number changed; if it wasn't you, contact support". Optional: unset, the alert is skipped. */
  META_WHATSAPP_SECURITY_ALERT_TEMPLATE_NAME: z.string().optional(),
  META_WHATSAPP_TEMPLATE_LANGUAGE: z.string().default('en'),
  META_GRAPH_API_VERSION: z.string().regex(/^v\d+\.\d+$/).default('v23.0'),
  // Checks the X-Hub-Signature-256 header on webhook calls, and the verify token on Meta's setup call.
  META_APP_SECRET: z.string().optional(),
  META_WEBHOOK_VERIFY_TOKEN: z.string().optional(),
  // Codes sent across the whole service per UTC day; above it, requests get 429 DAILY_LIMIT.
  OTP_DAILY_CAP: z.string().default('2000').transform((v) => parseInt(v, 10)).refine((v) => Number.isInteger(v) && v > 0, {
    message: 'OTP_DAILY_CAP must be a positive integer',
  }),
  // Phone sign-in v1.2: countries whose numbers may sign in (ISO codes, comma-separated). India at least.
  OTP_ALLOWED_COUNTRIES: z.string().regex(COUNTRY_LIST, 'Use comma-separated ISO country codes, like IN,GB').default('IN'),
  // SMS backup: the per-country switch (default off everywhere), the provider settings and the daily cap.
  // SMS_PROVIDER names the provider (owner task O1); 'memory' is local and tests only.
  SMS_ENABLED_COUNTRIES: z.string().regex(COUNTRY_LIST, 'Use comma-separated ISO country codes, like IN,GB').default(''),
  SMS_PROVIDER: z.string().trim().min(1).default(process.env.NODE_ENV === 'production' ? 'disabled' : 'memory'),
  SMS_SENDER_ID: z.string().optional(),
  SMS_DLT_ENTITY_ID: z.string().optional(),
  SMS_DLT_TEMPLATE_ID: z.string().optional(),
  SMS_PROVIDER_API_KEY: z.string().optional(),
  SMS_PROVIDER_API_SECRET: z.string().optional(),
  SMS_DAILY_CAP: z.string().default('500').transform((v) => parseInt(v, 10)).refine((v) => Number.isInteger(v) && v > 0, {
    message: 'SMS_DAILY_CAP must be a positive integer',
  }),
  // Local and test only (refused in production): numbers in OTP_TEST_NUMBERS (comma-separated E.164)
  // get OTP_FIXED_CODE and nothing is sent.
  // Phase 8 D9: the Expo push access token. Unset means server push is off (the bell item is still made). Not required in production yet.
  EXPO_ACCESS_TOKEN: z.string().optional(),
  OTP_FIXED_CODE: z.string().regex(/^\d{6}$/).optional(),
  OTP_TEST_NUMBERS: z.string().optional(),
  // Dev only, like OTP_TEST_NUMBERS: "<from>-<to>" in E.164 inside +91 99999 0xxxx, for example "+919999900000-+919999909999".
  OTP_TEST_NUMBER_RANGE: z.string().optional(),
  // Store review sign-in, on only when all three are set and the date is ahead. REVIEWER_CODE_HASH is a secret: the keyed
  // hash of the 6-digit code (`npm run reviewer:hash`), never the code. See src/modules/phone-auth/reviewer.ts.
  REVIEWER_NUMBER: z.string().optional(),
  REVIEWER_CODE_HASH: z.string().optional(),
  REVIEWER_ACCESS_UNTIL: z.string().optional(),
}).superRefine((cfg, ctx) => {
  const allowed = countryList(cfg.OTP_ALLOWED_COUNTRIES);
  if (countryList(cfg.SMS_ENABLED_COUNTRIES).some((c) => !allowed.includes(c))) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['SMS_ENABLED_COUNTRIES'],
      message: 'SMS_ENABLED_COUNTRIES must only list countries in OTP_ALLOWED_COUNTRIES',
    });
  }
  const a = cfg.APP_MIN_VERSION.split('.').map(Number);
  const b = cfg.APP_LATEST_VERSION.split('.').map(Number);
  for (let i = 0; i < 3; i++) {
    const x = a[i] ?? 0;
    const y = b[i] ?? 0;
    if (x !== y) {
      if (x > y) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['APP_MIN_VERSION'],
          message: 'APP_MIN_VERSION must not be greater than APP_LATEST_VERSION',
        });
      }
      return;
    }
  }
}).transform((cfg) => {
  const deploymentEnv = cfg.DEPLOYMENT_ENV ?? (cfg.NODE_ENV === 'production' ? ('prod' as const) : ('local' as const));
  return {
    ...cfg,
    DEPLOYMENT_ENV: deploymentEnv,
    EMAIL_AUTH_ENABLED: cfg.EMAIL_AUTH_ENABLED ?? deploymentEnv !== 'prod',
  };
});

const parsed = envSchema.safeParse(process.env);

if (!parsed.success) {
  // Safe console error without PHI
  console.error('Invalid environment variables:', parsed.error.format());
  process.exit(1);
}

export const env = parsed.data;

/** Variables only an AWS task or deployment sets. Present with a non-production NODE_ENV, startup is refused. */
const CLOUD_MARKERS = ['ECS_CONTAINER_METADATA_URI_V4', 'ECS_CONTAINER_METADATA_URI', 'AWS_EXECUTION_ENV'];

const LOCAL_ENDPOINT_PATTERN = /(localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1\])/i;

/**
 * Validates that production environments fail closed if insecure defaults or mock providers are configured.
 * Does NOT print secret values or connection strings in error messages.
 */
// The block set aside for dev test numbers: +91 99999 0xxxx (E.164 +91999990xxxx). It is NOT reserved by the telephone
// numbering plan: ordinary Indian mobile numbers can exist here, and the numbers are public in this repo. They are only
// ever used with synthetic accounts on dev, and nothing is sent to them. Anything outside this block is refused even on dev.

// True when the database schema is dev and the bucket is the dev bucket (or memory storage).
// Mirrors the dev branch of check 9 in validateProductionConfig.
function onDevData(databaseUrl: string | undefined, storageProvider: string | undefined, storageBucket: string | undefined): boolean {
  let schema = 'public';
  try {
    schema = new URL(databaseUrl ?? '').searchParams.get('schema') ?? 'public';
  } catch {
    return false;
  }
  const devBucket = /(^|-)dev(-|$)/.test(storageBucket ?? '');
  return schema === 'dev' && (storageProvider === 'memory' || devBucket);
}

export function validateProductionConfig(
  config: typeof env = env,
  processEnv: Record<string, string | undefined> = process.env,
): void {
  // H2 (December 2026 review): a task that runs in AWS (ECS metadata, a DEPLOYMENT_ENV or a Lambda/ECS execution
  // environment) is production whatever NODE_ENV says. A missing or wrong NODE_ENV there used to skip every check below
  // and silently run the mock sign-in adapter. It now refuses to start.
  const inCloud =
    CLOUD_MARKERS.some((name) => Boolean(processEnv[name]?.trim())) || ['dev', 'prod'].includes(processEnv.DEPLOYMENT_ENV?.trim() ?? '');
  if (config.NODE_ENV !== 'production') {
    if (inCloud) {
      throw new Error(
        '[FATAL] Production startup refused due to security configuration violations:\n  - NODE_ENV must be "production" when running in AWS (an ECS or DEPLOYMENT_ENV marker is set).',
      );
    }
    return;
  }

  const violations: string[] = [];

  // 1. Production signs users in only through the real adapter. Every other provider (mock, or any value added later)
  // is refused, so the check fails closed instead of naming the one bad value.
  if (config.AUTH_PROVIDER !== 'node-internal') {
    violations.push('AUTH_PROVIDER must be "node-internal" in production. Mock or any other provider is refused.');
  }

  // 2. Refuse development-only secrets
  if (
    !config.JWT_SECRET ||
    config.JWT_SECRET.length < 32 ||
    config.JWT_SECRET.includes('dev-insecure') ||
    config.JWT_SECRET.includes('replace-in-production')
  ) {
    violations.push('JWT_SECRET must be at least 32 characters and cannot use development default placeholders.');
  }

  // 3. Refuse development-only database credentials / localhost in production
  if (
    !config.DATABASE_URL ||
    config.DATABASE_URL.includes('healthpassword') ||
    /@(localhost|127\.0\.0\.1)[:/]/.test(config.DATABASE_URL)
  ) {
    violations.push('DATABASE_URL cannot use default development credentials or local development host in production.');
  }

  // 4. Validate storage configuration
  const storageProvider = processEnv.STORAGE_PROVIDER;
  const storageEndpoint = processEnv.STORAGE_ENDPOINT?.trim();
  const storageBucket = processEnv.STORAGE_BUCKET;
  const storageAccessKey = processEnv.STORAGE_ACCESS_KEY?.trim();
  const storageSecretKey = processEnv.STORAGE_SECRET_KEY?.trim();

  if (storageProvider === 'memory') {
    if (processEnv.ALLOW_EPHEMERAL_STORAGE !== 'true') {
      violations.push('STORAGE_PROVIDER cannot be set to "memory" in production. Persistent S3-compatible storage is required (or set ALLOW_EPHEMERAL_STORAGE=true for beta testing).');
    }
  } else {
    if (!storageBucket || storageBucket.trim() === '') {
      violations.push('STORAGE_BUCKET is required in production when using S3 storage.');
    }

    // The endpoint is optional: unset means real AWS S3 reached through the task role.
    // When it is set (a non-AWS S3-compatible store), it must be a remote https URL.
    if (storageEndpoint) {
      if (LOCAL_ENDPOINT_PATTERN.test(storageEndpoint) || !storageEndpoint.startsWith('https://')) {
        violations.push('STORAGE_ENDPOINT must be a remote https URL in production; local or plain-http endpoints are refused.');
      }
    }

    const hasAccessKey = Boolean(storageAccessKey);
    const hasSecretKey = Boolean(storageSecretKey);
    if (hasAccessKey !== hasSecretKey) {
      violations.push('STORAGE_ACCESS_KEY and STORAGE_SECRET_KEY must be set together, or both left unset to use the task role.');
    }
    if (storageAccessKey === 'minioadmin' || storageSecretKey === 'minioadminpassword') {
      violations.push('Storage credentials cannot use default development credentials in production.');
    }
    if (storageEndpoint && !(hasAccessKey && hasSecretKey)) {
      violations.push('Storage credentials are required in production when STORAGE_ENDPOINT is set.');
    }
  }

  // 5. AI provider approval check
  if (config.AI_EXTRACTION_PROVIDER === 'gemini' && !config.AI_PROVIDER_APPROVED) {
    violations.push('AI_PROVIDER_APPROVED must be true when using Gemini as extraction provider in production. Set to true only after verifying BAA/DPA/zero-training terms with provider.');
  }

  // 5b. Vertex AI reading needs its project, credentials and the Mumbai region
  if (config.AI_PROVIDER === 'vertex') {
    violations.push(...vertexViolations(config.VERTEX_PROJECT_ID, config.VERTEX_LOCATION, config.VERTEX_SERVICE_ACCOUNT_JSON));
  }

  // 5c. The edge lock cannot be switched on without its secret
  if (config.EDGE_ENABLED && !config.ORIGIN_VERIFY_SECRET?.trim()) {
    violations.push('ORIGIN_VERIFY_SECRET is required when EDGE_ENABLED is true.');
  }

  // 5e. Per-IP limits need the real client address. Behind the gateway the socket address is shared by every user.
  if (config.DEPLOYMENT_ENV === 'prod' && !config.CLIENT_IP_HEADER) {
    violations.push('CLIENT_IP_HEADER is required when DEPLOYMENT_ENV is prod.');
  }
  // With the edge on, API Gateway's caller is CloudFront, so x-client-ip would again be shared between users.
  if (config.EDGE_ENABLED && config.CLIENT_IP_HEADER === 'x-client-ip') {
    violations.push('CLIENT_IP_HEADER must be "x-viewer-ip" or "cloudfront-viewer-address" when EDGE_ENABLED is true.');
  }
  // A CloudFront header can be typed by any caller unless the origin lock proves the request came through CloudFront.
  if (
    (config.CLIENT_IP_HEADER === 'x-viewer-ip' || config.CLIENT_IP_HEADER === 'cloudfront-viewer-address') &&
    !config.ORIGIN_VERIFY_SECRET?.trim()
  ) {
    violations.push('CLIENT_IP_HEADER names a CloudFront header, so ORIGIN_VERIFY_SECRET is required.');
  }

  // 5d. T6-03: email sign-in is not a production flow. Phone and WhatsApp code only.
  if (config.EMAIL_AUTH_ENABLED === true && (config.DEPLOYMENT_ENV ?? 'prod') === 'prod') {
    violations.push('EMAIL_AUTH_ENABLED must not be true when DEPLOYMENT_ENV is prod. Production signs in by phone only.');
  }

  // 8. Queue-backed extraction needs both queue URLs, and they must be real AWS queues
  if (config.EXTRACTION_MODE === 'sqs') {
    for (const [name, value] of [
      ['EXTRACTION_JOBS_QUEUE_URL', config.EXTRACTION_JOBS_QUEUE_URL],
      ['EXTRACTION_RESULTS_QUEUE_URL', config.EXTRACTION_RESULTS_QUEUE_URL],
    ] as const) {
      if (!value || !/^https:\/\/sqs\.[a-z0-9-]+\.amazonaws\.com\//.test(value)) {
        violations.push(`${name} must be an https Amazon SQS queue URL when EXTRACTION_MODE is "sqs".`);
      }
    }
  }

  // 8b. Phase 10 D16: queued data exports need a real AWS queue.
  if (config.EXPORT_MODE === 'sqs' && (!config.EXPORTS_QUEUE_URL || !/^https:\/\/sqs\.[a-z0-9-]+\.amazonaws\.com\//.test(config.EXPORTS_QUEUE_URL))) {
    violations.push('EXPORTS_QUEUE_URL must be an https Amazon SQS queue URL when EXPORT_MODE is "sqs".');
  }

  // 10. Phone sign-in: no fakes in production, and a real sender needs its settings.
  const whatsappSender = config.WHATSAPP_SENDER ?? 'disabled';
  if (whatsappSender === 'memory') {
    violations.push('WHATSAPP_SENDER cannot be "memory" in production. Use "meta", or "disabled" until Meta approval.');
  }
  // Test numbers and the fixed code are allowed only on the dev deployment: DEPLOYMENT_ENV exactly "dev"
  // AND the dev data checks pass. prod, unset (which defaults to prod) or any other value refuses both.
  const hasFixedCode = config.OTP_FIXED_CODE !== undefined && config.OTP_FIXED_CODE !== '';
  const hasTestNumbers = config.OTP_TEST_NUMBERS !== undefined && config.OTP_TEST_NUMBERS.trim() !== '';
  const devTestNumbersAllowed =
    config.DEPLOYMENT_ENV === 'dev' && onDevData(config.DATABASE_URL, storageProvider, storageBucket);
  if (hasFixedCode && !devTestNumbersAllowed) {
    violations.push('OTP_FIXED_CODE must not be set in production. It is allowed only when DEPLOYMENT_ENV is "dev" and DATABASE_URL and STORAGE_BUCKET point at dev data.');
  }
  if (hasTestNumbers) {
    if (!devTestNumbersAllowed) {
      violations.push('OTP_TEST_NUMBERS must not be set in production. It is allowed only when DEPLOYMENT_ENV is "dev" and DATABASE_URL and STORAGE_BUCKET point at dev data.');
    } else if (!config.OTP_TEST_NUMBERS!.split(',').map((n) => n.trim()).filter(Boolean).every((n) => RESERVED_TEST_NUMBER.test(n))) {
      violations.push('OTP_TEST_NUMBERS may only list numbers in the reserved fictional range +91 99999 0xxxx.');
    }
  }
  const hasTestRange = config.OTP_TEST_NUMBER_RANGE !== undefined && config.OTP_TEST_NUMBER_RANGE.trim() !== '';
  if (hasTestRange) {
    if (!devTestNumbersAllowed) {
      violations.push('OTP_TEST_NUMBER_RANGE must not be set in production. It is allowed only when DEPLOYMENT_ENV is "dev" and DATABASE_URL and STORAGE_BUCKET point at dev data.');
    } else if (!parseTestNumberRange(config.OTP_TEST_NUMBER_RANGE)) {
      violations.push('OTP_TEST_NUMBER_RANGE must be "<from>-<to>" in E.164, both inside the reserved fictional range +91 99999 0xxxx, from not above to.');
    }
  }
  if (whatsappSender !== 'disabled') {
    if (
      !config.OTP_HMAC_SECRET ||
      config.OTP_HMAC_SECRET.length < 32 ||
      config.OTP_HMAC_SECRET.includes('dev-insecure') ||
      config.OTP_HMAC_SECRET.includes('REPLACE_ME')
    ) {
      violations.push('OTP_HMAC_SECRET must be at least 32 random characters in production.');
    }
    if (config.OTP_HMAC_SECRET === config.JWT_SECRET) {
      violations.push('OTP_HMAC_SECRET must differ from JWT_SECRET.');
    }
  }
  // SMS backup (phone sign-in v1.2): off unless a country is switched on; then it needs a real provider.
  const smsProvider = (config.SMS_PROVIDER ?? 'disabled').trim() || 'disabled';
  const smsCountries = countryList(config.SMS_ENABLED_COUNTRIES);
  if (smsProvider === 'memory') {
    violations.push('SMS_PROVIDER cannot be "memory" in production. Use the real provider, or "disabled" while SMS is off.');
  }
  if (smsCountries.length > 0) {
    if (smsProvider === 'disabled') {
      violations.push('SMS_ENABLED_COUNTRIES switches SMS on, but SMS_PROVIDER is "disabled".');
    }
    if (whatsappSender === 'disabled') {
      violations.push('SMS_ENABLED_COUNTRIES needs WHATSAPP_SENDER: SMS is only offered after WhatsApp was tried.');
    }
    const allowedCountries = countryList(config.OTP_ALLOWED_COUNTRIES ?? 'IN');
    if (smsCountries.some((c) => !allowedCountries.includes(c))) {
      violations.push('SMS_ENABLED_COUNTRIES must only list countries in OTP_ALLOWED_COUNTRIES.');
    }
    const needed: Array<[string, string | undefined]> = [
      ['SMS_SENDER_ID', config.SMS_SENDER_ID],
      ['SMS_PROVIDER_API_KEY', config.SMS_PROVIDER_API_KEY],
      ['SMS_PROVIDER_API_SECRET', config.SMS_PROVIDER_API_SECRET],
    ];
    if (smsCountries.includes('IN')) {
      needed.push(['SMS_DLT_ENTITY_ID', config.SMS_DLT_ENTITY_ID], ['SMS_DLT_TEMPLATE_ID', config.SMS_DLT_TEMPLATE_ID]);
    }
    for (const [name, value] of needed) {
      if (!value || value.trim() === '' || value.includes('REPLACE_ME')) {
        violations.push(`${name} must be set when SMS is switched on in production.`);
      }
    }
    if (!config.OTP_HMAC_SECRET || config.OTP_HMAC_SECRET.length < 32 || config.OTP_HMAC_SECRET.includes('dev-insecure')) {
      violations.push('OTP_HMAC_SECRET must be at least 32 random characters in production.');
    }
  }
  if (whatsappSender === 'meta') {
    for (const [name, value] of [
      ['META_WHATSAPP_TOKEN', config.META_WHATSAPP_TOKEN],
      ['META_WHATSAPP_PHONE_NUMBER_ID', config.META_WHATSAPP_PHONE_NUMBER_ID],
      ['META_WHATSAPP_TEMPLATE_NAME', config.META_WHATSAPP_TEMPLATE_NAME],
      ['META_APP_SECRET', config.META_APP_SECRET],
      ['META_WEBHOOK_VERIFY_TOKEN', config.META_WEBHOOK_VERIFY_TOKEN],
    ] as const) {
      if (!value || value.trim() === '' || value.includes('REPLACE_ME')) {
        violations.push(`${name} must be set when WHATSAPP_SENDER is "meta".`);
      }
    }
  }

  violations.push(...reviewerViolations(config, processEnv));

  // The security alert template is optional, but a value that is set must be a real name (not blank or a placeholder), and
  // only means something with the Meta sender.
  const alertTemplate = config.META_WHATSAPP_SECURITY_ALERT_TEMPLATE_NAME;
  if (alertTemplate !== undefined) {
    if (alertTemplate.trim() === '' || alertTemplate.includes('REPLACE_ME')) {
      violations.push('META_WHATSAPP_SECURITY_ALERT_TEMPLATE_NAME must be a template name, or left unset.');
    } else if (whatsappSender !== 'meta') {
      violations.push('META_WHATSAPP_SECURITY_ALERT_TEMPLATE_NAME needs WHATSAPP_SENDER "meta".');
    }
  }

  // L4 (December 2026 review): CORS reflects any origin when CLIENT_URL is "*", with credentials. Never in production.
  if (config.CLIENT_URL?.trim() === '*') {
    violations.push('CLIENT_URL must be the real web origin in production, not "*".');
  }

  // 9. dev and prod share one AWS account: keep each deployment on its own data.
  //    prod uses schema=public and the prod bucket; dev uses schema=dev and a bucket named with "-dev-".
  const deployment = config.DEPLOYMENT_ENV ?? 'prod';
  if (deployment !== 'prod' && deployment !== 'dev') {
    violations.push('DEPLOYMENT_ENV must be "prod" or "dev" in production.');
  } else {
    let schema = 'public';
    try {
      schema = new URL(config.DATABASE_URL).searchParams.get('schema') ?? 'public';
    } catch {
      // An unparseable URL fails at connect time; the checks above already cover its content.
    }
    const devBucket = /(^|-)dev(-|$)/.test(storageBucket ?? '');
    if (deployment === 'prod' && (schema === 'dev' || devBucket)) {
      violations.push('DEPLOYMENT_ENV is prod but DATABASE_URL or STORAGE_BUCKET points at dev data.');
    }
    if (deployment === 'dev' && (schema !== 'dev' || (storageProvider !== 'memory' && !devBucket))) {
      violations.push('DEPLOYMENT_ENV is dev but DATABASE_URL is not schema=dev or STORAGE_BUCKET is not the dev bucket.');
    }
  }

  if (violations.length > 0) {
    // Print configuration variable names only - NEVER values, secrets, or patient data
    const message = `[FATAL] Production startup refused due to security configuration violations:\n${violations.map((v) => `  - ${v}`).join('\n')}`;
    throw new Error(message);
  }
}

/**
 * T6-14: the scheduled purge is not an HTTP server, so the edge lock (EDGE_ENABLED + ORIGIN_VERIFY_SECRET) means nothing
 * to it. It shares the API's settings, so it validates them with the edge check turned off; every other rule still applies.
 */
export function jobConfig(config: typeof env = env): typeof env {
  return { ...config, EDGE_ENABLED: false };
}

// Always run: it returns at once outside production, unless AWS markers are present with another NODE_ENV (H2).
validateProductionConfig(env);

