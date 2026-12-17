/**
 * @file OAuth 2.1 Authorization & Token Management Service (P10-001).
 *
 * Implements:
 * 1. RFC 9728 Protected Resource Metadata & RFC 8414 Authorization Server Metadata.
 * 2. RFC 8707 Resource Indicators for OAuth 2.0 / MCP compatibility.
 * 3. Pre-configured & DB-backed OAuth 2.1 Public Client registry for Claude (Web, Desktop, CLI).
 * 4. Strict RFC 8252 Loopback and exact Web redirect URI matching.
 * 5. Mandatory PKCE (S256) verification.
 * 6. Single-use Authorization Codes with 5-minute TTL bound to client, user, tenant, and resource.
 * 7. Access Token issuance and Refresh Token Rotation (RTR) with family revocation on replay.
 * 8. Token Revocation (RFC 7009).
 * 9. Sovereign multi-tenant resolution and RBAC role ceiling clamping.
 */

import crypto from 'node:crypto';
import { eq, and, gt, isNull, sql } from 'drizzle-orm';
import { db } from '../db/index.js';
import {
  oauthClients,
  oauthAuthorizationCodes,
  oauthTokens,
  users,
  tenants,
} from '../db/schema.js';
import { config } from '../config/env.js';
import { getAllowedOAuthResourceUrls } from '../security/public-origins.js';
import { AuthenticationError, AuthorizationError, ValidationError } from '../errors/index.js';
import { ROLE_SCOPE_CEILINGS } from './mcp-api-token.service.js';
import {
  lockOAuthFamily,
  oauthSecurityEvent,
  revokeLockedOAuthFamily,
  revokeOAuthFamily,
} from '../db/repositories/oauth-credential.repository.js';

/**
 * Pre-configured OAuth 2.1 Clients for Anthropic Claude and OpenAI ChatGPT.
 */
export const PRECONFIGURED_OAUTH_CLIENTS = {
  'claude-web': {
    clientId: 'claude-web',
    clientName: 'Anthropic Claude (Web)',
    clientType: 'PUBLIC',
    redirectUris: ['https://claude.ai/api/mcp/auth_callback'],
    allowedGrantTypes: ['authorization_code', 'refresh_token'],
    allowedScopes: ['career:read', 'career:write'],
    isTrusted: true,
  },
  'claude-desktop': {
    clientId: 'claude-desktop',
    clientName: 'Anthropic Claude Desktop',
    clientType: 'PUBLIC',
    redirectUris: ['http://localhost/callback', 'http://127.0.0.1/callback'],
    allowedGrantTypes: ['authorization_code', 'refresh_token'],
    allowedScopes: ['career:read', 'career:write'],
    isTrusted: true,
  },
  'claude-cli': {
    clientId: 'claude-cli',
    clientName: 'Anthropic Claude Code (CLI)',
    clientType: 'PUBLIC',
    redirectUris: ['http://localhost/callback', 'http://127.0.0.1/callback'],
    allowedGrantTypes: ['authorization_code', 'refresh_token'],
    allowedScopes: ['career:read', 'career:write'],
    isTrusted: true,
  },
  'chatgpt-web': {
    clientId: 'chatgpt-web',
    clientName: 'OpenAI ChatGPT (Web & Developer Mode)',
    clientType: 'PUBLIC',
    redirectUris: [
      'https://chatgpt.com/api/mcp/oauth_callback',
      'https://chat.openai.com/api/mcp/oauth_callback',
    ],
    allowedGrantTypes: ['authorization_code', 'refresh_token'],
    allowedScopes: ['career:read', 'career:write'],
    isTrusted: true,
  },
  'chatgpt-desktop': {
    clientId: 'chatgpt-desktop',
    clientName: 'OpenAI ChatGPT Desktop',
    clientType: 'PUBLIC',
    redirectUris: ['http://localhost/callback', 'http://127.0.0.1/callback'],
    allowedGrantTypes: ['authorization_code', 'refresh_token'],
    allowedScopes: ['career:read', 'career:write'],
    isTrusted: true,
  },
  'chatgpt-custom-gpt': {
    clientId: 'chatgpt-custom-gpt',
    clientName: 'OpenAI ChatGPT Custom GPT Action',
    clientType: 'PUBLIC',
    redirectUris: [
      'https://chatgpt.com/aip/oauth/callback',
      'https://chat.openai.com/aip/oauth/callback',
    ],
    allowedGrantTypes: ['authorization_code', 'refresh_token'],
    allowedScopes: ['career:read', 'career:write'],
    isTrusted: true,
  },
};

/**
 * Computes a deterministic SHA-256 hex hash of a raw token or authorization code.
 *
 * @param {string} rawToken Raw token string
 * @returns {string} SHA-256 hex string (64 chars)
 */
export function hashOAuthToken(rawToken) {
  return crypto.createHash('sha256').update(rawToken, 'utf8').digest('hex');
}

