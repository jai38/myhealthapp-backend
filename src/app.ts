import express, { Express, Request, Response } from 'express';
import { parseTestNumberRange } from './config/test-number-range.js';
import cors from 'cors';
import helmet from 'helmet';
import { env } from './config/env.js';
import { createWriteLimiter, type WriteLimits } from './middleware/write-limit.js';
import { createAuthMiddleware, createRequireCompletedAccount, type AccountStateLookup } from './middleware/auth.js';
import { isUuid } from './middleware/ids.js';
import { PrismaPatientAccessRepository, type PatientAccessRepository } from './modules/access/patient-access.js';
import {
  PrismaGrantRepository,
  enforceAccessLevel,
  ownerOnly,
  requireExportAccess,
  resolveActingProfile,
  type GrantRepository,
} from './modules/access/acting-profile.js';
import { PhoneAuthService } from './modules/phone-auth/phone-auth-service.js';
import { HealthProfileService, type IdentityFacts } from './modules/health-profile/service.js';
import {
  PrismaHealthProfileStore,
  type HealthProfileStore,
} from './modules/health-profile/store.js';
import { loadAllergyFacts } from './modules/health-profile/allergy-matcher.js';
import { createHealthProfileRouter } from './modules/health-profile/routes.js';
import { createImplantRouter, createEmergencyContactRouter } from './modules/health-profile/extra-routes.js';
import { ImplantService, PrismaImplantStore } from './modules/health-profile/implants.js';
import { ImplantSuggestionService } from './modules/health-profile/implant-suggestions.js';
import { MeasurementService } from './modules/measurements/service.js';
import { LabService } from './modules/measurements/lab.js';
import { PrismaWeightPort } from './modules/measurements/weights.js';
import { createMeasurementRouter, createUnitsRouter } from './modules/measurements/routes.js';
import { EmergencyContactService, PrismaEmergencyContactStore } from './modules/health-profile/emergency-contact.js';
import type { PhoneAuthStore } from './modules/phone-auth/phone-auth-store.js';
import { PrismaPhoneAuthStore } from './modules/phone-auth/prisma-store.js';
import {
  whatsappSenderFromConfig,
  type WhatsAppSender,
} from './modules/phone-auth/whatsapp-sender.js';
import { DisabledSmsSender, MemorySmsSender, ProviderSmsSender, type SmsSender } from './modules/phone-auth/sms-sender.js';
import { parseCountryList } from './modules/phone-auth/phone.js';
import {
  createPhoneAccountRouter,
  createPhoneAuthRouter,
  createWhatsAppWebhookRouter,
} from './modules/phone-auth/routes.js';
import { createAppStatusHandler, AppStatusConfig, appStatusFromEnv } from './modules/app-status/app-status.js';
import { errorHandler } from './middleware/errorHandler.js';
import { rejectIllFormedText } from './middleware/well-formed-text.js';
import { maintenanceGate, upgradeGate } from './middleware/app-gate.js';
import { requestId } from './middleware/requestId.js';
import {
  StorageProvider,
  S3StorageProvider,
  MemoryStorageProvider,
} from './modules/storage/storage-provider.js';
import { ReadingProvider, QueuedReadingProvider } from './modules/ai-extraction/provider.js';
import { MockReadingProvider } from './modules/ai-extraction/mock-provider.js';
import { ReadingDispatcher } from './modules/ai-extraction/messages.js';
import { SqsMessageQueue, type MessageQueue } from './modules/ai-extraction/message-queue.js';
import { QueueReadingDispatcher } from './modules/ai-extraction/queue-dispatcher.js';
import { VertexReadingProvider } from './modules/ai-extraction/vertex-provider.js';
import { originLock } from './middleware/origin-lock.js';
import { GeminiReadingProvider, DEFAULT_GEMINI_MODEL } from './modules/ai-extraction/gemini-provider.js';
import { DocumentService } from './modules/documents/document-service.js';
import { PrescriptionService } from './modules/prescriptions/prescription-service.js';
import { DocumentRepository, PrismaDocumentRepository } from './modules/documents/document-repository.js';
import { UploadIntentRepository, PrismaUploadIntentRepository } from './modules/documents/upload-intent-repository.js';
import { PrescriptionRepository, PrismaPrescriptionRepository } from './modules/prescriptions/prescription-repository.js';
import { TimelineRepository, PrismaTimelineRepository } from './modules/timeline/timeline-repository.js';
import { PatientProfileRepository, PrismaPatientProfileRepository, patientNameOrNull } from './modules/auth/patient-profile-repository.js';
import { PrismaExactCopyFinder } from './modules/documents/exact-copy.js';
import { createDocumentRouter } from './modules/documents/routes.js';
import { RecordService } from './modules/records/records.js';
import type { PdfPageRenderer } from './modules/records/page-render.js';
import { ReadingService } from './modules/records/reading-service.js';
import { ReviewService } from './modules/records/review-service.js';
import { createRecordRouter } from './modules/records/routes.js';
import { createRecordLinksRouter, RecordLinksService } from './modules/records/links.js';
import { ReconcileService } from './modules/reconcile/service.js';
import { createReconcileRouter, createTaskRouter } from './modules/reconcile/routes.js';
import { createPrescriptionRouter } from './modules/prescriptions/routes.js';
import { TimelineService } from './modules/timeline/timeline-service.js';
import { createTimelineRouter } from './modules/timeline/routes.js';
import { MedicineService } from './modules/medicines/service.js';
import { createMedicineRouters } from './modules/medicines/routes.js';
import {
  AuthProviderAdapter,
  MockAuthProviderAdapter,
  DatabaseAuthProviderAdapter,
} from './modules/auth/auth-adapter.js';
import { publicNotices } from './modules/legal/notices.js';
import { createAuthRouter } from './modules/auth/routes.js';
import { createWebDeletionRouter } from './modules/phone-auth/web-deletion-routes.js';
import { createAccountRouter } from './modules/account/routes.js';
import { ExportService } from './modules/account/export/service.js';
import { runPurge } from './modules/account/purge-runner.js';
import { MemoryExportStore, S3ExportStore, type ExportStore } from './modules/account/export/export-store.js';
import { purgeAccount } from './modules/account/purge.js';
import { getPrismaClient } from './modules/persistence/database.js';
import { asSystem, runAsSystem } from './modules/persistence/patient-context.js';
import { NotificationService } from './modules/notifications/service.js';
import { createCheckReminderRouter, createDeviceSettingsRouter, createNotificationRouter } from './modules/notifications/routes.js';
import { ConditionService } from './modules/conditions/service.js';
import { createConditionRouter, createRecordsSummaryRouter } from './modules/conditions/routes.js';
import { MedicalTimelineService } from './modules/medical-timeline/service.js';
import { createMedicalTimelineRouter } from './modules/medical-timeline/routes.js';
import { EmergencyCardService } from './modules/emergency-card/service.js';
import { createEmergencyCardRouter } from './modules/emergency-card/routes.js';
import { pushSenderFromToken, type PushSender } from './modules/notifications/push.js';
import { FamilyService } from './modules/family/service.js';
import { reviewerAccess } from './modules/phone-auth/reviewer.js';
import { FamilyAlerts } from './modules/family/alerts.js';
import { createFamilyRouter } from './modules/family/routes.js';
import { attributeActors } from './modules/family/attribution.js';
import { notifyOwnerOfScheduleChange } from './modules/family/owner-hooks.js';

