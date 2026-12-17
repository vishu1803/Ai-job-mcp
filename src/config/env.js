import dotenv from 'dotenv';
import { resolve } from 'node:path';
import { z } from 'zod';
import { isTestRunner } from '../utils/test-env.js';
import { approvalSecretIssues } from './approval-secrets.js';
import { parseTrustedProxies } from '../security/proxy-policy.js';
import { applyAmplifySecretsBundle } from './amplify-secrets-bundle.js';

function loadEnvFiles() {
  applyAmplifySecretsBundle(process.env);
  // Hosted serverless runtimes inject env vars directly; skip workspace .env lookups there.
  if (process.env.AWS_LAMBDA_FUNCTION_NAME || process.env.AMPLIFY_BACKEND_BRANCH_ARN) {
    return;
  }

  // Load base .env if present
  dotenv.config();

  // Load explicit environment file if specified (e.g., ENV_FILE=.env.staging.local or APP_ENV=staging)
  const appEnv = process.env.APP_ENV;
  const explicitEnvFile = process.env.ENV_FILE;

  if (explicitEnvFile) {
    dotenv.config({ path: resolve(process.cwd(), explicitEnvFile), override: true });
    return;
  }

  if (appEnv) {
    const localResult = dotenv.config({
      path: resolve(process.cwd(), `.env.${appEnv}.local`),
      override: true,
    });
    if (localResult.error?.code === 'ENOENT') {
      dotenv.config({ path: resolve(process.cwd(), `.env.${appEnv}`), override: true });
    }
    return;
  }

  // Load .env.local if present with override priority for local development
  dotenv.config({ path: resolve(process.cwd(), '.env.local'), override: true });
}

loadEnvFiles();

/**
 * @typedef {Object} AppConfig
 * @property {'development' | 'production' | 'test'} NODE_ENV
 * @property {number} PORT
 * @property {string} HOST
 * @property {string[]} TRUSTED_PROXY_CIDRS Validated canonical ingress networks; empty trusts no proxy
 * @property {'trace' | 'debug' | 'info' | 'warn' | 'error' | 'fatal'} LOG_LEVEL
 * @property {string} DATABASE_URL
 * @property {number} DATABASE_POOL_MIN
 * @property {number} DATABASE_POOL_MAX
 * @property {boolean} DATABASE_SSL
 * @property {number} DATABASE_STATEMENT_TIMEOUT_MS
 * @property {'true' | 'false'} [READ_CACHE_ENABLED]
 * @property {number} READ_CACHE_TTL_MS
 * @property {number} READ_CACHE_MAX_ENTRIES
 * @property {string} ENCRYPTION_MASTER_KEY
 * @property {string} ENCRYPTION_KEY_VERSION
 * @property {string} ACTION_APPROVAL_HMAC_SECRET
 * @property {string} CAREER_HUB_APPROVAL_SECRET
 * @property {string} GITHUB_CLIENT_ID
 * @property {string} GITHUB_CLIENT_SECRET
 * @property {string} GITHUB_OAUTH_REDIRECT_URI
 * @property {string} SESSION_COOKIE_NAME
 * @property {string} SESSION_COOKIE_SECRET
 * @property {number} SESSION_TTL_SECONDS
 * @property {string} APP_URL
 */