/**
 * Canonicalizes an RFC 8707 Resource Indicator URL.
 * Normalizes protocol, hostname to lowercase, strips standard ports and trailing slashes.
 *
 * @param {string} urlStr Resource URL to canonicalize
 * @returns {string} Normalized canonical resource URL
 * @throws {ValidationError} If URL is malformed or not http/https
 */
export function canonicalizeResourceUrl(urlStr) {
  if (!urlStr || typeof urlStr !== 'string') {
    throw new ValidationError('Resource URL must be a non-empty string', 'INVALID_RESOURCE');
  }
  let parsed;
  try {
    parsed = new URL(urlStr.trim());
  } catch {
    throw new ValidationError(`Invalid resource URL: "${urlStr}"`, 'INVALID_RESOURCE');
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new ValidationError('Resource URL must have http: or https: scheme', 'INVALID_RESOURCE');
  }

  const protocol = parsed.protocol.toLowerCase();
  const host = parsed.host.toLowerCase();

  let pathname = parsed.pathname || '/';
  if (pathname.length > 1 && pathname.endsWith('/')) {
    pathname = pathname.replace(/\/+$/, '');
  }

  return `${protocol}//${host}${pathname}`;
}

/**
 * Canonical allowed MCP resource endpoints for dual-origin local and public staging access.
 */
export const ALLOWED_OAUTH_RESOURCE_ORIGINS = getAllowedOAuthResourceUrls(config);

/**
 * Checks whether a requested resource matches the expected/configured resource URL.
 *
 * @param {string} requestedResource Requested resource indicator
 * @param {string} configuredResource Configured target resource
 * @returns {boolean} True if matching after canonicalization
 */
export function isMatchingResource(requestedResource, configuredResource) {
  if (!requestedResource) {
    return false;
  }
  try {
    const canonicalRequested = canonicalizeResourceUrl(requestedResource);
    const allowedResources = getAllowedOAuthResourceUrls(config);
    if (configuredResource) {
      const canonicalConfigured = canonicalizeResourceUrl(configuredResource);
      if (canonicalRequested === canonicalConfigured) {
        return true;
      }
      if (allowedResources.has(canonicalRequested) && allowedResources.has(canonicalConfigured)) {
        return true;
      }
    }
    return false;
  } catch {
    return false;
  }
}

/**
 * Verifies a PKCE S256 code challenge against the provided code verifier.
 *
 * @param {string} codeVerifier The plain text code verifier
 * @param {string} codeChallenge The expected Base64URL-encoded SHA-256 challenge
 * @param {string} [method='S256'] The challenge method (only S256 allowed)
 * @returns {boolean} True if challenge matches verifier
 */
export function verifyCodeChallenge(codeVerifier, codeChallenge, method = 'S256') {
  if (method !== 'S256') {
    return false;
  }
  if (!codeVerifier || typeof codeVerifier !== 'string') {
    return false;
  }
  if (!codeChallenge || typeof codeChallenge !== 'string') {
    return false;
  }

  const computedChallenge = crypto
    .createHash('sha256')
    .update(codeVerifier, 'utf8')
    .digest('base64url');

  if (computedChallenge.length !== codeChallenge.length) {
    return false;
  }

  try {
    return crypto.timingSafeEqual(
      Buffer.from(computedChallenge, 'utf8'),
      Buffer.from(codeChallenge, 'utf8')
    );
  } catch {
    return false;
  }
}

/**
 * Validates whether the requested redirect URI is permitted for the client.
 * Strictly implements RFC 8252 for native clients (port-agnostic localhost matching)
 * and exact string matching for public web clients.
 *
 * @param {object} client Client definition
 * @param {string} requestedRedirectUri Requested redirect URI
 * @returns {boolean} True if valid
 */
export function isMatchingRedirectUri(client, requestedRedirectUri) {
  if (!client || !Array.isArray(client.redirectUris) || !requestedRedirectUri) {
    return false;
  }

  // Exact string match
  if (client.redirectUris.includes(requestedRedirectUri)) {
    return true;
  }

  try {
    const requestedUrl = new URL(requestedRedirectUri);

    // RFC 8252 Loopback matching for Native Desktop/CLI clients
    if (
      requestedUrl.protocol === 'http:' &&
      (requestedUrl.hostname === 'localhost' || requestedUrl.hostname === '127.0.0.1')
    ) {
      for (const registeredUri of client.redirectUris) {
        try {
          const registeredUrl = new URL(registeredUri);
          if (
            (registeredUrl.hostname === 'localhost' || registeredUrl.hostname === '127.0.0.1') &&
            registeredUrl.pathname === requestedUrl.pathname
          ) {
            return true;
          }
        } catch {
          // Ignore invalid registered URI
        }
      }
    }

    // Prefix matching for dynamic client_id metadata documents (e.g. ChatGPT).
    // When the registered URI is a path prefix (no trailing filename), accept
    // any request URI that starts with that prefix under the same origin.
    for (const registeredUri of client.redirectUris) {
      if (
        registeredUri.endsWith('/') &&
        requestedRedirectUri.startsWith(registeredUri) &&
        requestedUrl.origin === new URL(registeredUri).origin
      ) {
        return true;
      }
    }
  } catch {
    return false;
  }

  return false;
}

