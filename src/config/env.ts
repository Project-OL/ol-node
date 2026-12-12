import { z } from 'zod'
import * as dotenv from 'dotenv'
// Keep zod 3's validation messages (the app sees them); must load before any parse.
import './zod-v3-messages'

dotenv.config()

const envSchema = z
  .object({
    NODE_ENV: z.enum(['development', 'production', 'test']).default('development'),
    PORT: z.coerce.number().default(3000),
    /** Dedicated WS process (`src/ws-server.ts`). */
    WS_PORT: z.coerce.number().default(3001),
    /**
     * When `true` / `1`, the API process also registers GET /ws (single-process
     * dev/small-deploy mode). Default is `false` — production should run the
     * dedicated `npm run dev:ws` / `start:ws` process and route `/ws` to
     * `WS_PORT`, so an API pod started without this explicitly set never
     * silently double-runs the WS gateway alongside a dedicated ws-server.
     */
    WS_EMBED_IN_API: z
      .string()
      .default('false')
      .transform((s) => s === 'true' || s === '1'),
    /** `all` = one process (default). Split with `worker:realtime` + `worker:general`. */
    WORKER_QUEUES: z.enum(['all', 'general', 'realtime']).default('all'),
    API_VERSION: z.string().default('v1'),
    LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace']).default('info'),

    DATABASE_URL: z.string().url(),
    DATABASE_DIRECT_URL: z.string().url().optional(),
    DATABASE_READ_URL: z.string().url().optional(), // optional read replica for scaling reads
    DATABASE_POOL_MIN: z.coerce.number().default(2),
    /** Applied as Prisma `connection_limit` when the URL does not already set one. */
    DATABASE_POOL_MAX: z.coerce.number().default(20),

    REDIS_URL: z.string().url(),
    REDIS_READ_URL: z.string().url().optional(),
    REDIS_PASSWORD: z.string().optional(),
    REDIS_TTL_ME: z.coerce.number().default(900),
    /** Short assembled GET /users/me blob (profile + enrichments). */
    REDIS_TTL_ME_ASSEMBLED: z.coerce.number().int().min(5).max(120).default(20),
    /** Requester-independent GET /users/search card enrichments. */
    REDIS_TTL_USER_SEARCH_CARD: z.coerce.number().int().min(15).max(300).default(60),
    REDIS_TTL_PROFILE: z.coerce.number().default(3600),
    /**
     * Fraction of non-health requests logged at info (0–1).
     * `/health` is never logged. Set `< 1` in production to cut log CPU.
     */
    REQUEST_LOG_SAMPLE_RATE: z.coerce.number().min(0).max(1).default(1),
    /** Idle keep-alive timeout; above the Google LB's 600 s so it can reuse warm connections. */
    HTTP_KEEP_ALIVE_TIMEOUT_MS: z.coerce.number().int().min(5_000).default(620_000),
    /**
     * utils/drain.ts. 0 = off. Needs pm2 --kill-timeout above drain + close time (every ol-api
     * start passes 15000: ec2-unpack-ol-node.sh, gce-bootstrap.sh). F09: default 5000 in production
     * (as set on prod), 0 elsewhere so local watch-mode restarts stay instant.
     */
    SHUTDOWN_DRAIN_MS: z.coerce
      .number()
      .int()
      .min(0)
      .max(30_000)
      .default(process.env.NODE_ENV === 'production' ? 5_000 : 0),
    REDIS_COMMAND_TIMEOUT_MS: z.coerce.number().default(3000),

    JWT_ACCESS_SECRET: z.string().min(32),
    JWT_ACCESS_EXPIRES_IN: z.string().default('1d'),
    JWT_REFRESH_EXPIRES_IN: z.string().default('99d'),
    JWT_REFRESH_SECRET: z.string().min(32).optional(), // if not set, uses JWT_ACCESS_SECRET (not recommended for prod)
    // SEC-01: during a secret rotation, the old value. Tokens are signed with the current secret
    // only; one whose signature fails the current check is retried with this (utils/jwt.ts
    // verifyRotating). Unset = no fallback. Remove after the grace period.
    JWT_ACCESS_SECRET_PREVIOUS: z.string().min(32).optional(),
    JWT_REFRESH_SECRET_PREVIOUS: z.string().min(32).optional(),

    ADMIN_JWT_SECRET: z.string().min(32),
    ADMIN_JWT_REFRESH_SECRET: z.string().min(32),
    ADMIN_JWT_SECRET_PREVIOUS: z.string().min(32).optional(),
    ADMIN_JWT_REFRESH_SECRET_PREVIOUS: z.string().min(32).optional(),
    ADMIN_JWT_ACCESS_EXPIRES_IN: z.string().default('35m'),
    ADMIN_JWT_REFRESH_EXPIRES_IN: z.string().default('7d'),
    ADMIN_INITIAL_EMAIL: z.string().email().optional(),
    ADMIN_INITIAL_PASSWORD: z.string().min(12).optional(),
    /**
     * When `true`, SUPER_ADMIN login also requires a matching row in
     * `admin_ip_whitelist` (empty list = blocked). CSA (`CUSTOMER_SUPPORT`)
     * whitelist is always enforced regardless of this flag.
     */
    SUPER_ADMIN_IP_WHITELIST_ENABLED: z
      .string()
      .optional()
      .transform((s) => s === 'true'),
    /**
     * Browser origins for the two admin portals. Login enforces a mutually exclusive
     * split by the request's `Origin` header: SUPER_ADMIN only succeeds from
     * SUPER_ADMIN_PORTAL_ORIGIN, every other role only from ADMIN_PORTAL_ORIGIN. An
     * unrecognized/missing Origin (Postman, other integrations) is not restricted.
     */
    SUPER_ADMIN_PORTAL_ORIGIN: z.string().optional().default('https://admins3jinyu.offoolive.com'),
    ADMIN_PORTAL_ORIGIN: z.string().optional().default('https://priviledge.offoolive.com'),
    /** Optional override for inbox sender (`users.id`). When unset, server uses or creates `offoo_platform`. */
    PLATFORM_SENDER_USER_ID: z.string().guid().optional(),
    /**
     * Agency user that receives BANK payroll takeover inventory (host payout + 60% fee reward).
     * Must be an existing `users.is_agent` row. Required to complete takeover payouts.
     */
    COMPANY_AGENCY_USER_ID: z.string().guid().optional(),
    /** HMAC key for device binding fingerprint. Min 32 chars. Required in production. */
    DEVICE_FINGERPRINT_SECRET: z.string().min(32).optional(),

    AWS_ACCESS_KEY_ID: z.string().optional(),
    AWS_SECRET_ACCESS_KEY: z.string().optional(),
    AWS_REGION: z.string().default('ap-south-1'),
    AWS_S3_BUCKET: z.string().optional(),

    /**
     * GCP infra monitor (admin "GCP Infra & Cost" dashboard). Optional — when
     * `GCP_PROJECT_ID` is unset the monitor collectors and billing-cost queries are
     * skipped entirely, so environments without this configured still boot cleanly.
     * Auth is Application Default Credentials (no key file) — the running VM's
     * attached service account, granted `roles/monitoring.viewer` and, once the
     * billing export exists, `roles/bigquery.dataViewer` + `roles/bigquery.jobUser`.
     */
    GCP_PROJECT_ID: z.string().optional(),
    /** BigQuery dataset the GCP Billing Export writes to, e.g. "billing_export". */
    GCP_BILLING_BQ_DATASET: z.string().optional(),
    /** OBS-04: BigQuery dataset for the daily business metrics job (unset = job off). */
    BUSINESS_METRICS_BQ_DATASET: z.string().optional(),
    /** INF-23: Cloud Run ol-scaler URL (capacity changes from the admin page). Unset = page read-only "not configured". */
    OL_SCALER_URL: z.string().url().optional(),
    /** Hours an unresolved GCP infra flag waits before re-emailing SUPER_ADMINs. */
    GCP_INFRA_ALERT_RENOTIFY_HOURS: z.coerce.number().int().positive().default(6),
    /** INF-22: low-usage ("consider downgrading") flags re-email at most this often (default weekly). */
    GCP_INFRA_LOW_USAGE_RENOTIFY_HOURS: z.coerce.number().int().positive().default(168),
    /**
     * INF-22: extra recipients for GCP infra flag emails, comma-separated, in addition to every
     * active SUPER_ADMIN (e.g. the ops inbox offooliveinfo@gmail.com).
     */
    GCP_INFRA_ALERT_EXTRA_EMAILS: z
      .string()
      .optional()
      .transform((v) =>
        (v ?? '')
          .split(',')
          .map((s) => s.trim().toLowerCase())
          .filter((s) => /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(s)),
      ),

    /**
     * Object-storage overrides for S3-compatible providers (Cloudflare R2 on GCP).
     * All optional — when unset the storage layer behaves exactly as before
     * (AWS S3 in `AWS_REGION` with `AWS_ACCESS_KEY_ID` / `AWS_SECRET_ACCESS_KEY`).
     * These affect the object-storage client only; Rekognition, SES and STS keep
     * using `AWS_REGION` and the AWS credentials.
     */
    S3_ENDPOINT_URL: z.string().url().optional(),
    /** R2 (and most non-AWS S3 APIs) require path-style addressing. */
    S3_FORCE_PATH_STYLE: z
      .string()
      .default('false')
      .transform((s) => s === 'true' || s === '1'),
    /** Signing region for the storage client. R2 expects `auto`. Defaults to `AWS_REGION`. */
    S3_REGION: z.string().optional(),
    /** Storage bucket for the S3-compatible provider. Falls back to `AWS_S3_BUCKET`. */
    S3_BUCKET: z.string().optional(),
    /** Separate credentials for the storage client (R2 tokens). Falls back to the AWS pair. */
    S3_ACCESS_KEY_ID: z.string().optional(),
    S3_SECRET_ACCESS_KEY: z.string().optional(),
    /**
     * Public base URL objects are served from (R2 custom domain / r2.dev).
     * Required whenever `S3_ENDPOINT_URL` is set — the bucket-hosted AWS URL is
     * not reachable for a non-AWS provider.
     */
    S3_PUBLIC_BASE_URL: z.string().optional(),
    /**
     * Private bucket (same storage client and credentials) for account-deletion archives,
     * which hold PII. Must NOT have a public domain. Unset = write them to local disk
     * (`<cwd>/data/account-archives`), which is lost when the MIG recreates the VM.
     */
    ACCOUNT_ARCHIVE_S3_BUCKET: z.string().optional(),
    REKOGNITION_COLLECTION_ID: z.string().min(3),
    REKOGNITION_QUALITY_FILTER: z.enum(['NONE', 'AUTO', 'LOW', 'MEDIUM', 'HIGH']).default('AUTO'),
    // Face thresholds below are the values tuned on GCP production (2026-09-08) and are
    // now the defaults everywhere, so an environment that sets nothing behaves like prod.
    // Net effect vs the old defaults: stricter about declaring two faces a duplicate,
    // looser on image quality, so ordinary phone photos are rejected far less often.
    /** 1:N duplicate-match verdict in `checkDuplicateFace`. Raised 90 -> 98. */
    FACE_MATCH_THRESHOLD_PASS: z.coerce.number().min(50).max(100).default(98),
    /**
     * Retrieval floor for `SearchFacesByImage`. INERT: its only reader,
     * `searchFaceByImage()`, has no call sites, so changing this affects nothing today.
     */
    FACE_MATCH_THRESHOLD_REJECT: z.coerce.number().min(0).max(100).default(85),
    /** `DetectFaces` "is this a face" confidence. Lowered 98 -> 90. */
    FACE_MIN_DETECT_CONFIDENCE: z.coerce.number().min(0).max(100).default(90),
    FACE_VERIFY_TIMEOUT_MS: z.coerce.number().int().positive().default(4000),
    FACE_INDEX_TIMEOUT_MS: z.coerce.number().int().positive().default(8000),
    /**
     * Seed / fallback: block legacy `POST /face-verification/register` when true.
     * Runtime value is admin-toggleable via `face_liveness_config` (seeded from this on first create).
     */
    FACE_LIVENESS_REQUIRED: z.coerce.boolean().default(false),
    /**
     * Seed / fallback: require mintable STS creds on `POST /face-registration/session`.
     * Runtime value is admin-toggleable via `face_liveness_config`.
     */
    FACE_LIVENESS_CREDENTIALS_REQUIRED: z.coerce.boolean().default(false),
    FACE_REGISTER_RATE_PER_HOUR: z.coerce.number().int().positive().default(5),
    FACE_VERIFY_RATE_PER_HOUR: z.coerce.number().int().positive().default(10),
    /**
     * When true, skip all face register/verify/liveness rate limits (1h window + IP caps).
     * **ol-dev testing only** — must be false (or unset) in production. See CURRENT_CONTEXT go-live note.
     */
    FACE_RATE_LIMIT_DISABLED: z.coerce.boolean().default(false),
    /** `worker-face-index` sleep between Postgres polls (ms). */
    FACE_INDEX_POLL_MS: z.coerce.number().int().positive().default(2000),
    /** Max `PENDING_INDEX` rows processed per poll cycle (capped at 50 in job). */
    FACE_INDEX_BATCH: z.coerce.number().int().positive().default(5),

    /** Face Liveness + registration session TTL (minutes). */
    FACE_REGISTRATION_SESSION_TTL_MIN: z.coerce.number().int().positive().default(15),
    /** Minimum Rekognition Face Liveness confidence (0–100) before accepting reference image. */
    /**
     * Minimum Rekognition liveness Confidence to accept a registration. This is
     * the anti-spoofing gate — it is what rejects a photo or video of someone
     * else held up to the camera.
     *
     * Lowered 80 -> 50 on 2026-09-09 deliberately: 3,086 registrations had been
     * rejected as `liveness_confidence_below_threshold` while the confidence
     * value itself was never persisted, so there was no evidence for where the
     * gate belonged. Failures now record the value, so running open gathers the
     * real distribution. **Raise this again once the histogram exists** — 50 is
     * a measurement posture, not a resting state.
     */
    FACE_LIVENESS_CONFIDENCE_MIN: z.coerce.number().min(0).max(100).default(50),
    /** Risk score above this tightens liveness threshold by `FACE_LIVENESS_RISK_CONFIDENCE_DELTA`. */
    FACE_REGISTRATION_RISK_SCORE_STRICT: z.coerce.number().min(0).max(100).default(55),
    /**
     * Extra liveness confidence demanded of high-risk sessions.
     *
     * `face-registration-verify.job.ts` computes
     * `minConf = risk >= RISK_SCORE_STRICT ? CONFIDENCE_MIN + DELTA : CONFIDENCE_MIN`.
     * At the default **0 both branches are identical**, so risk-based tightening is OFF
     * and `FACE_REGISTRATION_RISK_SCORE_STRICT` has no effect at all. Raise this above 0
     * to switch it back on; the strict score is kept at 55 for when that happens.
     */
    FACE_LIVENESS_RISK_CONFIDENCE_DELTA: z.coerce.number().min(0).max(30).default(0),
    FACE_REGISTRATION_RATE_SESSION_PER_HOUR: z.coerce.number().int().positive().default(10),
    FACE_REGISTRATION_RATE_VERIFY_PER_HOUR: z.coerce.number().int().positive().default(20),
    FACE_REGISTRATION_WORKER_CONCURRENCY: z.coerce.number().int().positive().default(4),
    /** A non-terminal face_registration_sessions row older than this self-heals via a
     * periodic sweep (auto-EXPIRED) instead of requiring admin intervention -- covers a
     * client that hung mid-flow (e.g. the native liveness SDK never calling back). */
    FACE_REGISTRATION_SESSION_STALE_MINUTES: z.coerce.number().int().positive().default(30),
    /** When true, `POST …/verify` requires supplemental video uploaded first. */
    FACE_REGISTRATION_SUPPLEMENTAL_VIDEO_REQUIRED: z.coerce.boolean().default(false),
    FACE_REGISTRATION_VIDEO_MAX_BYTES: z.coerce.number().int().positive().default(40_000_000),
    FACE_REGISTRATION_VIDEO_MIN_SEC: z.coerce.number().positive().default(3),
    FACE_REGISTRATION_VIDEO_MAX_SEC: z.coerce.number().positive().default(8),
    /** Audit images returned by GetFaceLivenessSessionResults (0–4). */
    FACE_LIVENESS_AUDIT_IMAGES_LIMIT: z.coerce.number().int().min(0).max(4).default(2),
    /** S3 prefix for Rekognition Face Liveness OutputConfig (reference + audit images). */
    FACE_LIVENESS_S3_OUTPUT_PREFIX: z.string().default('face-liveness'),
    /**
     * IAM role ARN for Amplify Face Liveness temporary credentials (AssumeRole).
     * Role must allow rekognition:StartFaceLivenessSession. When unset, session
     * response omits `credentials` and the client must supply its own AWS auth.
     */
    FACE_LIVENESS_STS_ROLE_ARN: z.string().optional(),
    /** STS session duration for Face Liveness client credentials (seconds). */
    FACE_LIVENESS_CREDENTIALS_DURATION_SEC: z.coerce.number().int().min(900).max(3600).default(900),

    /** Rekognition DetectFaces quality thresholds (0–100 scale). */
    /**
     * Rekognition Brightness floor for the captured face. A quality gate, not a
     * security control — a dim photo is not an attack, so loosening it trades
     * nothing away. Lowered 20 -> 10 on 2026-09-09: it accounted for 614
     * `FACE_QUALITY_LOW_LIGHT` rejections, 52% of all quality failures.
     */
    FACE_MIN_BRIGHTNESS: z.coerce.number().min(0).max(100).default(10),
    FACE_MIN_SHARPNESS: z.coerce.number().min(0).max(100).default(25),
    /** Missing key landmark count before half-covered rejection. */
    FACE_MAX_LANDMARKS_MISSING: z.coerce.number().int().min(0).max(10).default(2),
    /** Landmark confidence floor (0–100). */
    FACE_LANDMARK_MIN_CONFIDENCE: z.coerce.number().min(0).max(100).default(75),
    /** DetectModerationLabels nudity confidence % to reject. */
    FACE_MODERATION_NUDITY_THRESHOLD: z.coerce.number().min(0).max(100).default(50),
    /** When true, reject PARTIAL_NUDITY; else only EXPLICIT_NUDITY. */
    FACE_MODERATION_STRICT_MODE: z.coerce.boolean().default(false),
    FACE_MIN_USER_AGE: z.coerce.number().int().min(0).max(120).default(16),
    FACE_CHECK_MINOR_AGE: z.coerce.boolean().default(true),
    /**
     * Auto-correct a user's stored gender from the Rekognition DetectFaces result
     * during registration. Defaults on: GCP production has run with it enabled and
     * that is the intended behavior everywhere.
     *
     * String transform rather than `z.coerce.boolean()` — coercion treats the string
     * `"false"` as truthy, so with a `true` default a `.env` opt-out would silently
     * do nothing. Same pattern as `AVATAR_CONTENT_MODERATION_ENABLED` below.
     */
    FACE_GENDER_AUTO_UPDATE_ENABLED: z
      .string()
      .default('true')
      .transform((s) => s === 'true' || s === '1'),
    /**
     * BE-06: make a 480 px WebP `thumbnailUrl` for image posts at create time (best effort;
     * null on failure, clients fall back to mediaUrl). `false` restores the old behaviour.
     */
    POST_IMAGE_THUMBNAILS: z
      .string()
      .default('true')
      .transform((s) => s === 'true' || s === '1'),
    FACE_DUPLICATE_CHECK_ENABLED: z.coerce.boolean().default(true),
    FACE_CONTENT_MODERATION_ENABLED: z.coerce.boolean().default(false),
    /**
     * Live-photo verify worker: DetectModerationLabels (nudity + content policy).
     * Independent of face-registration; also honored when FACE_CONTENT_MODERATION_ENABLED is true.
     */
    LIVE_PHOTO_CONTENT_MODERATION_ENABLED: z.coerce.boolean().default(true),
    /**
     * Profile DP (complete-profile avatarUrl + PATCH /users/me avatar): DetectModerationLabels.
     * Independent of face-registration; also honored when FACE_CONTENT_MODERATION_ENABLED is true.
     * String transform so `false` in .env actually disables (z.coerce.boolean treats "false" as true).
     */
    AVATAR_CONTENT_MODERATION_ENABLED: z
      .string()
      .default('true')
      .transform((s) => s === 'true' || s === '1'),
    /** HSL saturation in face region above this → garish makeup heuristic. */
    FACE_GARISH_SATURATION_MAX: z.coerce.number().min(0).max(100).default(75),
    /** Image histogram avg saturation below this → monochrome. */
    FACE_MONOCHROME_SATURATION_MAX: z.coerce.number().min(0).max(100).default(10),

    LIVE_PHOTO_MATCH_THRESHOLD: z.coerce.number().min(50).max(100).default(95),
    LIVE_PHOTO_MIN_FACE_AREA: z.coerce.number().min(0.0001).max(1).default(0.004),
    LIVE_PHOTO_UPLOAD_URL_EXPIRES_SEC: z.coerce.number().int().positive().default(900),
    LIVE_PHOTO_MAX_SIZE_BYTES: z.coerce.number().int().positive().default(7_340_032),
    LIVE_PHOTO_UPLOAD_URL_RATE_PER_HOUR: z.coerce.number().int().positive().default(30),
    LIVE_PHOTO_VERIFY_RATE_PER_HOUR: z.coerce.number().int().positive().default(20),
    LIVE_PHOTO_WORKER_CONCURRENCY: z.coerce.number().int().positive().default(8),
    LIVE_PHOTO_PROFILE_CACHE_TTL_SEC: z.coerce.number().int().positive().default(45),
    LIVE_PHOTO_VERIFY_STATUS_CACHE_TTL_SEC: z.coerce.number().int().positive().default(30),
    LIVE_PHOTO_VERIFY_LOCK_TTL_SEC: z.coerce.number().int().positive().default(180),

    /** If set (non-empty), avatar URLs use https://{domain}/{key}; else S3 virtual-hosted URL. */
    CLOUDFRONT_DOMAIN: z.string().optional(),
    MAX_AVATAR_SIZE_BYTES: z.coerce.number().default(5_242_880),

    FIREBASE_PROJECT_ID: z.string().optional(),
    FIREBASE_CLIENT_EMAIL: z.string().optional(),
    FIREBASE_PRIVATE_KEY: z.string().optional(),
    /**
     * Preferred: absolute path to the firebase-adminsdk JSON on disk.
     * Avoids .env PEM escaping issues (RS256 "asymmetric key" errors).
     * When set, PROJECT_ID / CLIENT_EMAIL / PRIVATE_KEY are optional.
     */
    FIREBASE_SERVICE_ACCOUNT_PATH: z.string().min(1).optional(),
    /** Web OAuth client ID (e.g. client_type 3 in google-services.json). Verifies Google Sign-In ID tokens when `iss` is accounts.google.com. */
    GOOGLE_OAUTH_WEB_CLIENT_ID: z.string().optional(),
    /** Android OAuth client ID (client_type 1). Add if ID tokens use this as `aud`. */
    GOOGLE_OAUTH_ANDROID_CLIENT_ID: z.string().optional(),
    /** iOS OAuth client ID (client_type 2). Add if the iOS app’s ID token uses this as `aud`. */
    GOOGLE_OAUTH_IOS_CLIENT_ID: z.string().optional(),

    ML_SERVICE_URL: z.string().default('http://localhost:8000'),
    ML_SERVICE_API_KEY: z.string().optional(),

    OTP_EXPIRES_IN_MINUTES: z.coerce.number().default(5),
    OTP_MAX_ATTEMPTS: z.coerce.number().default(5),
    STATIC_OTP_DEV: z.string().length(5).optional(), // e.g. "22222" for dev; when set, OTP is fixed and hashed
    SMS_PROVIDER_API_KEY: z.string().optional(),
    OTP_DELIVERY_ENABLED: z.coerce.boolean().default(false),
    /** When false (default), a failed WhatsApp OTP send does not retry via SMS. Threshold-based direct SMS is unaffected. */
    OTP_WHATSAPP_SMS_FALLBACK_ENABLED: z.coerce.boolean().default(false),
    MSG91_AUTH_KEY: z.string().optional(),
    MSG91_SMS_TEMPLATE_ID: z.string().optional(),
    MSG91_WHATSAPP_TEMPLATE_ID: z.string().optional(),
    MSG91_WHATSAPP_SENDER: z.string().optional(),
    MSG91_WHATSAPP_NAMESPACE: z.string().optional(),
    MSG91_WHATSAPP_LANGUAGE_CODE: z.string().default('en'),
    MSG91_SENDER_ID: z.string().optional(),
    MSG91_DLT_ENTITY_ID: z.string().optional(),
    /** MSG91 WhatsApp template for the 30-minute pre-deletion notice (body_1 = deletion time). */
    MSG91_WHATSAPP_ACCOUNT_DELETION_TEMPLATE_ID: z.string().optional(),
    /** MSG91 SMS flow template for the 30-minute pre-deletion notice (`var` = deletion time). */
    MSG91_SMS_ACCOUNT_DELETION_TEMPLATE_ID: z.string().optional(),
    SES_FROM_EMAIL: z.string().email().optional(),
    SES_ACCESS_KEY_ID: z.string().optional(),
    SES_SECRET_ACCESS_KEY: z.string().optional(),
    /** Which provider sends email (OTP + transactional). `ses` keeps the AWS SES path. */
    EMAIL_PROVIDER: z.enum(['ses', 'resend']).default('ses'),
    /** Sender address for all email providers; falls back to SES_FROM_EMAIL when unset. */
    EMAIL_FROM: z.string().email().optional(),
    RESEND_API_KEY: z.string().optional(),
    /**
     * Configured OTP delivery cost snapshot (minor units, e.g. paise for INR).
     * Captured onto each otp_delivery_audits row at send time for historical accuracy.
     */
    OTP_COST_CURRENCY: z.string().length(3).default('INR'),
    OTP_COST_EMAIL_MINOR: z.coerce.number().int().min(0).default(2),
    OTP_COST_WHATSAPP_MINOR: z.coerce.number().int().min(0).default(25),
    OTP_COST_SMS_MINOR: z.coerce.number().int().min(0).default(15),
    /** Price of one MSG91 SMS credit (= one India SMS), minor units of OTP_COST_CURRENCY, excl. GST.
     *  Per-country SMS cost = credits per SMS (public MSG91 table) x this. Default = public 16.5k-pack price. */
    OTP_SMS_CREDIT_PRICE_MINOR: z.coerce.number().min(0).default(20),

    ALLOWED_ORIGINS: z
      .string()
      .default('http://localhost:3000,http://localhost:5173')
      .transform((value) =>
        value
          .split(',')
          .map((v) => v.trim())
          .filter(Boolean),
      ),

    /** SEC-18: global limit per logged-in user (bucket `u:<userId>`) per RATE_LIMIT_TIME_WINDOW. */
    RATE_LIMIT_MAX: z.coerce.number().default(200),
    RATE_LIMIT_TIME_WINDOW: z.coerce.number().default(60000),
    /**
     * SEC-18: global limit per IP for requests without a valid access token (login screens, public
     * reads). Higher than the per-user limit because carrier NAT puts many phones on one IP.
     */
    RATE_LIMIT_ANON_MAX: z.coerce.number().int().min(1).default(300),
    /**
     * SEC-18: flood guard on logged-in traffic per IP (all users behind it together), so many
     * accounts from one host can't multiply the per-user limit without bound. 0 disables it.
     */
    RATE_LIMIT_IP_FLOOD_MAX: z.coerce.number().int().min(0).default(3000),
    AUTH_RATE_LIMIT_MAX: z.coerce.number().default(5),
    AUTH_RATE_LIMIT_TIME_WINDOW: z.coerce.number().default(60000),

    SECURITY_PASSWORD_ENABLED: z.coerce.boolean().default(true),
    SECURITY_PASSWORD_FAILED_ATTEMPTS_LIMIT: z.coerce.number().default(6),
    SECURITY_PASSWORD_LOCKOUT_DURATION_MINUTES: z.coerce.number().default(10),
    SECURITY_PASSWORD_RESET_TOKEN_EXPIRY_SECONDS: z.coerce.number().default(600),

    /**
     * SEC-12: how many proxies in front of the app append to X-Forwarded-For. `request.ip` is then
     * the address that many hops in from the socket, which a client can't forge. GCP prod
     * (LB → node, appends `<client>, <lb-ip>`) = 2; staging (nginx `$proxy_add_x_forwarded_for`) = 1.
     * Unset keeps the old `trustProxy: true` (leftmost entry, client-controlled) and warns at boot.
     */
    TRUST_PROXY_HOPS: z.coerce.number().int().min(0).max(5).optional(),

    REQUEST_BODY_LIMIT_BYTES: z.coerce.number().default(1_048_576), // 1MB
    MAX_UPLOAD_SIZE_BYTES: z.coerce.number().default(10_485_760), // 10MB
    /** Android APK uploads go browser → bucket via presigned PUT, so the API body limits don't apply. */
    APK_MAX_UPLOAD_SIZE_BYTES: z.coerce.number().default(314_572_800), // 300MB

    /** Max UTF-8 bytes for one inbound WebSocket text frame (Phase 4). */
    WS_MAX_INCOMING_BYTES: z.coerce.number().default(65_536),
    /** Max validated JSON client frames per rolling 1s window per socket (Phase 4). */
    WS_MAX_CLIENT_FRAMES_PER_SEC: z.coerce.number().default(80),
    /** Close socket if no inbound message for this long (ms); any frame counts (Phase 4). */
    WS_IDLE_TIMEOUT_MS: z.coerce.number().default(180_000),
    /** Max JOINed conversation channels per socket (Phase 4). */
    WS_MAX_CONV_JOINS_PER_SOCKET: z.coerce.number().default(200),
    /** Max JOIN_PRESENCE / JOIN_GUARDIAN targets per socket. */
    WS_MAX_PRESENCE_JOINS_PER_SOCKET: z.coerce.number().int().min(1).max(500).default(100),
    /**
     * LIVE-60: presence responses carry `isLive` / `liveStreamId` from Live-server's
     * `user:active_stream:{userId}`. `false` is the kill switch (always isLive:false).
     */
    PRESENCE_INCLUDE_LIVE: z
      .string()
      .optional()
      .transform((s) => s !== 'false'),
    /** Drop outbound WS frames when the socket buffer exceeds this (bytes). */
    WS_SEND_BUFFER_LIMIT_BYTES: z.coerce.number().int().positive().default(1_048_576),

    WORKER_CONCURRENCY_DEFAULT: z.coerce.number().int().positive().default(2),
    WORKER_CONCURRENCY_OUTBOX: z.coerce.number().int().positive().default(8),
    WORKER_CONCURRENCY_PLATFORM_MESSAGE: z.coerce.number().int().positive().default(10),
    WORKER_CONCURRENCY_PUSH: z.coerce.number().int().positive().default(10),
    WORKER_CONCURRENCY_AGENCY_AUTO_REPLY: z.coerce.number().int().positive().default(20),
    WORKER_CONCURRENCY_LIVE_SESSION: z.coerce.number().int().positive().default(5),
    WORKER_CONCURRENCY_MESSAGE_MEDIA: z.coerce.number().int().positive().default(4),

    // LiveKit
    LIVEKIT_URL: z.string().url().optional(),
    LIVEKIT_API_KEY: z.string().optional(),
    LIVEKIT_API_SECRET: z.string().optional(),

    // Epay gateway (real API, src/lib/epay/). EPAY_ENABLED=true requires the vars checked in
    // superRefine below. Keys are secrets: Secret Manager / .env only, never committed, never logged.
    // Sandbox: one key covers both directions; production has separate pay-in and payout keys.
    EPAY_ENABLED: z
      .string()
      .optional()
      .transform((s) => s === 'true'),
    /** e.g. https://<host>/capi/openapi (no trailing slash). */
    EPAY_API_BASE_URL: z.string().url().optional(),
    /** Our merchant Epay account (email). */
    EPAY_ACCOUNT: z.string().min(1).optional(),
    EPAY_MERCHANT_NAME: z.string().min(1).optional(),
    EPAY_PAYIN_KEY: z.string().min(1).optional(),
    EPAY_PAYOUT_KEY: z.string().min(1).optional(),
    /** Server callback for every Epay order; must be our public /api/v1/webhooks/epay. */
    EPAY_NOTIFY_URL: z.string().url().optional(),
    /** Browser redirects after the cashier page. */
    EPAY_SUCCESS_URL: z.string().url().optional(),
    EPAY_FAIL_URL: z.string().url().optional(),
    /** Cashier channel / mode for Epay-balance payment (to be confirmed by Epay). */
    EPAY_PAYIN_CHANNEL_CODE: z.string().min(1).optional(),
    EPAY_PAYIN_CHECKOUT_TYPE: z.string().min(1).optional(),
    /**
     * Second switch for money OUT: admin "Pay via Epay" on EPAY withdrawals. Off by default so
     * pay-in can go live first. Needs EPAY_ENABLED too.
     */
    EPAY_PAYOUT_ENABLED: z
      .string()
      .optional()
      .transform((s) => s === 'true'),
    /**
     * Personal COIN purchase through Epay (`POST /wallet/coins/topup/initiate`). Default OFF:
     * business rule (2026-11-26) = Epay is for agents' TRADING coins only; personal coins come
     * from Google Play / Apple. Late callbacks for orders created earlier still settle.
     */
    EPAY_PERSONAL_TOPUP_ENABLED: z
      .string()
      .optional()
      .transform((s) => s === 'true'),
    /** USDT (crypto) pay-in and payout through Epay, for agents. Default OFF. */
    EPAY_USDT_ENABLED: z
      .string()
      .optional()
      .transform((s) => s === 'true'),
    /**
     * USDT networks offered, comma-separated, in display order. Epay documents ERC20 and TRC20
     * for both directions (BSC was mentioned but is not in the docs yet: add it once its exact
     * chain name is confirmed in the sandbox).
     */
    EPAY_USDT_NETWORKS: z
      .string()
      .optional()
      .transform((s) =>
        (s ?? 'TRC20,ERC20')
          .split(',')
          .map((x) => x.trim().toUpperCase())
          .filter(Boolean),
      ),
    /** Minutes a USDT pay-in order stays open on our side (Epay's default validity is 2 h). */
    EPAY_USDT_ORDER_TTL_MIN: z.coerce
      .number()
      .int()
      .min(10)
      .max(24 * 60)
      .default(150),
    /**
     * Epay callback source IPs (comma-separated). Sandbox: 47.242.34.120. Production:
     * 47.237.182.23, 8.222.205.106 (Epay, 2026-11-23). Extra layer on top of the signature check.
     */
    EPAY_CALLBACK_IPS: z
      .string()
      .optional()
      .transform((s) =>
        (s ?? '')
          .split(',')
          .map((x) => x.trim())
          .filter(Boolean),
      ),
    /** off = ignore the list; log = warn on unknown IPs (default); enforce = 403 them. */
    EPAY_CALLBACK_IP_MODE: z.enum(['off', 'log', 'enforce']).default('log'),
    EPAY_API_VERSION: z.string().min(1).default('V2.0.0'),
    EPAY_HTTP_TIMEOUT_MS: z.coerce.number().int().positive().default(15_000),

    // Game provider — BAISHUN (first concrete adapter of the generic game-provider
    // abstraction). All optional: the BAISHUN adapter is disabled (games hidden from the
    // catalog) until these are set. See docs/flow-md/game-integration-flow.md.
    GAME_PROVIDER_BAISHUN_BASE_URL: z.string().url().optional(),
    GAME_PROVIDER_BAISHUN_APP_ID: z.string().min(1).optional(),
    GAME_PROVIDER_BAISHUN_APP_CHANNEL: z.string().min(1).optional(),
    /** BAISHUN merchant appKey — signs outbound calls, verifies inbound signatures. Secret; never logged. */
    GAME_PROVIDER_BAISHUN_APP_KEY: z.string().min(1).optional(),
    /** Publicly accessible 60x60 diamond icon URL sent in getConfig()'s gameConfig.currencyIcon. */
    GAME_DIAMOND_ICON_URL: z.string().url().optional(),
    /**
     * BAISHUN production game-server node the H5 client connects to, sent as
     * `gsp` in getConfig(). Documented values: 101 Singapore, 201 Dubai,
     * 301 Silicon Valley, 401 Frankfurt — newer nodes exist that the 1.3.2 doc
     * does not list, so BAISHUN must confirm the right one per merchant.
     *
     * Getting this wrong is not a routing inefficiency: the client asks a
     * cluster that has never heard of the channel and the game fails to load
     * with `1012 Channel game not found`, while the catalog API keeps working
     * because that call goes to the merchant's API host directly.
     */
    GAME_PROVIDER_BAISHUN_GSP: z.coerce.number().int().positive().default(101),

    /** Shared secret for LiveKit backend → ol-node-rest live session webhooks (must match LiveKit server). */
    /**
     * Global switch for "Live room opening alerts" ("X is live now" push to followers, from
     * Live-server's POST /webhooks/live/stream-started). Off by default: unset = no alert is
     * queued or sent. Staging sets it to true. Per-user `user_settings.live_open_alert` still applies.
     */
    LIVE_OPEN_ALERTS_ENABLED: z
      .string()
      .default('false')
      .transform((s) => s === 'true' || s === '1'),
    LIVE_WEBHOOK_SECRET: z.string().min(32),
    /** SEC-01 rotation: also accepted until Live-server sends the new value; remove after. */
    LIVE_WEBHOOK_SECRET_PREVIOUS: z.string().min(32).optional(),
    LIVE_SESSION_TIMEOUT_HOURS: z.coerce.number().int().positive().default(6),

    /**
     * BE-20: internal ledger API for Live-server (`/internal/v1/ledger/*`). Served by a second
     * listener bound to INTERNAL_API_HOST:INTERNAL_API_PORT, never by the public port the load
     * balancer / nginx reach. Requests are HMAC-SHA256 signed with this secret (shared with
     * Live-server's `INTERNAL_LEDGER_HMAC_SECRET`). Unset = the internal listener does not start.
     */
    INTERNAL_LEDGER_HMAC_SECRET: z.string().min(32).optional(),
    INTERNAL_API_HOST: z.string().default('127.0.0.1'),
    INTERNAL_API_PORT: z.coerce.number().int().positive().default(3101),

    // Wallet / coins
    COIN_TOPUP_RATE_LIMIT_MAX: z.coerce.number().default(5),
    COIN_TOPUP_RATE_LIMIT_WINDOW: z.coerce.number().default(60000),
    /** When true, aggregate per-route p50/p95/p99 in memory (lab soak). */
    LAB_REQUEST_METRICS: z.coerce.boolean().default(false),
    /** When true with LAB_REQUEST_METRICS, rate-limit uses in-memory store (avoids Redis command burn during soak). */
    LAB_INMEMORY_RATE_LIMIT: z.coerce.boolean().default(false),
    POINTS_WITHDRAW_MIN: z.coerce.bigint().default(6700n),
    POINTS_WITHDRAW_MAX_WEEKLY: z.coerce.bigint().default(1050000n),
    POINTS_TO_USD_RATE: z.coerce.number().default(210),

    /** @deprecated Gifts use fixed 60% share in `host-revenue-shares.ts`; kept for env compat only. */
    GIFT_COIN_TO_POINT_RATE: z.coerce.number().positive().default(0.6),

    /** Comma-separated user UUIDs allowed to call gift/gallery admin APIs */
    ADMIN_USER_IDS: z
      .string()
      .optional()
      .transform((s) =>
        s
          ? s
              .split(',')
              .map((id) => id.trim())
              .filter(Boolean)
          : [],
      ),

    /** When not the string `true`, scheduled monthly rich-tier rollover master no-ops (admin `force` still runs). */
    RICH_TIER_ROLLOVER_ENABLED: z
      .string()
      .optional()
      .transform((s) => s === 'true'),

    /** When not the string `true`, scheduled weekly Royal Host eval master no-ops (admin `force` still runs). */
    ROYAL_HOST_WEEKLY_EVAL_ENABLED: z
      .string()
      .optional()
      .transform((s) => s === 'true'),

    /** When not `true`, scheduled agency level recompute master no-ops (admin enqueue still works). */
    AGENCY_LEVEL_RECOMPUTE_ENABLED: z
      .string()
      .optional()
      .transform((s) => s === 'true'),

    /**
     * Agency owner TRADING_COIN balance at/above this amount qualifies as a coinseller
     * (discovery list + derived public `adminTags` badge). Default 500_000.
     */
    COINSELLER_MIN_TRADING_BALANCE: z.coerce.number().int().nonnegative().default(500_000),

    /**
     * When not the string `false`, agency tier window total includes unreversed
     * gift/video-call host POINT credits in the precise `[now − duration, now)`
     * window (includes agency owner when they earn as a host). Default **on**.
     */
    AGENCY_TIER_INCLUDE_HOST_EARNINGS: z
      .string()
      .optional()
      .transform((s) => s !== 'false'),

    /**
     * When `true`, agency tier window total also includes unreversed `AGENT_COMMISSION`
     * ledger credits in the precise `[now − duration, now)` window. Default **off**.
     */
    AGENCY_TIER_INCLUDE_AGENCY_COMMISSION: z
      .string()
      .optional()
      .transform((s) => s === 'true'),

    /** VIP-pattern IDs to classify ahead of `next_public_id_sequence.next_value` (numeric string or number). */
    PUBLIC_ID_PREGEN_HORIZON_AHEAD: z.coerce.bigint().default(1_000_000n),
    PUBLIC_ID_PREGEN_BATCH_SIZE: z.coerce.number().default(5_000),
    /** Fallback when sequence row missing (matches signup sequence default). */
    PUBLIC_ID_INITIAL_VALUE: z.coerce.bigint().default(34_216_589n),

    /** Rare public ID purchase duration (store); separate from paid VIP membership. */
    STORE_RARE_ID_DURATION_DAYS: z.coerce.number().default(15),

    /** Max recent messages per conversation in Redis hot sorted set (`conv:{id}:messages`). */
    MSG_HOT_CACHE_SIZE: z.coerce.number().int().min(10).max(500).default(40),

    /** Optional override prices (credits) for rare IDs by tier rank: 1=BRONZE … 4=DIAMOND. */
    VIP_PRICE_TIER_1: z.coerce.number().optional(),
    VIP_PRICE_TIER_2: z.coerce.number().optional(),
    VIP_PRICE_TIER_3: z.coerce.number().optional(),
    VIP_PRICE_TIER_4: z.coerce.number().optional(),
  })
  .superRefine((val, ctx) => {
    if (!val.AGENCY_TIER_INCLUDE_HOST_EARNINGS && !val.AGENCY_TIER_INCLUDE_AGENCY_COMMISSION) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['AGENCY_TIER_INCLUDE_HOST_EARNINGS'],
        message:
          'At least one of AGENCY_TIER_INCLUDE_HOST_EARNINGS or AGENCY_TIER_INCLUDE_AGENCY_COMMISSION must be enabled',
      })
    }
    if (val.NODE_ENV === 'production' && !val.JWT_REFRESH_SECRET) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['JWT_REFRESH_SECRET'],
        message:
          'JWT_REFRESH_SECRET is required in production and must be different from JWT_ACCESS_SECRET',
      })
    }
    if (val.S3_ENDPOINT_URL && !val.S3_PUBLIC_BASE_URL?.trim() && !val.CLOUDFRONT_DOMAIN?.trim()) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['S3_PUBLIC_BASE_URL'],
        message:
          'S3_PUBLIC_BASE_URL (or CLOUDFRONT_DOMAIN) is required when S3_ENDPOINT_URL is set — the AWS bucket-hosted URL is unreachable for a non-AWS provider',
      })
    }
    if (val.EPAY_ENABLED) {
      const requiredEpayVars = [
        'EPAY_API_BASE_URL',
        'EPAY_ACCOUNT',
        'EPAY_MERCHANT_NAME',
        'EPAY_PAYIN_KEY',
        'EPAY_PAYOUT_KEY',
        'EPAY_NOTIFY_URL',
      ] as const
      for (const key of requiredEpayVars) {
        if (!val[key]) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: [key],
            message: `${key} is required when EPAY_ENABLED=true`,
          })
        }
      }
    }
    if (val.NODE_ENV === 'production' && !val.DEVICE_FINGERPRINT_SECRET) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['DEVICE_FINGERPRINT_SECRET'],
        message: 'DEVICE_FINGERPRINT_SECRET is required in production (min 32 chars)',
      })
    }
    if (val.OTP_DELIVERY_ENABLED) {
      const requiredDeliveryVars: Array<keyof typeof val> = [
        'MSG91_AUTH_KEY',
        'MSG91_SMS_TEMPLATE_ID',
        'MSG91_WHATSAPP_TEMPLATE_ID',
        'MSG91_WHATSAPP_SENDER',
        'MSG91_SENDER_ID',
        'MSG91_DLT_ENTITY_ID',
      ]
      if (val.EMAIL_PROVIDER === 'resend') {
        requiredDeliveryVars.push('RESEND_API_KEY')
      } else {
        requiredDeliveryVars.push('SES_ACCESS_KEY_ID', 'SES_SECRET_ACCESS_KEY', 'AWS_REGION')
      }
      for (const key of requiredDeliveryVars) {
        if (!val[key]) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: [key],
            message: `${key} is required when OTP_DELIVERY_ENABLED=true`,
          })
        }
      }
      if (!val.EMAIL_FROM && !val.SES_FROM_EMAIL) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['EMAIL_FROM'],
          message: 'EMAIL_FROM (or SES_FROM_EMAIL) is required when OTP_DELIVERY_ENABLED=true',
        })
      }
    }
  })

const parsed = envSchema.safeParse(process.env)

if (!parsed.success) {
  console.error('❌ Invalid environment variables:')
  console.error(parsed.error.flatten().fieldErrors)
  process.exit(1)
}

export const env = parsed.data
export type Env = typeof env
