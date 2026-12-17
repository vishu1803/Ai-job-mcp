/**
 * @file Shared Public Origin & Redirect Hostname Policy.
 *
 * Centralizes trusted public origins and hostnames for OAuth callbacks,
 * RFC 9728 / RFC 8414 metadata discovery, and MCP resource matching without
 * reflecting arbitrary caller-controlled Host headers.
 */

const BASE_ALLOWED_ORIGINS = [
  'http://localhost:3000',
  'http://127.0.0.1:3000',
  'https://dev.aicareershub.tech',
  'https://staging.aicareershub.tech',
  'https://aicareershub.tech',
  'https://www.aicareershub.tech',
];

const BASE_ALLOWED_HOSTNAMES = [
  'localhost',
  '127.0.0.1',
  'dev.aicareershub.tech',
  'staging.aicareershub.tech',
  'aicareershub.tech',
  'www.aicareershub.tech',
];

function parseOriginSafe(value) {
  if (!value || typeof value !== 'string') return null;
  try {
    const parsed = new URL(value.trim());
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
    return parsed.origin.toLowerCase();
  } catch {
    return null;
  }
}

function parseHostnameSafe(value) {
  if (!value || typeof value !== 'string') return null;
  try {
    return new URL(value.trim()).hostname.toLowerCase();
  } catch {
    return null;
  }
}

/**
 * Returns the set of trusted public origins (`scheme://host[:port]`).
 *
 * @param {object} [conf]
 * @returns {Set<string>}
 */
export function getAllowedPublicOrigins(conf = {}) {
  const origins = new Set(BASE_ALLOWED_ORIGINS);
  for (const candidate of [conf.APP_URL, conf.OAUTH_ISSUER_URL, conf.OAUTH_RESOURCE_URL]) {
    const origin = parseOriginSafe(candidate);
    if (origin) origins.add(origin);
  }
  return origins;
}

/**
 * Returns the set of trusted hostnames (without port) for OAuth redirects.
 *
 * @param {object} [conf]
 * @returns {Set<string>}
 */
export function getAllowedPublicHostnames(conf = {}) {
  const hosts = new Set(BASE_ALLOWED_HOSTNAMES);
  for (const candidate of [conf.APP_URL, conf.OAUTH_ISSUER_URL]) {
    const hostname = parseHostnameSafe(candidate);
    if (hostname) hosts.add(hostname);
  }
  return hosts;
}

/**
 * Returns canonical allowed MCP protected-resource endpoint URLs.
 *
 * @param {object} [conf]
 * @returns {Set<string>}
 */
export function getAllowedOAuthResourceUrls(conf = {}) {
  const resources = new Set();
  for (const origin of getAllowedPublicOrigins(conf)) {
    resources.add(`${origin}/mcp`);
  }
  if (conf.OAUTH_RESOURCE_URL) {
    try {
      const parsed = new URL(conf.OAUTH_RESOURCE_URL);
      const pathname =
        parsed.pathname.length > 1 && parsed.pathname.endsWith('/')
          ? parsed.pathname.replace(/\/+$/, '')
          : parsed.pathname || '/';
      resources.add(`${parsed.protocol.toLowerCase()}//${parsed.host.toLowerCase()}${pathname}`);
    } catch {
      // Ignore malformed configured resource URL
    }
  }
  return resources;
}

/**
 * Extracts first header value safely from string or string[].
 *
 * @param {string | string[] | undefined} headerVal
 * @returns {string}
 */
export function firstHeaderToken(headerVal) {
  const raw = Array.isArray(headerVal) ? headerVal[0] : headerVal;
  return typeof raw === 'string' ? raw.split(',')[0].trim() : '';
}

/**
 * Resolves the trusted public origin from an incoming request, falling back
 * to configured `OAUTH_ISSUER_URL` / `APP_URL` if the Host header is untrusted.
 *
 * @param {import('fastify').FastifyRequest} req
 * @param {object} [conf]
 * @param {string | null} [fallback=null]
 * @returns {string | null}
 */
export function resolvePublicOrigin(req, conf = {}, fallback = null) {
  const host =
    firstHeaderToken(req.headers['x-forwarded-host']) || firstHeaderToken(req.headers.host);
  const proto =
    firstHeaderToken(req.headers['x-forwarded-proto']) ||
    (req.socket?.encrypted || req.protocol === 'https' ? 'https' : 'http');

  if (host) {
    const candidate = `${proto.toLowerCase()}://${host.toLowerCase()}`;
    if (getAllowedPublicOrigins(conf).has(candidate)) {
      return candidate;
    }
  }

  return conf?.OAUTH_ISSUER_URL || conf?.APP_URL || fallback;
}