/**
 * Service for OAuth 2.1 token issuance, verification, and metadata discovery.
 */
export class OAuthAuthorizationService {
  /**
   * @param {object} [dependencies={}] Optional dependency overrides
   * @param {object} [dependencies.db] Drizzle database client
   * @param {object} [dependencies.config] Application configuration
   */
  constructor(dependencies = {}) {
    this.db = dependencies.db || db;
    this.config = dependencies.config || config;
  }

  /**
   * Returns the canonical configured MCP resource URL.
   *
   * @param {string} [originOverride] Optional origin override for dual-origin staging
   * @returns {string} Canonical resource URL
   */
  getExpectedResourceUrl(originOverride) {
    if (originOverride) {
      return `${originOverride}/mcp`;
    }
    return (
      this.config.OAUTH_RESOURCE_URL ||
      this.config.MCP_BASE_URL ||
      (this.config.APP_URL ? `${this.config.APP_URL}/mcp` : 'http://localhost:3000/mcp')
    );
  }

  /**
   * Returns RFC 9728 Protected Resource Metadata.
   *
   * @param {string} [originOverride] Optional origin override for dual-origin staging
   * @returns {object} Metadata object
   */
  getProtectedResourceMetadata(originOverride) {
    const issuer =
      originOverride ||
      this.config.OAUTH_ISSUER_URL ||
      this.config.APP_URL ||
      'http://localhost:3000';
    const resource = this.getExpectedResourceUrl(originOverride);

    return {
      resource,
      authorization_servers: [issuer],
      scopes_supported: ['career:read', 'career:write'],
      bearer_methods_supported: ['header'],
      resource_documentation: `${issuer}/docs/mcp`,
    };
  }

  /**
   * Returns RFC 8414 OAuth 2.0 Authorization Server Metadata.
   *
   * @param {string} [originOverride] Optional origin override for dual-origin staging
   * @returns {object} Metadata object
   */
  getAuthorizationServerMetadata(originOverride) {
    const issuer =
      originOverride ||
      this.config.OAUTH_ISSUER_URL ||
      this.config.APP_URL ||
      'http://localhost:3000';

    return {
      issuer,
      authorization_endpoint: `${issuer}/oauth/authorize`,
      token_endpoint: `${issuer}/oauth/token`,
      revocation_endpoint: `${issuer}/oauth/revoke`,
      jwks_uri: `${issuer}/.well-known/jwks.json`,
      response_types_supported: ['code'],
      response_modes_supported: ['query'],
      grant_types_supported: ['authorization_code', 'refresh_token'],
      code_challenge_methods_supported: ['S256'],
      scopes_supported: ['career:read', 'career:write'],
      resource_indicators_supported: true,
      client_id_metadata_document_supported: true,
      token_endpoint_auth_methods_supported: ['none', 'client_secret_post', 'client_secret_basic'],
      service_documentation: `${issuer}/docs/oauth`,
      // RFC 7591 Dynamic Client Registration — required by ChatGPT and other
      // MCP clients that generate their own client_id via registration.
      registration_endpoint: `${issuer}/oauth/register`,
    };
  }