export interface AppOptions {
  /** Overrides the env-derived app-status values (tests). */
  appStatus?: AppStatusConfig;
  authAdapter?: AuthProviderAdapter;
  storageProvider?: StorageProvider;
  /** The model behind reading (Plan v2 Phase 5). Tests pass a fake; nothing in tests calls a model. */
  readingProvider?: ReadingProvider;
  /** When set (or EXTRACTION_MODE=sqs), reading runs in the worker instead of inside the API process. */
  readingDispatcher?: ReadingDispatcher;
  /** Tests that drive reading by hand turn the automatic start off. */
  readingAutoStart?: boolean;
  /** Draws a PDF page as a PNG for the crop view. Tests pass a fake; the default is poppler's pdftoppm. */
  pageRenderer?: PdfPageRenderer;
  documentService?: DocumentService;
  prescriptionService?: PrescriptionService;
  timelineService?: TimelineService;
  /** The medicine engine (Plan v2 Phase 6). Tests pass `now` to fix the clock the dose statuses are worked out against. */
  medicineService?: MedicineService;
  /** Reconcile (Plan v2 Phase 7). Tests pass a subclass to make matching fail. */
  reconcileService?: ReconcileService;
  now?: () => Date;
  docRepo?: DocumentRepository;
  prescriptionRepo?: PrescriptionRepository;
  uploadIntentRepo?: UploadIntentRepository;
  /** T14-02: per-account writes a minute. Defaults to the env settings. */
  writeLimits?: WriteLimits;
  timelineRepo?: TimelineRepository;
  patientProfileRepo?: PatientProfileRepository;
  /** Phone sign-in (Phase 5). Tests pass a sender or a whole service; the store is always Postgres. */
  phoneAuthService?: PhoneAuthService;
  phoneAuthStore?: PhoneAuthStore;
  whatsappSender?: WhatsAppSender;
  smsSender?: SmsSender;
  /** The single access guard's store (Phase 6). */
  patientAccessRepo?: PatientAccessRepository;
  /** Phase 12: the guard's grant lookup. Tests pass a double; the default reads profile_grants. */
  grantRepo?: GrantRepository;
  /** Phase 12: overrides FAMILY_PROFILES_ENABLED (tests). Off: grants are ignored, only the caller's own profile can be named. */
  familyProfilesEnabled?: boolean;
  /** Phase 12: overrides FAMILY_APP_VERSION (tests). From this version a missing X-Profile-Id is 400 PROFILE_REQUIRED. */
  familyAppVersion?: string;
  /** Phase 12: overrides FAMILY_CHILD_PROFILES_ENABLED (tests). Off: only new child profiles are blocked. */
  familyChildProfilesEnabled?: boolean;
  /** S04 health profile and allergies (Phase 6). */
  healthProfileStore?: HealthProfileStore;
  /** Phase 8 D9: the server push sender. Tests pass a fake; the default is off unless EXPO_ACCESS_TOKEN is set. */
  pushSender?: PushSender;
  /** Phase 10 D8: where export ZIPs go. Tests pass a memory store; the default follows the storage provider. */
  exportStore?: ExportStore;
  /** Phase 10 D16: tests pass a queue to drive EXPORT_MODE=sqs by hand. */
  exportQueue?: MessageQueue;
}

