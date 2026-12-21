import { randomBytes } from 'crypto';
import { KeyCipherService } from './key-cipher.service';

function buildCipher(
  key: string | undefined = randomBytes(32).toString('base64'),
) {
  const config = { get: vi.fn().mockReturnValue(key) };
  return new KeyCipherService(config as never);
}

describe('KeyCipherService', () => {
  it('round-trips a key without storing it in plain text', () => {
    const cipher = buildCipher();

    const encrypted = cipher.encrypt('sk-secret-1234', 'u1:OPENAI');

    expect(encrypted).toMatch(/^v1:/);
    expect(encrypted).not.toContain('sk-secret');
    expect(cipher.decrypt(encrypted, 'u1:OPENAI')).toBe('sk-secret-1234');
  });

  it('uses a fresh IV, so the same key encrypts differently each time', () => {
    const cipher = buildCipher();

    expect(cipher.encrypt('sk-same', 'u1:OPENAI')).not.toBe(
      cipher.encrypt('sk-same', 'u1:OPENAI'),
    );
  });

  it("refuses to decrypt a ciphertext moved to another user's row", () => {
    const cipher = buildCipher();
    const encrypted = cipher.encrypt('sk-secret', 'u1:OPENAI');

    expect(() => cipher.decrypt(encrypted, 'u2:OPENAI')).toThrow();
  });

  it('refuses a tampered ciphertext', () => {
    const cipher = buildCipher();
    const [v, iv, tag, data] = cipher
      .encrypt('sk-secret', 'u1:OPENAI')
      .split(':');
    const flipped = Buffer.from(data, 'base64');
    flipped[0] ^= 1;

    expect(() =>
      cipher.decrypt(
        [v, iv, tag, flipped.toString('base64')].join(':'),
        'u1:OPENAI',
      ),
    ).toThrow();
  });

  it.each([
    ['missing', ''],
    ['too short', randomBytes(16).toString('base64')],
  ])('fails clearly when AI_KEYS_ENCRYPTION_KEY is %s', (_, key) => {
    const cipher = buildCipher(key);

    expect(() => cipher.encrypt('sk-secret', 'u1:OPENAI')).toThrow(
      /AI_KEYS_ENCRYPTION_KEY/,
    );
  });
});