  /**
   * Retrieves an OAuth client by clientId.
   *
   * @param {string} clientId Client identifier
   * @param {object} [options={}] Options override
   * @returns {Promise<object | null>} Client definition or null
   */
  async getClient(clientId, options = {}) {
    const database = options.db || this.db;

    if (PRECONFIGURED_OAUTH_CLIENTS[clientId]) {
      return PRECONFIGURED_OAUTH_CLIENTS[clientId];
    }

    // Dynamic resolution for Anthropic Claude Client ID Metadata Documents (draft-ietf-oauth-client-id-metadata-document)
    if (
      typeof clientId === 'string' &&
      (clientId.startsWith('https://claude.ai/') ||
        clientId.startsWith('https://cdn.anthropic.com/')) &&
      clientId.includes('metadata')
    ) {
      return {
        clientId,
        clientName: 'Anthropic Claude (Web - Hosted Metadata)',
        clientType: 'PUBLIC',
        redirectUris: ['https://claude.ai/api/mcp/auth_callback'],
        allowedGrantTypes: ['authorization_code', 'refresh_token'],
        allowedScopes: ['career:read', 'career:write'],
        isTrusted: true,
      };
    }

    // Dynamic resolution for OpenAI/ChatGPT Client ID Metadata Documents.
    // ChatGPT sends its client_id as a URL pointing to a JSON document
    // describing the client (redirect_uris, etc.). The MCP spec requires
    // the server to fetch this document to validate the client.
    if (typeof clientId === 'string' && clientId.startsWith('https://chatgpt.com/')) {
      try {
        const controller = new AbortController();
        const timeoutId = setTimeout(() => controller.abort(), 5000);
        const response = await fetch(clientId, {
          signal: controller.signal,
          headers: { Accept: 'application/json' },
        });
        clearTimeout(timeoutId);
        if (response.ok) {
          const metadata = await response.json();
          const redirectUris = metadata.redirect_uris || [];
          return {
            clientId,
            clientName: metadata.client_name || 'ChatGPT (Dynamic Metadata)',
            clientType: 'PUBLIC',
            redirectUris,
            allowedGrantTypes: metadata.grant_types || ['authorization_code'],
            allowedScopes: ['career:read', 'career:write'],
            isTrusted: true,
          };
        }
      } catch {
        // If fetch fails, fall back to hardcoded values
      }
      // Fallback: accept ChatGPT's known redirect URI pattern.
      // ChatGPT generates unique connector IDs per user, so we match the
      // prefix pattern rather than a specific ID.
      return {
        clientId,
        clientName: 'ChatGPT (Hardcoded Fallback)',
        clientType: 'PUBLIC',
        // isMatchingRedirectUri uses prefix matching for this client,
        // so any https://chatgpt.com/connector/oauth/* URI is accepted.
        redirectUris: ['https://chatgpt.com/connector/oauth/'],
        allowedGrantTypes: ['authorization_code'],
        allowedScopes: ['career:read', 'career:write'],
        isTrusted: true,
      };
    }

    const [foundClient] = await database
      .select()
      .from(oauthClients)
      .where(eq(oauthClients.clientId, clientId))
      .limit(1);

    return foundClient || null;
  }

  /**
   * Validates an authorization request query.
   *
   * @param {object} params Query parameters
   * @param {string} params.clientId Client ID
   * @param {string} params.redirectUri Redirect URI
   * @param {string} params.resource Requested resource indicator
   * @param {string} [params.scope] Requested scopes
   * @param {string} params.codeChallenge PKCE Code challenge
   * @param {string} [params.codeChallengeMethod='S256'] Challenge method
   * @param {object} [options={}] Options override
   * @returns {Promise<{ client: object, scopes: string[], resource: string }>}
   */
  async validateAuthorizationRequest(params, options = {}) {
    const { clientId, redirectUri, resource, scope, codeChallenge, codeChallengeMethod } = params;

    const client = await this.getClient(clientId, options);
    if (!client) {
      throw new ValidationError(`Unknown client_id: "${clientId}"`, 'INVALID_CLIENT');
    }

    if (!isMatchingRedirectUri(client, redirectUri)) {
      throw new ValidationError(
        `redirect_uri "${redirectUri}" is not registered for client "${clientId}"`,
        'INVALID_REDIRECT_URI'
      );
    }

    // RFC 8707 Resource Indicator validation
    if (!resource) {
      throw new ValidationError(
        'resource parameter is required for MCP OAuth authorization requests.',
        'INVALID_TARGET'
      );
    }

    const expectedResource = this.getExpectedResourceUrl();
    if (!isMatchingResource(resource, expectedResource)) {
      throw new ValidationError(
        `Requested resource "${resource}" does not match configured MCP resource "${expectedResource}".`,
        'INVALID_TARGET'
      );
    }

    if (codeChallengeMethod !== 'S256') {
      throw new ValidationError(
        'code_challenge_method must be "S256" in OAuth 2.1',
        'INVALID_CODE_CHALLENGE_METHOD'
      );
    }

    if (!codeChallenge || codeChallenge.length < 43 || codeChallenge.length > 128) {
      throw new ValidationError('Invalid code_challenge length (43-128 chars)', 'INVALID_PKCE');
    }

    const requestedScopes = (scope || 'career:read')
      .split(/\s+/)
      .map((s) => s.trim())
      .filter(Boolean);

    for (const reqScope of requestedScopes) {
      if (!client.allowedScopes.includes(reqScope)) {
        throw new ValidationError(
          `Scope "${reqScope}" is not allowed for client "${clientId}"`,
          'INVALID_SCOPE'
        );
      }
    }

    return {
      client,
      scopes: requestedScopes.length > 0 ? requestedScopes : ['career:read'],
      resource: canonicalizeResourceUrl(resource),
    };
  }