function smsSenderFromEnv(): SmsSender {
  const provider = env.SMS_PROVIDER;
  if (provider === 'disabled') return new DisabledSmsSender();
  if (provider === 'memory') return new MemorySmsSender();
  return new ProviderSmsSender({
    provider,
    senderId: env.SMS_SENDER_ID,
    dltEntityId: env.SMS_DLT_ENTITY_ID,
    dltTemplateId: env.SMS_DLT_TEMPLATE_ID,
    apiKey: env.SMS_PROVIDER_API_KEY,
    apiSecret: env.SMS_PROVIDER_API_SECRET,
  });
}

function whatsappSenderFromEnv(): WhatsAppSender {
  return whatsappSenderFromConfig(env);
}

/**
 * CloudWatch embedded-metric line: a count and a metric name, nothing else (no number, code or name).
 * Written only in production, where the API's log group turns it into the metric the alarm watches.
 */
function emitOtpMetric(name: string, value: number): void {
  if (process.env.NODE_ENV !== 'production') return;
  process.stdout.write(
    JSON.stringify({
      _aws: {
        Timestamp: Date.now(),
        CloudWatchMetrics: [{ Namespace: 'Ayoreni/PhoneSignIn', Dimensions: [['Deployment']], Metrics: [{ Name: name, Unit: 'Count' }] }],
      },
      Deployment: env.DEPLOYMENT_ENV ?? 'prod',
      [name]: value,
    }) + '\n',
  );
}

