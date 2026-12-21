import { AiProvider } from '@prisma/client';
import { AiKeysService } from './ai-keys.service';
import { AppException } from '../common/exceptions/app.exception';
import { buildPrismaMock } from '../../test/helpers/prisma-mock';

const storedKey = (provider: AiProvider, model: string | null = null) => ({
  id: 'k1',
  userId: 'u1',
  provider,
  encryptedKey: `enc:${provider}`,
  keyHint: '1234',
  model,
  createdAt: new Date(),
  updatedAt: new Date(),
});

function buildService(
  options: {
    env?: Record<string, string>;
    prisma?: Parameters<typeof buildPrismaMock>[1];
  } = {},
) {
  const prisma = buildPrismaMock(
    {
      aiProviderKey: {
        findMany: vi.fn().mockResolvedValue([]),
        findUnique: vi.fn().mockResolvedValue(null),
        findFirst: vi.fn().mockResolvedValue(null),
        upsert: vi.fn(),
        updateMany: vi.fn().mockResolvedValue({ count: 1 }),
        findUniqueOrThrow: vi.fn(),
        deleteMany: vi.fn().mockResolvedValue({ count: 1 }),
      },
    },
    options.prisma,
  );
  const cipher = {
    encrypt: vi.fn((plain: string) => `enc(${plain})`),
    decrypt: vi.fn(() => 'sk-decrypted'),
  };
  const env = options.env ?? {};
  const config = { get: vi.fn((key: string) => env[key]) };
  const service = new AiKeysService(
    prisma as never,
    cipher as never,
    config as never,
  );
  return { service, prisma, cipher };
}

const codeOf = (error: unknown) =>
  ((error as AppException).getResponse() as { code: string }).code;