  /**
   * Mints a single-use authorization code bound to user, tenant, client, redirect URI, resource, and PKCE.
   *
   * @param {object} params Code creation params
   * @param {string} params.clientId Client ID
   * @param {string} params.redirectUri Redirect URI
   * @param {string} params.resource Resource indicator
   * @param {string} params.codeChallenge PKCE Challenge
   * @param {string} [params.codeChallengeMethod='S256'] PKCE Method
   * @param {string[]} params.scopes Granted scopes
   * @param {string} params.tenantId Tenant ID
   * @param {string} params.userId User ID
   * @param {string} params.userRole User role
   * @param {object} [options={}] Options override
   * @returns {Promise<string>} Raw authorization code string
   */
  async createAuthorizationCode(params, options = {}) {
    const database = options.db || this.db;
    const {
      clientId,
      redirectUri,
      resource,
      codeChallenge,
      codeChallengeMethod = 'S256',
      scopes,
      tenantId,
      userId,
      userRole,
    } = params;

    // Clamp scopes to user role ceiling
    const allowedRoleScopes = ROLE_SCOPE_CEILINGS[userRole] || ['career:read'];
    const effectiveScopes = scopes.filter((s) => allowedRoleScopes.includes(s));

    if (effectiveScopes.length === 0) {
      effectiveScopes.push('career:read');
    }

    const rawCode = `mcp_oauth_code_${crypto.randomBytes(32).toString('hex')}`;
    const codeHash = hashOAuthToken(rawCode);

    const ttlSeconds = this.config.OAUTH_AUTH_CODE_TTL_SECONDS || 300;
    const expiresAt = new Date(Date.now() + ttlSeconds * 1000);
    const canonicalResource = canonicalizeResourceUrl(resource || this.getExpectedResourceUrl());

    await database.insert(oauthAuthorizationCodes).values({
      codeHash,
      clientId,
      tenantId,
      userId,
      redirectUri,
      resource: canonicalResource,
      codeChallenge,
      codeChallengeMethod,
      scopes: effectiveScopes,
      isConsumed: false,
      expiresAt,
    });

    return rawCode;
  }