export const createApp = (options?: AppOptions): Express => {
  const app = express();

  // Proxies in front of the app (API Gateway; also CloudFront behind the edge) that append to X-Forwarded-For.
  app.set('trust proxy', env.TRUST_PROXY_HOPS);
  app.use(requestId);
  // Origin lock: with ORIGIN_VERIFY_SECRET set, only requests carrying the edge's header are served (/healthz stays open).
  app.use(originLock(env.ORIGIN_VERIFY_SECRET));
  app.use(helmet());
  // T15-01: API replies carry tokens, signed links and health data. Nothing on the way may keep a copy.
  app.use(env.API_PREFIX, (_req, res, next) => {
    res.set({ 'Cache-Control': 'no-store', Pragma: 'no-cache' });
    next();
  });
  const appCors = cors({
    origin: env.CLIENT_URL === '*' ? true : env.CLIENT_URL,
    credentials: true,
    // The web build checks the echoed profile before it writes to a profile's cache.
    exposedHeaders: ['X-Profile-Id'],
  });
  // EG-11: the website's account-deletion routes carry their own CORS (the website's origins only), so the app-wide one skips them.
  // R3-10: compared in lower case, as the router matches paths in any case.
  const webDeletionPath = `${env.API_PREFIX}/public/account-deletion`.toLowerCase();
  app.use((req, res, next) => {
    const path = req.path.toLowerCase();
    return path === webDeletionPath || path.startsWith(`${webDeletionPath}/`) ? next() : appCors(req, res, next);
  });

  // Phase 10 D11: maintenance and the minimum version, on the API prefix only (/healthz stays up). /app-status always answers.
  const appStatusConfig = options?.appStatus ?? appStatusFromEnv(env);
  app.use(env.API_PREFIX, maintenanceGate(appStatusConfig), upgradeGate(appStatusConfig));

  // Phase 8: the bell, push tokens and "reminders on this phone". Push is off unless EXPO_ACCESS_TOKEN is set.
  const notificationService = new NotificationService(getPrismaClient(), {
    push: options?.pushSender ?? pushSenderFromToken(env.EXPO_ACCESS_TOKEN),
    now: options?.now,
  });

  const phoneAuth =
    options?.phoneAuthService ??
    new PhoneAuthService({
      store: options?.phoneAuthStore ?? asSystem(new PrismaPhoneAuthStore(getPrismaClient())),
      sender: options?.whatsappSender ?? whatsappSenderFromEnv(),
      smsSender: options?.smsSender ?? smsSenderFromEnv(),
      allowedCountries: parseCountryList(env.OTP_ALLOWED_COUNTRIES),
      smsCountries: parseCountryList(env.SMS_ENABLED_COUNTRIES),
      smsDailyCap: env.SMS_DAILY_CAP,
      hmacSecret: env.OTP_HMAC_SECRET,
      jwtSecret: env.JWT_SECRET,
      dailyCap: env.OTP_DAILY_CAP,
      fixedCode: env.OTP_FIXED_CODE,
      testNumbers: (env.OTP_TEST_NUMBERS ?? '').split(',').map((n) => n.trim()).filter(Boolean),
      testNumberRange: parseTestNumberRange(env.OTP_TEST_NUMBER_RANGE),
      metric: emitOtpMetric,
      reviewer: reviewerAccess(env),
      onAccountEvent: (event) => notificationService.onAccountEvent(event),
    });

  app.locals.phoneAuthService = phoneAuth;

  // Phase 12: the flows for profiles managed by another user. Trusted code (it works across accounts after the token proved
  // who is calling), so it runs as system. The switches are read per call so tests can pass them.
  const familyEnabled = options?.familyProfilesEnabled ?? env.FAMILY_PROFILES_ENABLED;
  const familyService = asSystem(
    new FamilyService(getPrismaClient(), {
      phoneAuth,
      childProfilesEnabled: () => options?.familyChildProfilesEnabled ?? env.FAMILY_CHILD_PROFILES_ENABLED,
      ownerPush: (pid) => familyAlerts.pushOwner(pid),
      claimedPush: (uid, name) => familyAlerts.pushProfileClaimed(uid, name),
      inviteUrl: env.FAMILY_INVITE_URL,
      now: options?.now,
    }),
  );
  const familyAlerts = asSystem(new FamilyAlerts(getPrismaClient(), { push: options?.pushSender ?? pushSenderFromToken(env.EXPO_ACCESS_TOKEN), now: options?.now }));
  phoneAuth.attachFamily({
    onNewUser: (user) => familyService.onNewUser(user),
    // With family profiles off, POST /auth/claim is 404, so nothing is offered.
    claimAvailable: async (user) => familyEnabled && (await familyService.claimAvailable(user)),
  });
  app.locals.familyService = familyService;
  app.locals.familyAlerts = familyAlerts;

  // Meta's delivery webhook reads the raw body (its signature covers the bytes), so it sits before the JSON parser.
  app.use(
    `${env.API_PREFIX}/webhooks/whatsapp`,
    createWhatsAppWebhookRouter(phoneAuth, { appSecret: env.META_APP_SECRET, verifyToken: env.META_WEBHOOK_VERIFY_TOKEN }),
  );

  // Security Rule: Production JSON requests only carry lightweight metadata (intents, review forms).
  // Heavy binary uploads use direct pre-signed storage URLs, eliminating 15MB+ JSON base64 payloads.
  app.use(express.json({ limit: '1mb', inflate: false }));
  app.use(rejectIllFormedText);

  // Liveness & Readiness probe
  app.get('/healthz', (_req: Request, res: Response) => {
    res.status(200).json({
      status: 'ok',
      service: 'myhealthapp-backend',
      timestamp: new Date().toISOString(),
      environment: env.NODE_ENV,
      deployment: env.DEPLOYMENT_ENV,
    });
  });

  // Public and unauthenticated: no user data, only release/maintenance metadata.
  app.get(`${env.API_PREFIX}/app-status`, createAppStatusHandler(appStatusConfig));
  // EG-04: the notice versions the server accepts, with their text hashes. Public, no user data.
  app.get(`${env.API_PREFIX}/legal/notices`, (_req: Request, res: Response) => {
    res.status(200).json({ data: { notices: publicNotices() } });
  });

  const authAdapter =
    options?.authAdapter ??
    // Tests always default to the mock adapter so a developer's local AUTH_PROVIDER can never
    // route a test run into a real database.
    (env.AUTH_PROVIDER === 'node-internal' && process.env.NODE_ENV !== 'test'
      ? asSystem(new DatabaseAuthProviderAdapter(getPrismaClient()))
      : new MockAuthProviderAdapter());

  // Phase 10 D1: every authenticated route answers 401 ACCOUNT_INACTIVE to a still-valid token of an account that is
  // deactivated or waiting for deletion. Phone sessions carry the state from the verifier; others look it up.
  const accountStateLookup: AccountStateLookup = async (userId) => {
    if (!isUuid(userId)) return null;
    const row = await runAsSystem(async () => await getPrismaClient().user.findUnique({ where: { id: userId }, select: { accountState: true } }));
    return row?.accountState ?? null;
  };
  const signIn = createAuthMiddleware(authAdapter, (token) => phoneAuth.verifyAccessToken(token), accountStateLookup);
  // T14-02: every signed-in route counts its writes per account, after the token is verified.
  const writeLimit = createWriteLimiter(options?.writeLimits ?? { writes: env.WRITE_LIMIT_PER_MINUTE, doseWrites: env.DOSE_WRITE_LIMIT_PER_MINUTE });
  const authMiddleware: typeof signIn = async (req, res, next) => {
    await signIn(req, res, (err?: unknown) => (err ? next(err) : writeLimit(req, res, next)));
  };

  // The single access guard every patient-data route goes through (Phase 6 task 2).
  const patientAccessRepo =
    options?.patientAccessRepo ??
    asSystem(new PrismaPatientAccessRepository(getPrismaClient()));
  const grantRepo = options?.grantRepo ?? asSystem(new PrismaGrantRepository(getPrismaClient(), options?.now));
  const actingProfile = [
    authMiddleware,
    resolveActingProfile(patientAccessRepo, grantRepo, {
      enabled: options?.familyProfilesEnabled ?? env.FAMILY_PROFILES_ENABLED,
      requiredFromVersion: options?.familyAppVersion ?? env.FAMILY_APP_VERSION,
    }),
  ];
  const afterProfile = [
    enforceAccessLevel(env.API_PREFIX),
    // Every account, however it signed up, needs terms and health-data consent and finished details (S03, 18 or over).
    createRequireCompletedAccount((userId) => phoneAuth.signupGap(userId), !(authAdapter instanceof MockAuthProviderAdapter)),
    // Phase 12 B3: ids of who recorded, added or checked something become names, for people who may see them.
    attributeActors,
  ];
  const patientGuard = [...actingProfile, ...afterProfile];
  // Exports: who may export answers before the access level, so a View-only manager of an adult gets 404, not 403.
  const exportGuard = [...actingProfile, requireExportAccess, ...afterProfile];
  // Routes that act on the login (devices, phone, recovery code, account, consents) take no acting profile: an
  // X-Profile-Id other than the caller's own is 404. Same signature as authMiddleware, so the routers need no change.
  const ownerOnlyCheck = ownerOnly();
  const ownerAuth: typeof authMiddleware = async (req, res, next) => {
    await authMiddleware(req, res, (err?: unknown) => {
      if (err) return next(err);
      ownerOnlyCheck(req, res, next);
    });
  };

  // Repositories: every environment, tests included, uses the Prisma (PostgreSQL) ones.
  const patientProfileRepo: PatientProfileRepository =
    options?.patientProfileRepo ??
    new PrismaPatientProfileRepository();
  const docRepo =
    options?.docRepo ??
    new PrismaDocumentRepository();

  const prescriptionRepo =
    options?.prescriptionRepo ??
    new PrismaPrescriptionRepository();

  const uploadIntentRepo =
    options?.uploadIntentRepo ??
    new PrismaUploadIntentRepository();

  // Storage initialization: S3StorageProvider by default; MemoryStorageProvider only when explicitly configured
  const useMemoryStorage =
    options?.storageProvider ||
    (process.env.STORAGE_PROVIDER === 'memory' || (process.env.NODE_ENV === 'test' && !process.env.TEST_USE_MINIO));
  const storageProvider =
    options?.storageProvider ??
    (useMemoryStorage
      ? new MemoryStorageProvider(uploadIntentRepo)
      : new S3StorageProvider(uploadIntentRepo));


  const isTest = process.env.NODE_ENV === 'test';

  // Queue mode: the worker calls the provider, so the API holds no provider key and no model client.
  const readingDispatcher =
    options?.readingDispatcher ??
    (env.EXTRACTION_MODE === 'sqs' && env.EXTRACTION_JOBS_QUEUE_URL
      ? new QueueReadingDispatcher(new SqsMessageQueue(env.EXTRACTION_JOBS_QUEUE_URL))
      : undefined);

  const geminiApiKey = process.env.GEMINI_API_KEY || env.GEMINI_API_KEY;
  const readingProvider =
    options?.readingProvider ??
    (readingDispatcher
      ? new QueuedReadingProvider(`${env.AI_PROVIDER === 'vertex' ? 'vertex' : 'gemini'}-${process.env.GEMINI_MODEL || DEFAULT_GEMINI_MODEL}`)
      : env.AI_PROVIDER === 'vertex' && env.VERTEX_PROJECT_ID && env.VERTEX_SERVICE_ACCOUNT_JSON && !isTest
      ? new VertexReadingProvider({ projectId: env.VERTEX_PROJECT_ID, location: env.VERTEX_LOCATION, serviceAccountJson: env.VERTEX_SERVICE_ACCOUNT_JSON })
      : env.AI_PROVIDER !== 'vertex' && geminiApiKey && (!isTest || process.env.AI_EXTRACTION_PROVIDER === 'gemini') && (process.env.AI_EXTRACTION_PROVIDER === 'gemini' || process.env.AI_EXTRACTION_PROVIDER === 'auto' || !process.env.AI_EXTRACTION_PROVIDER)
        ? new GeminiReadingProvider(geminiApiKey)
        : new MockReadingProvider());

  const documentService =
    options?.documentService ?? new DocumentService(storageProvider, docRepo, new PrismaExactCopyFinder(getPrismaClient()));

  const readingService = new ReadingService(getPrismaClient(), storageProvider, {
    renderer: options?.pageRenderer,
    provider: readingProvider,
    dispatcher: readingDispatcher,
    autoStart: options?.readingAutoStart,
  });
  // Exposed so index.ts can attach the worker-result consumer, and tests can wait for background reading.
  app.locals.readingService = readingService;

  const prescriptionService =
    options?.prescriptionService ?? new PrescriptionService(prescriptionRepo);

  const timelineRepo =
    options?.timelineRepo ??
    new PrismaTimelineRepository();

  const timelineService =
    options?.timelineService ?? new TimelineService(timelineRepo, documentService);

  // Plan v2 Phase 10 D8, D16: "Download my data". Memory storage (tests) keeps ZIPs in memory too.
  const exportStore: ExportStore = options?.exportStore ?? (useMemoryStorage ? new MemoryExportStore() : new S3ExportStore());
  const exportMode = options?.exportQueue ? 'sqs' : env.EXPORT_MODE;
  const exportService = new ExportService({
    prisma: getPrismaClient(),
    store: exportStore,
    documents: storageProvider,
    mode: exportMode,
    queue: options?.exportQueue ?? (exportMode === 'sqs' && env.EXPORTS_QUEUE_URL ? new SqsMessageQueue(env.EXPORTS_QUEUE_URL) : undefined),
    now: options?.now,
    log: isTest ? () => {} : undefined,
  });
  app.locals.exportService = exportService;
  app.locals.exportStore = exportStore;

  app.use(webDeletionPath, createWebDeletionRouter(phoneAuth, { devOrigin: env.WEB_DELETION_DEV_ORIGIN }));
  app.use(`${env.API_PREFIX}/auth`, createPhoneAuthRouter(phoneAuth));
  app.use(`${env.API_PREFIX}/auth`, createPhoneAccountRouter(phoneAuth, ownerAuth, (userId) => exportService.deletionWaiting(userId)));
  const family = createFamilyRouter(familyService, ownerAuth, () => familyEnabled);
  app.use(`${env.API_PREFIX}/auth`, family.claim);
  app.use(`${env.API_PREFIX}/family`, family.family);
  app.use(`${env.API_PREFIX}/auth/devices/current`, createDeviceSettingsRouter(notificationService, ownerAuth));
  app.use(
    `${env.API_PREFIX}/auth`,
    createAuthRouter(authAdapter, ownerAuth, {
      // The account summary runs behind the sign-in token only, with no patient scope.
      // Plan v2 Phase 10 D6: DELETE /auth/account is gone; deletion is POST /account/deletion and the purge job.
      patientProfileRepo: asSystem(patientProfileRepo),
      phoneAuth,
      emailSignIn: env.EMAIL_AUTH_ENABLED,
    })
  );

  // Plan v2 Phase 10 D6: what DELETE /auth/account did, as the purge's per-account step. Only the purge job calls it (T4).
  app.locals.purgeAccount = (userId: string) =>
    purgeAccount(
      {
        prisma: getPrismaClient(),
        phoneHash: (e164) => phoneAuth.phoneHash(e164),
        // D10: documents/<pid>/ then exports/<pid>/. Either failing leaves the account for the next run.
        purgeStorage: async (patientProfileId) => {
          await documentService.purgeByPatientProfile(patientProfileId);
          await exportStore.deleteAll(patientProfileId);
        },
      },
      userId,
    );
  // D10 run 2: the whole purge (due accounts, then export expiry), for the API's start-and-hourly runner.
  app.locals.runPurge = () =>
    runPurge({
      prisma: getPrismaClient(),
      phoneHash: (e164) => phoneAuth.phoneHash(e164),
      purgeStorage: async (patientProfileId) => {
        await documentService.purgeByPatientProfile(patientProfileId);
        await exportStore.deleteAll(patientProfileId);
      },
      deleteObject: (patientProfileId, storageKey) => documentService.deleteStoredObject(patientProfileId, storageKey),
      notifyDeactivationPurge: async (phoneE164) => {
        const sender = phoneAuth.whatsappSender;
        if (!sender.sendNotice) return false;
        await sender.sendNotice(phoneE164, 'DEACTIVATION_PURGE');
        return true;
      },
      expireExports: () => exportService.expireAllDue(),
      auditRetentionDays: env.AUDIT_RETENTION_DAYS,
      now: options?.now,
      // The normalised value: prod when NODE_ENV=production and DEPLOYMENT_ENV is unset.
      environment: env.DEPLOYMENT_ENV,
      log: isTest ? () => {} : undefined,
      emit: isTest ? () => {} : undefined,
    });

  // Module routers mounted under API_PREFIX
  // Phase 10: deactivate, delete with a 30-day window, and the closed pauses.
  app.use(`${env.API_PREFIX}/account`, createAccountRouter(phoneAuth.lifecycle, ownerAuth, patientGuard, exportService, exportGuard));
  app.use(
    `${env.API_PREFIX}/documents`,
    ...patientGuard,
    createDocumentRouter(documentService)
  );

  // Plan v2 Phase 4 T1: health records (one PDF or up to 20 photos as pages).
  const medicineService = options?.medicineService ?? new MedicineService(getPrismaClient(), options?.now);
  // Plan v2 Phase 7 T1: reconcile a saved record with the person's courses, and the tasks it makes.
  const reconcileService = options?.reconcileService ?? new ReconcileService(getPrismaClient(), medicineService, options?.now);
  const recordsRouter = express.Router();
  recordsRouter.use(
    // Plan v2 Phase 9: /records/summary sits before /records/:id.
    createRecordsSummaryRouter(getPrismaClient(), options?.now),
    createRecordRouter(new RecordService(getPrismaClient(), storageProvider, readingService, options?.pageRenderer), new ReviewService(getPrismaClient(), readingService)),
    createReconcileRouter(reconcileService),
    createRecordLinksRouter(new RecordLinksService(getPrismaClient())),
    createCheckReminderRouter(notificationService),
  );
  app.use(`${env.API_PREFIX}/records`, ...patientGuard, recordsRouter);
  app.use(`${env.API_PREFIX}/conditions`, ...patientGuard, createConditionRouter(new ConditionService(getPrismaClient(), options?.now)));
  app.use(`${env.API_PREFIX}/medical-timeline`, ...patientGuard, createMedicalTimelineRouter(new MedicalTimelineService(getPrismaClient())));
  app.use(`${env.API_PREFIX}/tasks`, ...patientGuard, createTaskRouter(reconcileService));
  app.use(`${env.API_PREFIX}/notifications`, ...patientGuard, createNotificationRouter(notificationService, medicineService));

  app.use(
    `${env.API_PREFIX}/prescriptions`,
    ...patientGuard,
    createPrescriptionRouter(prescriptionService)
  );

  app.use(
    `${env.API_PREFIX}/timeline`,
    ...patientGuard,
    createTimelineRouter(timelineService)
  );

  // Plan v2 Phase 6: the medicine engine replaces the old /medications API.
  const medicine = createMedicineRouters(medicineService);
  app.use(`${env.API_PREFIX}/courses`, notifyOwnerOfScheduleChange(familyAlerts), ...patientGuard, medicine.courses);
  app.use(`${env.API_PREFIX}/intakes`, ...patientGuard, medicine.intakes);
  app.use(`${env.API_PREFIX}/today`, ...patientGuard, medicine.today);
  app.use(`${env.API_PREFIX}/medicine-records`, ...patientGuard, medicine.records);

  // S04 health profile and allergies (Phase 6 tasks 5 and 6), behind the access guard.
  // The S03 facts of the ACTING profile (Phase 12): its own name, date of birth, gender and phone, never the signed-in
  // user's. Shared by the health profile and the emergency card. Acting for Mom must never print the manager's identity.
  const identityFacts = async (_userId: string, patientProfileId: string): Promise<IdentityFacts> => {
    const profile = isUuid(patientProfileId)
      ? await runAsSystem(async () => await getPrismaClient().patientProfile.findUnique({ where: { id: patientProfileId }, select: { userId: true, fullName: true, dateOfBirth: true, gender: true } }))
      : null;
    const phone = profile?.userId ? await phoneAuth.accountSummary(profile.userId) : null;
    if (phone) {
      const p = phone.profileComplete ? phone.profile : null;
      return { fullName: p?.fullName ?? null, dateOfBirth: p?.dateOfBirth ?? null, gender: p?.gender ?? null, phone: phone.phone };
    }
    if (profile && !profile.userId) {
      // A dependent has no login and no phone; its name, date of birth and gender were all given at creation.
      return { fullName: patientNameOrNull(profile.fullName), dateOfBirth: profile.dateOfBirth ? profile.dateOfBirth.toISOString().slice(0, 10) : null, gender: profile.gender ?? null, phone: null };
    }
    // Email accounts: the name only (no S03 date of birth or gender, and no verified phone).
    return { fullName: (await patientProfileRepo.findFullName(patientProfileId)) ?? null, dateOfBirth: null, gender: null, phone: null };
  };
  const healthProfileService = new HealthProfileService(
    options?.healthProfileStore ?? new PrismaHealthProfileStore(getPrismaClient()),
    identityFacts,
    new PrismaWeightPort(getPrismaClient()),
  );
  // Plan v2 Phase 9 T2: readings, units and the lab results view (HM-01), behind the same access guard.
  const measurementService = new MeasurementService(getPrismaClient(), options?.now);
  app.use(`${env.API_PREFIX}/measurements`, ...patientGuard, createMeasurementRouter(measurementService, new LabService(getPrismaClient())));
  // One mount, so the access guard runs once per request. PR-03 implants and the emergency contact
  // (Plan v2 Phase 3 T1) sit beside the profile and allergies.
  const patientRouter = express.Router();
  patientRouter.use(
    createHealthProfileRouter(healthProfileService, async (pid) =>
      (await getPrismaClient().course.findMany({ where: { patientProfileId: pid }, select: { id: true, nameAsWritten: true, status: true } })).map((c) => ({ courseId: c.id, nameAsWritten: c.nameAsWritten, status: c.status })),
      (pid) => loadAllergyFacts(getPrismaClient(), pid),
    ),
    createUnitsRouter(measurementService),
    createImplantRouter(new ImplantService(new PrismaImplantStore(getPrismaClient())), new ImplantSuggestionService(getPrismaClient())),
    createEmergencyContactRouter(new EmergencyContactService(new PrismaEmergencyContactStore(getPrismaClient()))),
  );
  // Plan v2 Phase 9 T4: the emergency card (EM-01), built on the server from confirmed data only.
  patientRouter.use('/emergency-card', createEmergencyCardRouter(new EmergencyCardService(getPrismaClient(), identityFacts, options?.now), (w) => familyAlerts.managerAction(w.pid, w.userId, 'emergency_shared')));
  app.use(`${env.API_PREFIX}/patient`, ...patientGuard, patientRouter);

  // T2-10: an unknown path answers in the API's error shape, not Express's HTML page.
  app.use((_req: Request, res: Response) => {
    res.status(404).json({ error: { code: 'NOT_FOUND', message: 'Not found' } });
  });

  app.use(errorHandler);

  return app;
};