export const envSchema = z
  .object({
    NODE_ENV: z
      .enum(['development', 'production', 'test'])
      .default(() => (isTestRunner() ? 'test' : 'development')),
    PORT: z.coerce.number().int().positive().default(3000),
    HOST: z.string().default('0.0.0.0'),
    TRUSTED_PROXY_CIDRS: z
      .string()
      .default('')
      .transform((value, ctx) => {
        try {
          return parseTrustedProxies(value);
        } catch {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            message: 'TRUSTED_PROXY_CIDRS must contain explicit IP addresses or nonzero CIDRs only',
          });
          return z.NEVER;
        }
      }),
    LOG_LEVEL: z.enum(['trace', 'debug', 'info', 'warn', 'error', 'fatal']).default('info'),
    DATABASE_URL: z.string().default('postgres://postgres:postgres@localhost:5432/career_hub_dev'),
    DATABASE_POOL_MIN: z.coerce.number().int().nonnegative().default(1),
    DATABASE_POOL_MAX: z.coerce.number().int().positive().default(5),
    DATABASE_SSL: z
      .enum(['true', 'false', 'require', 'disable'])
      .default('false')
      .transform((val) => val === 'true' || val === 'require'),
    DATABASE_STATEMENT_TIMEOUT_MS: z.coerce.number().int().positive().default(10000),
    // In-process read cache for hot read paths. Enabled when unset for development and
    // production, and disabled under NODE_ENV=test so read-after-write behaviour in the
    // suite stays deterministic; set to 'true'/'false' to override either way.
    READ_CACHE_ENABLED: z.enum(['true', 'false']).optional(),
    READ_CACHE_TTL_MS: z.coerce.number().int().nonnegative().default(5000),
    READ_CACHE_MAX_ENTRIES: z.coerce.number().int().positive().default(500),
    ENCRYPTION_MASTER_KEY: z
      .string()
      .optional()
      .default(() => process.env.ENCRYPTION_KEY || ''),
    ENCRYPTION_KEY_VERSION: z.string().default('v1'),
    ACTION_APPROVAL_HMAC_SECRET: z.string().optional(),
    CAREER_HUB_APPROVAL_SECRET: z.string().optional(),
    GITHUB_CLIENT_ID: z.string().optional().default(''),
    GITHUB_CLIENT_SECRET: z.string().optional().default(''),
    GITHUB_OAUTH_REDIRECT_URI: z
      .string()
      .default(
        () =>
          process.env.GITHUB_OAUTH_REDIRECT_URI ||
          (process.env.APP_URL
            ? `${process.env.APP_URL}/auth/github/callback`
            : 'http://localhost:3000/auth/github/callback')
      ),
    GITHUB_APP_ID: z.coerce.number().int().positive().optional(),
    GITHUB_APP_SLUG: z.string().optional(),
    GITHUB_APP_CLIENT_ID: z.string().optional().default(''),
    GITHUB_APP_CLIENT_SECRET: z.string().optional().default(''),
    GITHUB_APP_PRIVATE_KEY: z.string().optional().default(''),
    GITHUB_APP_WEBHOOK_SECRET: z.string().optional().default(''),
    GITHUB_WEBHOOK_SECRET: z
      .string()
      .optional()
      .default(
        () => process.env.GITHUB_WEBHOOK_SECRET || process.env.GITHUB_APP_WEBHOOK_SECRET || ''
      ),
    AI_PROVIDER: z.string().optional(),
    GEMINI_API_KEY: z.string().optional().default(''),
    SESSION_COOKIE_NAME: z.string().default('career_hub_session'),
    SESSION_COOKIE_SECRET: z
      .string()
      .optional()
      .default(() => process.env.SESSION_COOKIE_SECRET || process.env.AUTH_SECRET || ''),
    APP_SECRET: z
      .string()
      .optional()
      .default(() => process.env.AUTH_SECRET || process.env.SESSION_SECRET || ''),
    SESSION_TTL_SECONDS: z.coerce.number().int().positive().default(604800),
    APP_URL: z.string().default('http://localhost:3000'),
    OAUTH_ISSUER_URL: z
      .string()
      .default(
        () => process.env.OAUTH_ISSUER_URL || process.env.APP_URL || 'http://localhost:3000'
      ),
    OAUTH_RESOURCE_URL: z
      .string()
      .default(
        () =>
          process.env.OAUTH_RESOURCE_URL ||
          process.env.MCP_BASE_URL ||
          (process.env.APP_URL ? `${process.env.APP_URL}/mcp` : 'http://localhost:3000/mcp')
      ),
    OAUTH_ACCESS_TOKEN_TTL_SECONDS: z.coerce.number().int().positive().default(3600),
    OAUTH_REFRESH_TOKEN_TTL_SECONDS: z.coerce.number().int().positive().default(2592000),
    OAUTH_AUTH_CODE_TTL_SECONDS: z.coerce.number().int().positive().default(300),

    // CORS origin allowlist for authenticated extension API traffic (P15-002).
    // Comma-separated list of exact origins permitted to make credentialed
    // requests to /api/extension/*. In production this MUST be explicitly
    // configured (e.g. the web app origin + chrome-extension://<id> origins).
    // Wildcards are not honored. Loopback dev origins are allowed only in
    // non-production environments.
    EXTENSION_ALLOWED_ORIGINS: z.string().optional().default(''),

    // Job Board API Configuration (comma-separated board tokens / site names)
    // Example: GREENHOUSE_BOARDS=stripe,github,vercel
    // Example: LEVER_SITES=leverdemo,notion,figma
    GREENHOUSE_BOARDS: z.string().optional().default(''),
    LEVER_SITES: z.string().optional().default(''),
    JOB_BOARD_FETCH_TIMEOUT_MS: z.coerce.number().int().positive().default(8000),
    JOB_FRESHNESS_DAYS: z.coerce.number().int().positive().default(30),
  })
  .superRefine((data, ctx) => {
    for (const { name, message } of approvalSecretIssues(data)) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: [name], message });
    }
    if (data.NODE_ENV === 'production' && !data.ENCRYPTION_MASTER_KEY) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'ENCRYPTION_MASTER_KEY is mandatory in production environment',
        path: ['ENCRYPTION_MASTER_KEY'],
      });
    }

    if (data.ENCRYPTION_MASTER_KEY) {
      const isHex = /^[0-9a-fA-F]{64}$/.test(data.ENCRYPTION_MASTER_KEY);
      const isB64 =
        /^[A-Za-z0-9+/_-]{43,44}={0,2}$/.test(data.ENCRYPTION_MASTER_KEY) &&
        Buffer.from(data.ENCRYPTION_MASTER_KEY, 'base64').length === 32;

      if (!isHex && !isB64) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message:
            'ENCRYPTION_MASTER_KEY must be a 32-byte key encoded as 64 hex characters or 44 base64 characters',
          path: ['ENCRYPTION_MASTER_KEY'],
        });
      }
    }
  });

const parsedEnv = envSchema.safeParse(process.env);

if (!parsedEnv.success) {
  console.error('Invalid environment variables:', parsedEnv.error.format());
  process.exit(1);
}

/** @type {AppConfig} */
export const config = parsedEnv.data;
