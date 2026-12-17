/**
 * @file Compact Secret Bundle Codec for AWS Lambda / Amplify 4 KB Env Limits.
 *
 * Packs high-entropy hex keys (decoded to raw bytes) and PKCS#1 RSA private keys
 * (encoded as ASN.1 DER rather than JSON-escaped multiline PEM) alongside deflated
 * string configuration into a Z85-encoded secret envelope (1.25x expansion instead
 * of base64's 1.33x, using only JSON-safe printable ASCII). At boot in `env.js`,
 * values are restored byte-for-byte into `process.env` before Zod validation.
 */

import crypto from 'node:crypto';
import zlib from 'node:zlib';

// Standard Z85 alphabet (85 JSON-safe printable ASCII chars; no quotes, spaces, or backslashes)
const Z85_ALPHABET =
  '0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ.-:+=^!/*?&<>()[]{}@%$#';
const Z85_DECODE_MAP = new Uint8Array(128).fill(255);
for (let i = 0; i < Z85_ALPHABET.length; i += 1) {
  Z85_DECODE_MAP[Z85_ALPHABET.charCodeAt(i)] = i;
}

function encodeZ85(bytes) {
  const pad = (4 - (bytes.length % 4)) % 4;
  const padded = pad === 0 ? bytes : Buffer.concat([bytes, Buffer.alloc(pad)]);
  const out = [];
  out.push(String(pad));

  for (let i = 0; i < padded.length; i += 4) {
    let val =
      ((padded[i] << 24) >>> 0) +
      ((padded[i + 1] << 16) >>> 0) +
      ((padded[i + 2] << 8) >>> 0) +
      padded[i + 3];
    const chars = new Array(5);
    for (let j = 4; j >= 0; j -= 1) {
      chars[j] = Z85_ALPHABET[val % 85];
      val = Math.floor(val / 85);
    }
    out.push(chars.join(''));
  }
  return out.join('');
}

function decodeZ85(encoded) {
  const trimmed = encoded.trim();
  if (trimmed.length < 1) {
    throw new Error('Empty Z85 payload');
  }
  const pad = Number.parseInt(trimmed[0], 10);
  const body = trimmed.slice(1);
  if (!Number.isInteger(pad) || pad < 0 || pad > 3 || body.length % 5 !== 0) {
    throw new Error('Invalid Z85 payload length or padding header');
  }

  const out = Buffer.allocUnsafe((body.length / 5) * 4);
  for (let i = 0, o = 0; i < body.length; i += 5, o += 4) {
    let val = 0;
    for (let j = 0; j < 5; j += 1) {
      const code = body.charCodeAt(i + j);
      const digit = code < 128 ? Z85_DECODE_MAP[code] : 255;
      if (digit === 255) {
        throw new Error('Invalid Z85 character in payload');
      }
      val = val * 85 + digit;
    }
    out[o] = (val >>> 24) & 0xff;
    out[o + 1] = (val >>> 16) & 0xff;
    out[o + 2] = (val >>> 8) & 0xff;
    out[o + 3] = val & 0xff;
  }

  return pad === 0 ? out : out.subarray(0, out.length - pad);
}

/**
 * Encodes string variables, hex-encoded byte secrets, and an RSA private key PEM
 * into a compact ASCII secret envelope (`z1:...`) for a single Amplify `--secret`.
 *
 * @param {object} params
 * @param {Record<string, string>} [params.strings={}]
 * @param {Record<string, string>} [params.hexSecrets={}]
 * @param {{ key: string, pem: string } | null} [params.privateKey=null]
 * @returns {string}
 */
