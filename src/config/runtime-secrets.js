/**
 * @file Server-Side Encrypted Runtime Secret Hydration.
 *
 * Restores bulky cryptographic credentials (such as the 2048-bit RSA GitHub App
 * private key) encrypted with AES-256-GCM inside PostgreSQL (`app_runtime_secrets`)
 * so serverless deployments remain comfortably under AWS Lambda's 4 KB total
 * environment variable quota.
 */

import { inArray } from 'drizzle-orm';
import { db as defaultDb } from '../db/index.js';
import { appRuntimeSecrets } from '../db/schema.js';
import { isAmplifyDeployedDatabase } from '../db/amplify-connector.js';
import { config as defaultConfig } from './env.js';
import { decryptSecret } from '../security/encryption.js';
import { logger } from '../utils/logger.js';

const HYDRATED_SECRET_NAMES = ['GITHUB_APP_PRIVATE_KEY'];

/**
 * Loads missing runtime secrets from `app_runtime_secrets` when running in an
 * Amplify Gen 3 deployment without altering local dev/test behavior.
 *
 * @param {object} [options={}]
 * @param {import('drizzle-orm/node-postgres').NodePgDatabase|null} [options.database]
 * @param {NodeJS.ProcessEnv} [options.env=process.env]
 * @param {Record<string, unknown>} [options.configuration=defaultConfig]
 * @param {boolean} [options.force=false]
 * @returns {Promise<{ hydrated: string[] }>}
 */
export async function hydrateAmplifyRuntimeSecrets({
  database = defaultDb,
  env = process.env,
  configuration = defaultConfig,
  force = false,
} = {}) {
  const missingNames = HYDRATED_SECRET_NAMES.filter((name) => !configuration[name] && !env[name]);

  if (missingNames.length === 0) {
    return { hydrated: [] };
  }

  if (!force && !isAmplifyDeployedDatabase(env)) {
    return { hydrated: [] };
  }

  try {
    const rows = await database
      .select({
        name: appRuntimeSecrets.name,
        encryptedValue: appRuntimeSecrets.encryptedValue,
      })
      .from(appRuntimeSecrets)
      .where(inArray(appRuntimeSecrets.name, missingNames));

    const hydrated = [];
    for (const row of rows) {
      if (!row?.name || !row?.encryptedValue) continue;
      const plaintext = decryptSecret(row.encryptedValue, {
        key: configuration.ENCRYPTION_MASTER_KEY,
      });
      if (typeof plaintext === 'string' && plaintext.length > 0) {
        env[row.name] = plaintext;
        configuration[row.name] = plaintext;
        hydrated.push(row.name);
      }
    }

    if (hydrated.length > 0) {
      logger.info({ secrets: hydrated }, 'Hydrated encrypted Amplify runtime secrets');
    }
    return { hydrated };
  } catch (err) {
    logger.warn(
      { code: err?.code, message: err?.message },
      'Unable to hydrate optional Amplify runtime secrets from database'
    );
    return { hydrated: [] };
  }
}
