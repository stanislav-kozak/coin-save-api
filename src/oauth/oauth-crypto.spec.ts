import { createHash } from 'crypto';
import {
  hashSecret,
  newSecret,
  parseRedirectUri,
  pkceMatches,
  redirectUriMatches,
  secretMatches,
} from './oauth-crypto';

describe('OAuth helpers', () => {
  it('accepts only https or loopback http redirect URIs', () => {
    for (const ok of [
      'https://claude.ai/api/mcp/auth_callback',
      'http://localhost:3000/cb',
      'http://127.0.0.1:33418/callback',
      'http://[::1]:8080/cb',
    ]) {
      expect(parseRedirectUri(ok)).not.toBeNull();
    }
    for (const bad of [
      'http://example.com/cb',
      'http://localhost.evil.com/cb',
      'https://app.example.com/cb#frag',
      'https://user:pass@app.example.com/cb',
      'javascript:alert(1)',
      'cursor://callback',
      'not a url',
    ]) {
      expect(parseRedirectUri(bad)).toBeNull();
    }
  });

  it('matches redirect URIs exactly, any port only on loopback', () => {
    expect(
      redirectUriMatches(
        'https://a.example.com/cb',
        'https://a.example.com/cb',
      ),
    ).toBe(true);
    expect(
      redirectUriMatches(
        'https://a.example.com:8443/cb',
        'https://a.example.com/cb',
      ),
    ).toBe(false);
    expect(
      redirectUriMatches(
        'https://a.example.com/cb?x=1',
        'https://a.example.com/cb',
      ),
    ).toBe(false);
    expect(
      redirectUriMatches(
        'http://127.0.0.1:5555/callback',
        'http://127.0.0.1:33418/callback',
      ),
    ).toBe(true);
    expect(
      redirectUriMatches(
        'http://127.0.0.1:5555/other',
        'http://127.0.0.1:33418/callback',
      ),
    ).toBe(false);
    expect(
      redirectUriMatches(
        'http://localhost:5555/callback',
        'http://127.0.0.1:33418/callback',
      ),
    ).toBe(false);
  });

  it('checks a PKCE S256 verifier against its challenge', () => {
    const verifier = 'a'.repeat(43);
    const challenge = createHash('sha256').update(verifier).digest('base64url');
    expect(pkceMatches(verifier, challenge)).toBe(true);
    expect(pkceMatches('b'.repeat(43), challenge)).toBe(false);
    // Too short to be a verifier at all.
    const short = 'a'.repeat(42);
    expect(
      pkceMatches(
        short,
        createHash('sha256').update(short).digest('base64url'),
      ),
    ).toBe(false);
  });

  it('stores secrets only as hashes and compares them', () => {
    const secret = newSecret('csk_at_');
    expect(secret).toMatch(/^csk_at_[A-Za-z0-9_-]{43}$/);
    const hash = hashSecret(secret);
    expect(hash).not.toContain(secret);
    expect(secretMatches(secret, hash)).toBe(true);
    expect(secretMatches(`${secret}x`, hash)).toBe(false);
  });
});
