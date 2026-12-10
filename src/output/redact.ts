export const MASK = '[REDACTED]';

const SENSITIVE_KEYS = new Set([
  'authorization',
  'access_token',
  'refresh_token',
  'code_verifier',
  'private_key',
  'secret',
  'secret_key',
  'token',
  'bearer_token',
  'client_secret',
  'password',
]);

const TOKEN_RE = /(?<![A-Za-z0-9])fx(?:mr|mc|mq|m|k)_[A-Za-z0-9_-]+/g;
const BEARER_RE = /\bBearer\s+[A-Za-z0-9._~+/=-]+/gi;
const PEM_RE = /-----BEGIN [A-Z0-9 ]+-----[\s\S]*?-----END [A-Z0-9 ]+-----/g;
const BASE64_RE = /(?<![A-Za-z0-9+/=])[A-Za-z0-9+/]{40,}={0,2}(?![A-Za-z0-9+/=])/g;

function normalizeKey(key: string): string {
  return key.toLowerCase().replace(/-/g, '_');
}

/** True when `index` falls inside the query string of a URL in `text`. */
function insideUrlQuery(text: string, index: number): boolean {
  let start = index;
  while (start > 0 && !/[\s"'<>]/.test(text[start - 1] as string)) start -= 1;
  return /^[a-z][a-z0-9+.-]*:\/\/[^?]*\?/i.test(text.slice(start, index));
}

function maskBase64(text: string): string {
  return text.replace(BASE64_RE, (match, offset: number) => {
    if (match.includes('/') && !(/\d/.test(match) && /[a-z]/.test(match) && /[A-Z]/.test(match))) {
      return match;
    }
    return insideUrlQuery(text, offset) ? match : MASK;
  });
}

/**
 * Masks secrets in free text. The base64 rule catches bare keys, but it also hits long
 * opaque values, so it is for errors and crash output only, never for results.
 */
export function redactText(text: string, opts: { base64?: boolean } = {}): string {
  let out = text.replace(PEM_RE, MASK).replace(TOKEN_RE, MASK).replace(BEARER_RE, MASK);
  if (opts.base64) out = maskBase64(out);
  return out;
}

/** Masks values under sensitive keys and secret-looking strings, at every depth. */
export function redactValue(value: unknown, seen: WeakSet<object> = new WeakSet()): unknown {
  if (typeof value === 'string') return redactText(value);
  if (value === null || typeof value !== 'object') return value;
  if (seen.has(value)) return MASK;
  seen.add(value);
  if (Array.isArray(value)) return value.map((item) => redactValue(item, seen));
  const out: Record<string, unknown> = {};
  for (const [key, item] of Object.entries(value)) {
    out[key] = SENSITIVE_KEYS.has(normalizeKey(key)) ? MASK : redactValue(item, seen);
  }
  seen.delete(value);
  return out;
}
