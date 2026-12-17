import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import {
  encodeAmplifySecretsBundle,
  decodeAmplifySecretsBundle,
  applyAmplifySecretsBundle,
} from '../../src/config/amplify-secrets-bundle.js';
import { encryptSecret } from '../../src/security/encryption.js';
import { hydrateAmplifyRuntimeSecrets } from '../../src/config/runtime-secrets.js';

describe('Amplify Compact Secrets Bundle Codec', () => {
  it('round-trips hex secrets, PKCS#1 RSA private key PEM, and string values cleanly', () => {
    const { privateKey } = crypto.generateKeyPairSync('rsa', {
      modulusLength: 2048,
      privateKeyEncoding: { type: 'pkcs1', format: 'pem' },
      publicKeyEncoding: { type: 'pkcs1', format: 'pem' },
    });

    const hexSecrets = {
      ENCRYPTION_MASTER_KEY: crypto.randomBytes(32).toString('hex'),
      ACTION_APPROVAL_HMAC_SECRET: crypto.randomBytes(32).toString('hex'),
      CAREER_HUB_APPROVAL_SECRET: crypto.randomBytes(32).toString('hex'),
    };
    const strings = {
      GITHUB_CLIENT_ID: 'Iv1.testclient12345',
      GITHUB_APP_ID: '123456',
    };

    const encoded = encodeAmplifySecretsBundle({
      strings,
      hexSecrets,
      privateKey: { key: 'GITHUB_APP_PRIVATE_KEY', pem: privateKey },
    });

    const decoded = decodeAmplifySecretsBundle(encoded);
    assert.equal(decoded.ENCRYPTION_MASTER_KEY, hexSecrets.ENCRYPTION_MASTER_KEY);
    assert.equal(decoded.ACTION_APPROVAL_HMAC_SECRET, hexSecrets.ACTION_APPROVAL_HMAC_SECRET);
    assert.equal(decoded.CAREER_HUB_APPROVAL_SECRET, hexSecrets.CAREER_HUB_APPROVAL_SECRET);
    assert.equal(decoded.GITHUB_CLIENT_ID, strings.GITHUB_CLIENT_ID);
    assert.equal(decoded.GITHUB_APP_ID, strings.GITHUB_APP_ID);
    assert.equal(decoded.GITHUB_APP_PRIVATE_KEY.trim(), privateKey.trim());
    assert.ok(encoded.startsWith('z1:'));
    assert.ok(encoded.length < privateKey.length + 180);
  });

  it('applies bundle entries without overwriting explicitly set env variables', () => {
    const bundle = encodeAmplifySecretsBundle({
      strings: {
        GITHUB_CLIENT_ID: 'from-bundle',
        GITHUB_APP_SLUG: 'bundle-slug',
      },
    });
    const env = {
      AMPLIFY_SECRETS_BUNDLE: bundle,
      GITHUB_CLIENT_ID: 'explicit-override',
      GITHUB_APP_SLUG: '',
    };

    const result = applyAmplifySecretsBundle(env);
    assert.equal(result.applied, 1);
    assert.equal(env.GITHUB_CLIENT_ID, 'explicit-override');
    assert.equal(env.GITHUB_APP_SLUG, 'bundle-slug');
  });

  it('hydrates and decrypts missing runtime secrets from app_runtime_secrets in Amplify mode', async () => {
    const masterKey = crypto.randomBytes(32).toString('hex');
    const { privateKey } = crypto.generateKeyPairSync('rsa', {
      modulusLength: 2048,
      privateKeyEncoding: { type: 'pkcs1', format: 'pem' },
      publicKeyEncoding: { type: 'pkcs1', format: 'pem' },
    });
    const encryptedValue = encryptSecret(privateKey, { key: masterKey });

    const mockDatabase = {
      select() {
        return {
          from() {
            return {
              where() {
                return Promise.resolve([{ name: 'GITHUB_APP_PRIVATE_KEY', encryptedValue }]);
              },
            };
          },
        };
      },
    };

    const env = {
      AMPLIFY_BACKEND_BRANCH_ARN:
        'arn:aws:amplifygen3:us-east-1:123456789012:app/a/environment/preview/branch/b',
      AMPLIFY_DATABASE_HOST: 'relay.example.aws',
      AMPLIFY_DATABASE_PORT: '5432',
      AMPLIFY_DATABASE_NAME: 'amplify',
    };
    const configuration = {
      ENCRYPTION_MASTER_KEY: masterKey,
      GITHUB_APP_PRIVATE_KEY: '',
    };

    const result = await hydrateAmplifyRuntimeSecrets({
      database: mockDatabase,
      env,
      configuration,
    });

    assert.deepEqual(result.hydrated, ['GITHUB_APP_PRIVATE_KEY']);
    assert.equal(env.GITHUB_APP_PRIVATE_KEY, privateKey);
    assert.equal(configuration.GITHUB_APP_PRIVATE_KEY, privateKey);
  });
});