export function encodeAmplifySecretsBundle({
  strings = {},
  hexSecrets = {},
  privateKey = null,
} = {}) {
  const binChunks = [];
  const hexOrder = [];

  for (const [key, hexVal] of Object.entries(hexSecrets)) {
    if (!hexVal) continue;
    const raw = Buffer.from(hexVal, 'hex');
    hexOrder.push(key);
    const lenBuf = Buffer.allocUnsafe(2);
    lenBuf.writeUInt16BE(raw.length, 0);
    binChunks.push(lenBuf, raw);
  }

  let privateKeyName = null;
  if (privateKey?.key && privateKey?.pem) {
    const der = crypto.createPrivateKey(privateKey.pem).export({ type: 'pkcs1', format: 'der' });
    privateKeyName = privateKey.key;
    const lenBuf = Buffer.allocUnsafe(2);
    lenBuf.writeUInt16BE(der.length, 0);
    binChunks.push(lenBuf, der);
  }

  const metaJson = Buffer.from(
    JSON.stringify({ v: 1, s: strings, h: hexOrder, p: privateKeyName }),
    'utf8'
  );
  const deflatedMeta = zlib.deflateRawSync(metaJson, { level: 9 });
  const headerBuf = Buffer.allocUnsafe(2);
  headerBuf.writeUInt16BE(deflatedMeta.length, 0);

  return `z1:${encodeZ85(Buffer.concat([headerBuf, deflatedMeta, ...binChunks]))}`;
}

/**
 * Decodes an `AMPLIFY_SECRETS_BUNDLE` string back into exact env key/value pairs.
 *
 * @param {string} encoded
 * @returns {Record<string, string>}
 */
export function decodeAmplifySecretsBundle(encoded) {
  if (!encoded || typeof encoded !== 'string') {
    throw new Error('AMPLIFY_SECRETS_BUNDLE must be a non-empty string');
  }

  const trimmed = encoded.trim();
  if (!trimmed.startsWith('z1:')) {
    throw new Error('Unsupported AMPLIFY_SECRETS_BUNDLE encoding');
  }

  const buf = decodeZ85(trimmed.slice(3));
  if (buf.length < 2) {
    throw new Error('AMPLIFY_SECRETS_BUNDLE payload is truncated');
  }

  const metaLen = buf.readUInt16BE(0);
  if (metaLen <= 0 || 2 + metaLen > buf.length) {
    throw new Error('AMPLIFY_SECRETS_BUNDLE metadata header is invalid');
  }

  const meta = JSON.parse(zlib.inflateRawSync(buf.subarray(2, 2 + metaLen)).toString('utf8'));
  if (meta?.v !== 1 || typeof meta.s !== 'object' || meta.s === null) {
    throw new Error('Unsupported AMPLIFY_SECRETS_BUNDLE format version');
  }

  const result = {};
  for (const [k, v] of Object.entries(meta.s)) {
    if (typeof v === 'string') {
      result[k] = v;
    }
  }

  let offset = 2 + metaLen;
  const readNextChunk = () => {
    if (offset + 2 > buf.length) {
      throw new Error('AMPLIFY_SECRETS_BUNDLE binary section is truncated');
    }
    const len = buf.readUInt16BE(offset);
    offset += 2;
    if (offset + len > buf.length) {
      throw new Error('AMPLIFY_SECRETS_BUNDLE binary chunk length exceeds buffer');
    }
    const slice = buf.subarray(offset, offset + len);
    offset += len;
    return slice;
  };

  for (const key of meta.h || []) {
    result[key] = readNextChunk().toString('hex');
  }

  if (meta.p) {
    const der = readNextChunk();
    result[meta.p] = crypto
      .createPrivateKey({ key: der, format: 'der', type: 'pkcs1' })
      .export({ type: 'pkcs1', format: 'pem' })
      .toString();
  }

  return result;
}

/**
 * Expands `env.AMPLIFY_SECRETS_BUNDLE` into `env` for keys not already explicitly set.
 *
 * @param {NodeJS.ProcessEnv} [env=process.env]
 * @returns {{ applied: number }}
 */
export function applyAmplifySecretsBundle(env = process.env) {
  const raw = env.AMPLIFY_SECRETS_BUNDLE;
  if (!raw) return { applied: 0 };

  const decoded = decodeAmplifySecretsBundle(raw);
  let applied = 0;
  for (const [key, value] of Object.entries(decoded)) {
    if (env[key] === undefined || env[key] === '') {
      env[key] = value;
      applied += 1;
    }
  }
  return { applied };
}
