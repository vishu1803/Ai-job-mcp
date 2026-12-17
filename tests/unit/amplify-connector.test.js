import { describe, it, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import {
  isAmplifyDeployedDatabase,
  isAmplifyLocalDatabase,
  getAmplifySanitizedDbInfo,
  getAmplifyPoolConfig,
  resetAmplifyConnectorCache,
} from '../../src/db/amplify-connector.js';

describe('Amplify Gen 3 Database Connector Adapter', () => {
  afterEach(() => {
    resetAmplifyConnectorCache();
  });

  it('detects deployed Amplify database only when DATABASE_URL is absent and relay env vars are set', () => {
    const deployedEnv = {
      AMPLIFY_BACKEND_BRANCH_ARN:
        'arn:aws:amplifygen3:us-east-1:123456789012:app/test/environment/preview/branch/main',
      AMPLIFY_DATABASE_HOST: 'relay.example.aws',
      AMPLIFY_DATABASE_PORT: '5432',
      AMPLIFY_DATABASE_NAME: 'postgres',
    };
    assert.equal(isAmplifyDeployedDatabase(deployedEnv), true);
    assert.equal(
      isAmplifyDeployedDatabase({ ...deployedEnv, DATABASE_URL: 'postgres://localhost/db' }),
      false
    );
    assert.equal(isAmplifyDeployedDatabase({}), false);
  });

  it('detects local Amplify backend only on loopback AMPLIFY_BACKEND_URL without branch ARN', () => {
    assert.equal(isAmplifyLocalDatabase({ AMPLIFY_BACKEND_URL: 'http://127.0.0.1:4123' }), true);
    assert.equal(isAmplifyLocalDatabase({ AMPLIFY_BACKEND_URL: 'https://abc.amplify.aws' }), false);
    assert.equal(
      isAmplifyLocalDatabase({
        AMPLIFY_BACKEND_URL: 'http://127.0.0.1:4123',
        AMPLIFY_BACKEND_BRANCH_ARN: 'arn:aws:amplifygen3:us-east-1:1:app/a/environment/e/branch/b',
      }),
      false
    );
  });

  it('returns sanitized connection metadata with zero secret fields', () => {
    const info = getAmplifySanitizedDbInfo({
      env: {
        AMPLIFY_BACKEND_BRANCH_ARN:
          'arn:aws:amplifygen3:us-east-1:123456789012:app/test/environment/prod/branch/prod',
        AMPLIFY_DATABASE_HOST: 'pg-relay.internal',
        AMPLIFY_DATABASE_PORT: '6432',
        AMPLIFY_DATABASE_NAME: 'appdb',
      },
      poolMin: 1,
      poolMax: 5,
    });

    assert.deepEqual(info, {
      protocol: 'postgres',
      host: 'pg-relay.internal',
      port: 6432,
      database: 'appdb',
      user: 'amplify_admin',
      ssl: true,
      poolMin: 1,
      poolMax: 5,
    });
    assert.equal(/** @type {any} */ (info).password, undefined);
  });

  it('builds synchronous pg.Pool options with strict TLS and async token password callback', () => {
    const poolConfig = getAmplifyPoolConfig(
      { max: 3 },
      {
        env: {
          AMPLIFY_BACKEND_BRANCH_ARN:
            'arn:aws:amplifygen3:us-east-1:123456789012:app/test/environment/prod/branch/prod',
          AMPLIFY_DATABASE_HOST: 'pg-relay.internal',
          AMPLIFY_DATABASE_PORT: '5432',
          AMPLIFY_DATABASE_NAME: 'postgres',
        },
        poolMin: 1,
        poolMax: 10,
      }
    );

    assert.equal(poolConfig.host, 'pg-relay.internal');
    assert.equal(poolConfig.port, 5432);
    assert.equal(poolConfig.user, 'amplify_admin');
    assert.equal(poolConfig.database, 'postgres');
    assert.equal(typeof poolConfig.password, 'function');
    assert.deepEqual(poolConfig.ssl, { rejectUnauthorized: true });
    assert.equal(poolConfig.max, 3);
  });
});