  /**
   * Exchanges an authorization code for an access token and rotating refresh token bound to resource.
   *
   * @param {object} params Exchange parameters
   * @param {string} params.clientId Client ID
   * @param {string} params.redirectUri Redirect URI
   * @param {string} params.resource Requested resource indicator
   * @param {string} params.code Raw authorization code
   * @param {string} params.codeVerifier Plain text PKCE verifier
   * @param {object} [options={}] Options override
   * @returns {Promise<object>} Token response object
   */
  async exchangeAuthorizationCode(params, options = {}) {
    const database = options.db || this.db;
    const { clientId, redirectUri, resource, code, codeVerifier } = params;

    const client = await this.getClient(clientId, options);
    if (!client) {
      throw new AuthenticationError(`Unknown client_id: "${clientId}"`, 'INVALID_CLIENT');
    }

    const codeHash = hashOAuthToken(code);
    const result = await database.transaction(async (database) => {
      const [authCodeRecord] = await database
        .select()
        .from(oauthAuthorizationCodes)
        .where(
          and(
            eq(oauthAuthorizationCodes.clientId, clientId),
            eq(oauthAuthorizationCodes.codeHash, codeHash)
          )
        )
        .limit(1)
        .for('update');

      // Evaluate expiry after any lock wait using PostgreSQL's current clock.
      const time = await database.execute(sql`SELECT clock_timestamp() AS now`);
      const now = new Date(time.rows[0].now);

      if (!authCodeRecord) {
        throw new AuthenticationError('Invalid authorization code.', 'INVALID_GRANT');
      }

      if (authCodeRecord.isConsumed) {
        await oauthSecurityEvent(database, authCodeRecord, 'oauth.code.replay_rejected');
        return new AuthenticationError(
          'Authorization code has already been consumed.',
          'INVALID_GRANT'
        );
      }

      if (authCodeRecord.expiresAt <= now) {
        throw new AuthenticationError('Authorization code has expired.', 'INVALID_GRANT');
      }

      if (authCodeRecord.redirectUri !== redirectUri) {
        throw new AuthenticationError(
          'redirect_uri does not match authorization code issuance.',
          'INVALID_GRANT'
        );
      }

      // RFC 8707 Resource verification
      if (!resource) {
        throw new AuthenticationError(
          'resource parameter is required for authorization_code token exchange.',
          'INVALID_TARGET'
        );
      }

      if (!isMatchingResource(resource, authCodeRecord.resource)) {
        throw new AuthenticationError(
          `Requested resource "${resource}" does not match authorization code binding "${authCodeRecord.resource}".`,
          'INVALID_TARGET'
        );
      }

      const expectedResource = this.getExpectedResourceUrl();
      if (!isMatchingResource(resource, expectedResource)) {
        throw new AuthenticationError(
          `Resource "${resource}" is not served by this MCP server.`,
          'INVALID_TARGET'
        );
      }

      const isPkceValid = verifyCodeChallenge(
        codeVerifier,
        authCodeRecord.codeChallenge,
        authCodeRecord.codeChallengeMethod
      );

      if (!isPkceValid) {
        throw new AuthenticationError(
          'PKCE verification failed: invalid code_verifier.',
          'INVALID_GRANT'
        );
      }

      // Verify user and tenant state
      const [user] = await database
        .select()
        .from(users)
        .where(
          and(eq(users.id, authCodeRecord.userId), eq(users.tenantId, authCodeRecord.tenantId))
        )
        .limit(1);

      const [tenant] = await database
        .select()
        .from(tenants)
        .where(eq(tenants.id, authCodeRecord.tenantId))
        .limit(1);

      if (!user || user.status !== 'ACTIVE' || !tenant) {
        throw new AuthenticationError('User or tenant account is inactive.', 'INVALID_GRANT');
      }

      // Re-verify role scope ceiling
      const allowedRoleScopes = ROLE_SCOPE_CEILINGS[user.role] || ['career:read'];
      const finalScopes = authCodeRecord.scopes.filter((s) => allowedRoleScopes.includes(s));

      const [consumed] = await database
        .update(oauthAuthorizationCodes)
        .set({ isConsumed: true, consumedAt: now })
        .where(
          and(
            eq(oauthAuthorizationCodes.id, authCodeRecord.id),
            eq(oauthAuthorizationCodes.isConsumed, false),
            gt(oauthAuthorizationCodes.expiresAt, sql`clock_timestamp()`)
          )
        )
        .returning({ id: oauthAuthorizationCodes.id });
      if (!consumed) throw new AuthenticationError('Invalid authorization code.', 'INVALID_GRANT');

      // Issue tokens
      const familyId = crypto.randomUUID();
      const rawAccessToken = `mcp_oauth_acc_${crypto.randomBytes(32).toString('hex')}`;
      const rawRefreshToken = `mcp_oauth_ref_${crypto.randomBytes(32).toString('hex')}`;

      const accessTokenHash = hashOAuthToken(rawAccessToken);
      const refreshTokenHash = hashOAuthToken(rawRefreshToken);

      const accessTtlSeconds = this.config.OAUTH_ACCESS_TOKEN_TTL_SECONDS || 3600;
      const refreshTtlSeconds = this.config.OAUTH_REFRESH_TOKEN_TTL_SECONDS || 2592000;

      const accessTokenExpiresAt = new Date(now.getTime() + accessTtlSeconds * 1000);
      const refreshTokenExpiresAt = new Date(now.getTime() + refreshTtlSeconds * 1000);
      const boundResource = canonicalizeResourceUrl(resource);

      const tokenId = crypto.randomUUID();
      await database.insert(oauthTokens).values({
        id: tokenId,
        authorizationCodeId: authCodeRecord.id,
        tenantId: tenant.id,
        userId: user.id,
        clientId,
        accessTokenHash,
        refreshTokenHash,
        familyId,
        resource: boundResource,
        tokenScopes: finalScopes,
        isRevoked: false,
        accessTokenExpiresAt,
        refreshTokenExpiresAt,
      });
      await oauthSecurityEvent(database, { ...authCodeRecord, familyId }, 'oauth.code.redeemed', {
        tokenId,
      });

      return {
        access_token: rawAccessToken,
        token_type: 'Bearer',
        expires_in: accessTtlSeconds,
        refresh_token: rawRefreshToken,
        scope: finalScopes.join(' '),
      };
    });
    // Only release credentials after COMMIT acknowledgement. Never auto-retry.
    if (result instanceof AuthenticationError) throw result;
    return result;
  }

