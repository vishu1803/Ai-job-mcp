import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  firstHeaderToken,
  getAllowedPublicHostnames,
  getAllowedPublicOrigins,
  getAllowedOAuthResourceUrls,
  resolvePublicOrigin,
} from '../../src/security/public-origins.js';

describe('Public Origins & Multi-Domain Policy', () => {
  it('extracts first comma-separated header token cleanly', () => {
    assert.equal(firstHeaderToken('https, https'), 'https');
    assert.equal(firstHeaderToken(['aicareershub.tech, proxy.internal']), 'aicareershub.tech');
    assert.equal(firstHeaderToken(undefined), '');
  });

  it('includes configured APP_URL and aicareershub.tech domains in allowed origins and hostnames', () => {
    const origins = getAllowedPublicOrigins({ APP_URL: 'https://custom.example.test' });
    assert.equal(origins.has('https://aicareershub.tech'), true);
    assert.equal(origins.has('https://www.aicareershub.tech'), true);
    assert.equal(origins.has('https://staging.aicareershub.tech'), true);
    assert.equal(origins.has('https://dev.aicareershub.tech'), true);
    assert.equal(origins.has('https://custom.example.test'), true);

    const hosts = getAllowedPublicHostnames({ APP_URL: 'https://custom.example.test' });
    assert.equal(hosts.has('aicareershub.tech'), true);
    assert.equal(hosts.has('staging.aicareershub.tech'), true);
    assert.equal(hosts.has('custom.example.test'), true);
  });

  it('resolves trusted origins from forwarded headers and rejects untrusted Host headers', () => {
    const trustedReq = {
      protocol: 'http',
      headers: {
        host: 'internal-runtime:3000',
        'x-forwarded-host': 'aicareershub.tech',
        'x-forwarded-proto': 'https, http',
      },
    };
    assert.equal(
      resolvePublicOrigin(trustedReq, { APP_URL: 'https://aicareershub.tech' }),
      'https://aicareershub.tech'
    );

    const untrustedReq = {
      protocol: 'https',
      headers: { host: 'attacker.example.com' },
    };
    assert.equal(
      resolvePublicOrigin(untrustedReq, { APP_URL: 'https://aicareershub.tech' }),
      'https://aicareershub.tech'
    );
  });

  it('builds canonical allowed MCP resource URLs', () => {
    const resources = getAllowedOAuthResourceUrls({
      OAUTH_RESOURCE_URL: 'https://aicareershub.tech/mcp/',
    });
    assert.equal(resources.has('https://aicareershub.tech/mcp'), true);
    assert.equal(resources.has('https://staging.aicareershub.tech/mcp'), true);
  });
});
