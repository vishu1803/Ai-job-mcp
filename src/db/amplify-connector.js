/**
 * @file AWS Amplify Gen 3 Managed PostgreSQL Connector Adapter.
 *
 * Bridges Drizzle ORM / node-postgres with `@aws-amplifygen3/db-js` when running
 * inside an AWS Amplify Gen 3 deployment or `aws amplifygen3 local run`, while
 * leaving standard `DATABASE_URL` local/CI/external-Postgres behavior unchanged.
 */

import { createDatabaseConnector } from '@aws-amplifygen3/db-js';

const AMPLIFY_RELAY_USER = 'amplify_admin';
const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '::1', '[::1]', '0.0.0.0']);

function isLoopbackHttpUrl(raw) {
  if (!raw || typeof raw !== 'string') return false;
  try {
    const parsed = new URL(raw);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false;
    const host = parsed.hostname.toLowerCase();
    return LOOPBACK_HOSTS.has(host) || host.endsWith('.localhost');
  } catch {
    return false;
  }
}

/**
 * Returns true when deployed Amplify Gen 3 Postgres relay env vars are active
 * and no explicit `DATABASE_URL` overrides them.
 *
 * @param {NodeJS.ProcessEnv} [env=process.env]
 * @returns {boolean}
 */
export function isAmplifyDeployedDatabase(env = process.env) {
  return Boolean(
    !env.DATABASE_URL &&
    env.AMPLIFY_BACKEND_BRANCH_ARN &&
    env.AMPLIFY_DATABASE_HOST &&
    env.AMPLIFY_DATABASE_PORT &&
    env.AMPLIFY_DATABASE_NAME
  );
}

/**
 * Returns true when `aws amplifygen3 local run` backend env is active
 * without an explicit `DATABASE_URL` or deployed branch ARN.
 *
 * @param {NodeJS.ProcessEnv} [env=process.env]
 * @returns {boolean}
 */
export function isAmplifyLocalDatabase(env = process.env) {
  return Boolean(
    !env.DATABASE_URL &&
    !env.AMPLIFY_BACKEND_BRANCH_ARN &&
    env.AMPLIFY_BACKEND_URL &&
    isLoopbackHttpUrl(env.AMPLIFY_BACKEND_URL)
  );
}

let sharedConnector = null;

const RELAY_ENV_KEYS = [
  'AMPLIFY_BACKEND_BRANCH_ARN',
  'AMPLIFY_DATABASE_HOST',
  'AMPLIFY_DATABASE_PORT',
  'AMPLIFY_DATABASE_NAME',
  'AMPLIFY_BACKEND_URL',
];

function createConnectorWithEnv(env, createConnector = createDatabaseConnector) {
  const options = {
    branchArn: env.AMPLIFY_BACKEND_BRANCH_ARN,
    backendUrl: env.AMPLIFY_BACKEND_URL,
  };
  if (env === process.env) {
    return createConnector(options);
  }

  // @aws-amplifygen3/db-js reads AMPLIFY_DATABASE_* directly from process.env during construction.
  const previous = new Map();
  for (const key of RELAY_ENV_KEYS) {
    previous.set(key, Object.hasOwn(process.env, key) ? process.env[key] : undefined);
    if (env[key] === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = env[key];
    }
  }
  try {
    return createConnector(options);
  } finally {
    for (const [key, val] of previous.entries()) {
      if (val === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = val;
      }
    }
  }
}

function getSharedConnector(env = process.env, createConnector = createDatabaseConnector) {
  if (env !== process.env || createConnector !== createDatabaseConnector) {
    return createConnectorWithEnv(env, createConnector);
  }
  if (!sharedConnector) {
    sharedConnector = createConnectorWithEnv(env, createConnector);
  }
  return sharedConnector;
}

/**
 * Resets cached connector instance (for testing).
 */
export function resetAmplifyConnectorCache() {
  sharedConnector = null;
}

/**
 * Returns non-PII, credential-free metadata for Amplify Postgres diagnostics.
 *
 * @param {object} params
 * @param {NodeJS.ProcessEnv} [params.env=process.env]
 * @param {number} params.poolMin
 * @param {number} params.poolMax
 * @returns {object}
 */
export function getAmplifySanitizedDbInfo({ env = process.env, poolMin, poolMax } = {}) {
  const parsedPort = Number.parseInt(env.AMPLIFY_DATABASE_PORT || '5432', 10);
  return {
    protocol: 'postgres',
    host: env.AMPLIFY_DATABASE_HOST || 'amplify-local',
    port: Number.isFinite(parsedPort) ? parsedPort : 5432,
    database: env.AMPLIFY_DATABASE_NAME || 'postgres',
    user: AMPLIFY_RELAY_USER,
    ssl: isAmplifyDeployedDatabase(env),
    poolMin,
    poolMax,
  };
}

/**
 * Builds synchronous `pg.Pool` options for a deployed Amplify backend branch.
 * Credentials are minted lazily via AWS Sign-In on connection open/refresh.
 *
 * @param {object} [overrides={}]
 * @param {object} [options={}]
 * @param {NodeJS.ProcessEnv} [options.env=process.env]
 * @param {number} [options.poolMin=1]
 * @param {number} [options.poolMax=5]
 * @returns {import('pg').PoolConfig}
 */
export function getAmplifyPoolConfig(
  overrides = {},
  { env = process.env, poolMin = 1, poolMax = 5 } = {}
) {
  const connector = getSharedConnector(env);
  const port = Number.parseInt(env.AMPLIFY_DATABASE_PORT || '5432', 10);

  return {
    host: env.AMPLIFY_DATABASE_HOST,
    port: Number.isFinite(port) ? port : 5432,
    user: AMPLIFY_RELAY_USER,
    database: env.AMPLIFY_DATABASE_NAME,
    password: async () => (await connector.credentials()).password,
    ssl: { rejectUnauthorized: true },
    min: poolMin,
    max: Math.min(poolMax, 5),
    idleTimeoutMillis: 30000,
    connectionTimeoutMillis: 15000,
    keepAlive: true,
    keepAliveInitialDelayMillis: 10000,
    ...overrides,
  };
}

/**
 * Resolves `pg.Pool` options asynchronously for `aws amplifygen3 local run`.
 *
 * @param {object} [overrides={}]
 * @param {NodeJS.ProcessEnv} [env=process.env]
 * @returns {Promise<import('pg').PoolConfig>}
 */
export async function resolveAmplifyLocalPoolConfig(overrides = {}, env = process.env) {
  const connector = getSharedConnector(env);
  const baseConfig = await connector.pgConfig();
  return {
    ...baseConfig,
    keepAlive: true,
    keepAliveInitialDelayMillis: 10000,
    ...overrides,
  };
}
