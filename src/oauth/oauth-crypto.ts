import { createHash, randomBytes, timingSafeEqual } from 'crypto';

/** A random secret, URL-safe, with a prefix saying what it is. */
export function newSecret(prefix: string): string {
  return `${prefix}${randomBytes(32).toString('base64url')}`;
}

// The secrets are 256-bit random values, so a plain SHA-256 is enough to
// make a leaked table useless (no dictionary to try).
export function hashSecret(secret: string): string {
  return createHash('sha256').update(secret).digest('hex');
}

export function secretMatches(secret: string, hash: string): boolean {
  const a = Buffer.from(hashSecret(secret), 'hex');
  const b = Buffer.from(hash, 'hex');
  return a.length === b.length && timingSafeEqual(a, b);
}

// RFC 7636: 43-128 characters from the unreserved set.
const VERIFIER = /^[A-Za-z0-9\-._~]{43,128}$/;

export function pkceMatches(verifier: string, challenge: string): boolean {
  if (!VERIFIER.test(verifier)) return false;
  const expected = createHash('sha256').update(verifier).digest('base64url');
  const a = Buffer.from(expected);
  const b = Buffer.from(challenge);
  return a.length === b.length && timingSafeEqual(a, b);
}

const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);

/**
 * MCP requires HTTPS or loopback redirect URIs. Returns the parsed URL,
 * or null when not allowed (or not a URL, or with a fragment).
 */
export function parseRedirectUri(value: string): URL | null {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return null;
  }
  if (url.hash || url.username || url.password) return null;
  if (url.protocol === 'https:') return url;
  if (url.protocol === 'http:' && LOOPBACK_HOSTS.has(url.hostname)) return url;
  return null;
}

export function isLoopback(url: URL): boolean {
  return LOOPBACK_HOSTS.has(url.hostname);
}

/**
 * Exact match against a registered URI, except that a loopback URI may
 * use any port (RFC 8252 §7.3: native apps pick a free one at run time).
 */
export function redirectUriMatches(
  requested: string,
  registered: string,
): boolean {
  if (requested === registered) return true;
  const a = parseRedirectUri(requested);
  const b = parseRedirectUri(registered);
  if (!a || !b || !isLoopback(a) || !isLoopback(b)) return false;
  return (
    a.protocol === b.protocol &&
    a.hostname === b.hostname &&
    a.pathname === b.pathname &&
    a.search === b.search
  );
}