describe('AiKeysService', () => {
  describe('resolveCredentials', () => {
    it("uses the requested provider's key, decrypted for its owner", async () => {
      const { service, prisma, cipher } = buildService({
        prisma: {
          aiProviderKey: {
            findUnique: vi
              .fn()
              .mockResolvedValue(storedKey(AiProvider.OPENAI, 'gpt-custom')),
          },
        },
      });

      const credentials = await service.resolveCredentials(
        'u1',
        AiProvider.OPENAI,
      );

      expect(prisma.aiProviderKey.findUnique).toHaveBeenCalledWith({
        where: { userId_provider: { userId: 'u1', provider: 'OPENAI' } },
      });
      expect(cipher.decrypt).toHaveBeenCalledWith('enc:OPENAI', 'u1:OPENAI');
      expect(credentials).toEqual({
        provider: 'OPENAI',
        model: 'gpt-custom',
        apiKey: 'sk-decrypted',
      });
    });

    it('falls back to the default model of the provider', async () => {
      const { service } = buildService({
        prisma: {
          aiProviderKey: {
            findFirst: vi
              .fn()
              .mockResolvedValue(storedKey(AiProvider.ANTHROPIC)),
          },
        },
      });

      const credentials = await service.resolveCredentials('u1');

      expect(credentials.model).toBe('claude-haiku-5-5');
    });

    it('without a requested provider, picks the key saved last', async () => {
      const { service, prisma } = buildService({
        prisma: {
          aiProviderKey: {
            findFirst: vi.fn().mockResolvedValue(storedKey(AiProvider.GOOGLE)),
          },
        },
      });

      await service.resolveCredentials('u1');

      expect(prisma.aiProviderKey.findFirst).toHaveBeenCalledWith({
        where: { userId: 'u1' },
        orderBy: { updatedAt: 'desc' },
      });
    });

    it('without any key, uses the local model when the server has one', async () => {
      const { service } = buildService({
        env: { OLLAMA_BASE_URL: 'http://ollama:11434', OLLAMA_MODEL: 'qwen' },
      });

      await expect(service.resolveCredentials('u1')).resolves.toEqual({
        provider: 'OLLAMA',
        model: 'qwen',
        baseUrl: 'http://ollama:11434',
      });
    });

    it('rejects a requested provider the user has no key for', async () => {
      const { service } = buildService({
        env: { OLLAMA_BASE_URL: 'http://ollama:11434' },
      });

      const error = await service
        .resolveCredentials('u1', AiProvider.ANTHROPIC)
        .catch((e: unknown) => e);

      expect(codeOf(error)).toBe('AI_PROVIDER_NOT_CONFIGURED');
    });

    it('rejects when there is neither a key nor a local model', async () => {
      const { service } = buildService();

      const error = await service.resolveCredentials('u1').catch((e) => e);

      expect(codeOf(error)).toBe('AI_PROVIDER_NOT_CONFIGURED');
    });
  });

  describe('keys', () => {
    it('stores only the encrypted key and its last 4 characters', async () => {
      const upsert = vi.fn().mockResolvedValue({
        ...storedKey(AiProvider.OPENAI),
        keyHint: 'WXYZ',
      });
      const { service } = buildService({
        prisma: { aiProviderKey: { upsert } },
      });

      const status = await service.setKey(
        'u1',
        AiProvider.OPENAI,
        'sk-abcdWXYZ',
      );

      const data = {
        encryptedKey: 'enc(sk-abcdWXYZ)',
        keyHint: 'WXYZ',
        model: undefined,
      };
      expect(upsert).toHaveBeenCalledWith({
        where: { userId_provider: { userId: 'u1', provider: 'OPENAI' } },
        create: { userId: 'u1', provider: 'OPENAI', ...data },
        update: data,
      });
      expect(JSON.stringify(status)).not.toContain('sk-abcd');
    });

    it('lists every provider, with the local one only when configured', async () => {
      const { service } = buildService({
        prisma: {
          aiProviderKey: {
            findMany: vi.fn().mockResolvedValue([storedKey(AiProvider.GOOGLE)]),
          },
        },
      });

      const list = await service.listProviders('u1');

      expect(list.map((p) => [p.provider, p.available])).toEqual([
        ['ANTHROPIC', false],
        ['OPENAI', false],
        ['GOOGLE', true],
        ['OLLAMA', false],
      ]);
    });

    it("switches a stored key's model without touching the key", async () => {
      const { service, prisma, cipher } = buildService({
        prisma: {
          aiProviderKey: {
            findUniqueOrThrow: vi
              .fn()
              .mockResolvedValue(storedKey(AiProvider.OPENAI, 'gpt-6.1-terra')),
          },
        },
      });

      const status = await service.updateModel(
        'u1',
        AiProvider.OPENAI,
        'gpt-6.1-terra',
      );

      expect(prisma.aiProviderKey.updateMany).toHaveBeenCalledWith({
        where: { userId: 'u1', provider: 'OPENAI' },
        data: { model: 'gpt-6.1-terra' },
      });
      expect(cipher.encrypt).not.toHaveBeenCalled();
      expect(status).toMatchObject({
        provider: 'OPENAI',
        model: 'gpt-6.1-terra',
        available: true,
      });
      expect(status.models[0].id).toBe('gpt-5.4-mini');
    });

    it('reports a missing key when switching the model', async () => {
      const { service } = buildService({
        prisma: {
          aiProviderKey: {
            updateMany: vi.fn().mockResolvedValue({ count: 0 }),
          },
        },
      });

      const error = await service
        .updateModel('u1', AiProvider.OPENAI, null)
        .catch((e: unknown) => e);

      expect(codeOf(error)).toBe('AI_PROVIDER_KEY_NOT_FOUND');
    });

    it('reports a missing key on delete', async () => {
      const { service } = buildService({
        prisma: {
          aiProviderKey: {
            deleteMany: vi.fn().mockResolvedValue({ count: 0 }),
          },
        },
      });

      const error = await service
        .deleteKey('u1', AiProvider.OPENAI)
        .catch((e: unknown) => e);

      expect(codeOf(error)).toBe('AI_PROVIDER_KEY_NOT_FOUND');
    });
  });
});