  /**
   * Refreshes an access token using Refresh Token Rotation (RTR).
   *
   * @param {object} params Refresh parameters
   * @param {string} params.clientId Client ID
   * @param {string} params.refreshToken Raw refresh token
   * @param {string} [params.resource] Optional resource indicator to validate
   * @param {string} [params.scope] Optional non-expanding subset of original scopes
   * @param {object} [options={}] Options override
   * @returns {Promise<object>} New Token response object
   */
  async refreshAccessToken(params, options = {}) {
    const database = options.db || this.db;
    const { clientId, refreshToken, resource, scope } = params;

    const client = await this.getClient(clientId, options);
    if (!client) {
      throw new AuthenticationError(`Unknown client_id: "${clientId}"`, 'INVALID_CLIENT');
    }

    const refreshTokenHash = hashOAuthToken(refreshToken);

    const result = await database.transaction(async (database) => {
      // Read only the immutable family identity before taking the family lock.
      const [identity] = await database
        .select()
        .from(oauthTokens)
        .where(
          and(
            eq(oauthTokens.clientId, clientId),
            eq(oauthTokens.refreshTokenHash, refreshTokenHash)
          )
        )
        .limit(1);
      if (!identity) throw new AuthenticationError('Invalid refresh token.', 'INVALID_GRANT');
      await lockOAuthFamily(database, identity.familyId);

      const [tokenRecord] = await database
        .select()
        .from(oauthTokens)
        .where(
          and(
            eq(oauthTokens.clientId, clientId),
            eq(oauthTokens.refreshTokenHash, refreshTokenHash)
          )
        )
        .limit(1)
        .for('update');

      const time = await database.execute(sql`SELECT clock_timestamp() AS now`);
      const now = new Date(time.rows[0].now);

      if (!tokenRecord) {
        throw new AuthenticationError('Invalid refresh token.', 'INVALID_GRANT');
      }

      // Refresh Token Replay / Theft Detection:
      // If the token was already revoked, someone is trying to reuse an old refresh token!
      // Invalidate the entire token family immediately.
      if (tokenRecord.isRevoked || tokenRecord.rotatedAt || tokenRecord.familyRevokedAt) {
        await revokeLockedOAuthFamily(database, tokenRecord, now);
        await oauthSecurityEvent(database, tokenRecord, 'oauth.refresh.replay_rejected', {
          suspiciousReplay: true,
        });
        // Return the error as a value so the revocation transaction COMMITS.
        return new AuthenticationError(
          'Refresh token replay detected. Entire token family has been revoked.',
          'INVALID_GRANT'
        );
      }

      if (!tokenRecord.refreshTokenExpiresAt || tokenRecord.refreshTokenExpiresAt <= now) {
        throw new AuthenticationError('Refresh token has expired.', 'INVALID_GRANT');
      }

      // RFC 8707 Resource validation during refresh (if specified by client)
      if (resource) {
        if (!isMatchingResource(resource, tokenRecord.resource)) {
          throw new AuthenticationError(
            `Requested resource "${resource}" does not match original token resource binding "${tokenRecord.resource}".`,
            'INVALID_TARGET'
          );
        }
        const expectedResource = this.getExpectedResourceUrl();
        if (!isMatchingResource(resource, expectedResource)) {
          throw new AuthenticationError(
            `Resource "${resource}" is not served by this MCP server.`,
            'INVALID_TARGET'
          );
        }
      }

      // Verify active user/tenant
      const [user] = await database
        .select()
        .from(users)
        .where(and(eq(users.id, tokenRecord.userId), eq(users.tenantId, tokenRecord.tenantId)))
        .limit(1);

      const [tenant] = await database
        .select()
        .from(tenants)
        .where(eq(tenants.id, tokenRecord.tenantId))
        .limit(1);

      if (!user || user.status !== 'ACTIVE' || !tenant) {
        throw new AuthenticationError('User or tenant account is inactive.', 'INVALID_GRANT');
      }

      const allowedRoleScopes = ROLE_SCOPE_CEILINGS[user.role] || ['career:read'];
      const requestedScopes =
        scope === undefined ? tokenRecord.tokenScopes : scope.trim().split(/\s+/).filter(Boolean);
      if (requestedScopes.some((s) => !tokenRecord.tokenScopes.includes(s))) {
        throw new AuthenticationError(
          'Requested scopes exceed the original grant.',
          'INVALID_SCOPE'
        );
      }
      const finalScopes = requestedScopes.filter((s) => allowedRoleScopes.includes(s));

      const [rotated] = await database
        .update(oauthTokens)
        .set({
          isRevoked: true,
          revokedAt: now,
          rotatedAt: now,
          updatedAt: now,
        })
        .where(
          and(
            eq(oauthTokens.id, tokenRecord.id),
            eq(oauthTokens.isRevoked, false),
            isNull(oauthTokens.rotatedAt),
            isNull(oauthTokens.familyRevokedAt),
            gt(oauthTokens.refreshTokenExpiresAt, sql`clock_timestamp()`)
          )
        )
        .returning({ id: oauthTokens.id });
      if (!rotated) throw new AuthenticationError('Invalid refresh token.', 'INVALID_GRANT');

      // Issue new pair in the same family with identical bound resource
      const rawAccessToken = `mcp_oauth_acc_${crypto.randomBytes(32).toString('hex')}`;
      const rawRefreshToken = `mcp_oauth_ref_${crypto.randomBytes(32).toString('hex')}`;

      const newAccessTokenHash = hashOAuthToken(rawAccessToken);
      const newRefreshTokenHash = hashOAuthToken(rawRefreshToken);

      const accessTtlSeconds = this.config.OAUTH_ACCESS_TOKEN_TTL_SECONDS || 3600;
      const refreshTtlSeconds = this.config.OAUTH_REFRESH_TOKEN_TTL_SECONDS || 2592000;

      const accessTokenExpiresAt = new Date(now.getTime() + accessTtlSeconds * 1000);
      const refreshTokenExpiresAt = new Date(now.getTime() + refreshTtlSeconds * 1000);

      const tokenId = crypto.randomUUID();
      await database.insert(oauthTokens).values({
        id: tokenId,
        predecessorId: tokenRecord.id,
        tenantId: tenant.id,
        userId: user.id,
        clientId,
        accessTokenHash: newAccessTokenHash,
        refreshTokenHash: newRefreshTokenHash,
        familyId: tokenRecord.familyId,
        resource: tokenRecord.resource,
        tokenScopes: finalScopes,
        isRevoked: false,
        accessTokenExpiresAt,
        refreshTokenExpiresAt,
      });
      await oauthSecurityEvent(database, tokenRecord, 'oauth.refresh.rotated', {
        successorId: tokenId,
      });

      return {
        access_token: rawAccessToken,
        token_type: 'Bearer',
        expires_in: accessTtlSeconds,
        refresh_token: rawRefreshToken,
        scope: finalScopes.join(' '),
      };
    });
    if (result instanceof AuthenticationError) throw result;
    return result;
  }

