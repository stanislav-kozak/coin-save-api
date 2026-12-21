import { createCipheriv, createDecipheriv, randomBytes } from 'crypto';
import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';

const VERSION = 'v1';
const ALGORITHM = 'aes-256-gcm';
const IV_BYTES = 12;

/**
 * Encrypts users' provider API keys at rest (AES-256-GCM) with
 * AI_KEYS_ENCRYPTION_KEY: 32 random bytes, base64 (`openssl rand -base64 32`).
 * `context` (owner and provider) is bound as additional authenticated data,
 * so a ciphertext copied onto another user's row does not decrypt.
 */
@Injectable()
export class KeyCipherService {
  constructor(private readonly config: ConfigService) {}

  encrypt(plaintext: string, context: string): string {
    const iv = randomBytes(IV_BYTES);
    const cipher = createCipheriv(ALGORITHM, this.key(), iv);
    cipher.setAAD(Buffer.from(context, 'utf8'));
    const ciphertext = Buffer.concat([
      cipher.update(plaintext, 'utf8'),
      cipher.final(),
    ]);
    return [
      VERSION,
      iv.toString('base64'),
      cipher.getAuthTag().toString('base64'),
      ciphertext.toString('base64'),
    ].join(':');
  }

  decrypt(payload: string, context: string): string {
    const [version, iv, tag, ciphertext] = payload.split(':');
    if (version !== VERSION || !iv || !tag || !ciphertext) {
      throw new Error('Unsupported encrypted key format');
    }
    const decipher = createDecipheriv(
      ALGORITHM,
      this.key(),
      Buffer.from(iv, 'base64'),
    );
    decipher.setAAD(Buffer.from(context, 'utf8'));
    decipher.setAuthTag(Buffer.from(tag, 'base64'));
    return Buffer.concat([
      decipher.update(Buffer.from(ciphertext, 'base64')),
      decipher.final(),
    ]).toString('utf8');
  }

  private key(): Buffer {
    const raw = this.config.get<string>('AI_KEYS_ENCRYPTION_KEY');
    const key = raw ? Buffer.from(raw, 'base64') : Buffer.alloc(0);
    if (key.length !== 32) {
      // A deployment problem, not the user's: surfaces as a 500.
      throw new Error(
        'AI_KEYS_ENCRYPTION_KEY must be 32 bytes, base64 (openssl rand -base64 32)',
      );
    }
    return key;
  }
}