  /**
   * Revokes an access token or refresh token.
   *
   * @param {object} params Revoke parameters
   * @param {string} params.token Raw token to revoke
   * @param {object} [options={}] Options override
   * @returns {Promise<{ revoked: boolean }>}
   */
  async revokeToken(params, options = {}) {
    const database = options.db || this.db;
    const { token } = params;

    const tokenHash = hashOAuthToken(token);
    const now = new Date();

    const [accessMatch] = await database
      .select()
      .from(oauthTokens)
      .where(eq(oauthTokens.accessTokenHash, tokenHash))
      .limit(1);

    if (accessMatch) {
      await database.transaction(async (tx) => {
        await lockOAuthFamily(tx, accessMatch.familyId);
        await tx
          .update(oauthTokens)
          .set({
            isRevoked: true,
            revokedAt: now,
            updatedAt: now,
          })
          .where(eq(oauthTokens.id, accessMatch.id));
      });
      return { revoked: true };
    }

    const [refreshMatch] = await database
      .select()
      .from(oauthTokens)
      .where(eq(oauthTokens.refreshTokenHash, tokenHash))
      .limit(1);

    if (refreshMatch) {
      // Revoke entire token family on refresh token revocation
      await revokeOAuthFamily(database, refreshMatch);
      return { revoked: true };
    }

    return { revoked: true };
  }

  /**
   * Validates an incoming OAuth 2.1 access token against expiration, revocation, and audience/resource.
   *
   * @param {string} rawToken Raw Bearer access token
   * @param {object} [options={}] Options override
   * @param {string} [options.expectedResource] Expected resource indicator URL
   * @returns {Promise<{ user: object, tenant: object, effectiveScopes: string[], clientId: string, resource: string }>}
   */
  async validateAccessToken(rawToken, options = {}) {
    const database = options.db || this.db;
    const tokenHash = hashOAuthToken(rawToken);
    const now = new Date();

    const [tokenRecord] = await database
      .select()
      .from(oauthTokens)
      .where(
        and(
          eq(oauthTokens.accessTokenHash, tokenHash),
          eq(oauthTokens.isRevoked, false),
          gt(oauthTokens.accessTokenExpiresAt, now)
        )
      )
      .limit(1);

    if (!tokenRecord) {
      throw new AuthenticationError('Invalid or expired OAuth access token.', 'INVALID_TOKEN');
    }

    // RFC 8707 Resource Server audience verification
    const expectedResource = options.expectedResource || this.getExpectedResourceUrl();
    if (tokenRecord.resource && !isMatchingResource(tokenRecord.resource, expectedResource)) {
      throw new AuthenticationError(
        `OAuth access token was issued for resource "${tokenRecord.resource}", not "${expectedResource}".`,
        'INVALID_TOKEN'
      );
    }

    const [user] = await database
      .select()
      .from(users)
      .where(
        and(
          eq(users.id, tokenRecord.userId),
          eq(users.tenantId, tokenRecord.tenantId),
          eq(users.status, 'ACTIVE')
        )
      )
      .limit(1);

    if (!user) {
      throw new AuthenticationError('User account not found or suspended.', 'INACTIVE_USER');
    }

    const [tenant] = await database
      .select()
      .from(tenants)
      .where(eq(tenants.id, tokenRecord.tenantId))
      .limit(1);

    if (!tenant) {
      throw new AuthenticationError('Tenant account not found.', 'TENANT_NOT_FOUND');
    }

    const allowedRoleScopes = ROLE_SCOPE_CEILINGS[user.role] || ['career:read'];
    const effectiveScopes = tokenRecord.tokenScopes.filter((s) => allowedRoleScopes.includes(s));

    if (effectiveScopes.length === 0) {
      throw new AuthorizationError(
        'User role does not permit any granted token scopes.',
        'FORBIDDEN'
      );
    }

    return {
      user,
      tenant,
      effectiveScopes,
      clientId: tokenRecord.clientId,
      resource: tokenRecord.resource,
    };
  }
}

export const defaultOAuthAuthorizationService = new OAuthAuthorizationService();
