import { HttpStatus, Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { AiProvider, AiProviderKey } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { AppException } from '../common/exceptions/app.exception';
import { ERROR_CODES } from '../common/constants/error-codes';
import { KeyCipherService } from './key-cipher.service';
import { ModelCredentials } from './ai-model.factory';
import {
  AiModelOption,
  BYOK_PROVIDERS,
  ByokProvider,
  DEFAULT_MODELS,
  DEFAULT_OLLAMA_MODEL,
  modelOptions,
  ollamaModelOptions,
} from './ai-providers';

export interface AiProviderStatus {
  provider: AiProvider;
  requiresKey: boolean;
  available: boolean;
  keyHint: string | null;
  model: string;
  models: AiModelOption[];
}

/** The caller's own provider keys, and which provider a call goes to. */
@Injectable()
export class AiKeysService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly cipher: KeyCipherService,
    private readonly config: ConfigService,
  ) {}

  async listProviders(userId: string): Promise<AiProviderStatus[]> {
    const keys = await this.prisma.aiProviderKey.findMany({
      where: { userId },
    });
    const byProvider = new Map(keys.map((k) => [k.provider, k]));
    const statuses: AiProviderStatus[] = BYOK_PROVIDERS.map((provider) =>
      this.keyStatus(provider, byProvider.get(provider)),
    );
    const ollamaModel = this.ollamaModel();
    statuses.push({
      provider: AiProvider.OLLAMA,
      requiresKey: false,
      available: Boolean(this.ollamaBaseUrl()),
      keyHint: null,
      model: ollamaModel,
      models: ollamaModelOptions(ollamaModel),
    });
    return statuses;
  }

  async setKey(
    userId: string,
    provider: ByokProvider,
    apiKey: string,
    model?: string | null,
  ): Promise<AiProviderStatus> {
    const encryptedKey = this.cipher.encrypt(
      apiKey,
      this.context(userId, provider),
    );
    const data = { encryptedKey, keyHint: apiKey.slice(-4), model };
    const key = await this.prisma.aiProviderKey.upsert({
      where: { userId_provider: { userId, provider } },
      create: { userId, provider, ...data },
      update: data,
    });
    return this.keyStatus(provider, key);
  }

  /** Switches the model of a stored key; null goes back to the default. */
  async updateModel(
    userId: string,
    provider: ByokProvider,
    model: string | null,
  ): Promise<AiProviderStatus> {
    const { count } = await this.prisma.aiProviderKey.updateMany({
      where: { userId, provider },
      data: { model },
    });
    if (count === 0) throw this.keyNotFound();
    const key = await this.prisma.aiProviderKey.findUniqueOrThrow({
      where: { userId_provider: { userId, provider } },
    });
    return this.keyStatus(provider, key);
  }

  async deleteKey(userId: string, provider: ByokProvider): Promise<void> {
    const { count } = await this.prisma.aiProviderKey.deleteMany({
      where: { userId, provider },
    });
    if (count === 0) throw this.keyNotFound();
  }

  /**
   * The requested provider, or else the key the user saved last, or else the
   * free self-hosted model. Never another user's key.
   */
  async resolveCredentials(
    userId: string,
    requested?: AiProvider,
  ): Promise<ModelCredentials> {
    if (requested === AiProvider.OLLAMA) return this.ollamaCredentials();

    const key = requested
      ? await this.prisma.aiProviderKey.findUnique({
          where: { userId_provider: { userId, provider: requested } },
        })
      : await this.prisma.aiProviderKey.findFirst({
          where: { userId },
          orderBy: { updatedAt: 'desc' },
        });
    if (key) return this.keyCredentials(key);
    if (!requested) return this.ollamaCredentials();
    throw this.notConfigured(requested);
  }

  private keyStatus(
    provider: ByokProvider,
    key: AiProviderKey | undefined,
  ): AiProviderStatus {
    return {
      provider,
      requiresKey: true,
      available: Boolean(key),
      keyHint: key?.keyHint ?? null,
      model: key?.model ?? DEFAULT_MODELS[provider],
      models: modelOptions(provider),
    };
  }

  private keyNotFound(): AppException {
    return new AppException(
      ERROR_CODES.AI_PROVIDER_KEY_NOT_FOUND,
      HttpStatus.NOT_FOUND,
      'No key is stored for this provider',
    );
  }

  private keyCredentials(key: AiProviderKey): ModelCredentials {
    const provider = key.provider as ByokProvider;
    return {
      provider,
      model: key.model ?? DEFAULT_MODELS[provider],
      apiKey: this.cipher.decrypt(
        key.encryptedKey,
        this.context(key.userId, provider),
      ),
    };
  }

  private ollamaCredentials(): ModelCredentials {
    const baseUrl = this.ollamaBaseUrl();
    if (!baseUrl) throw this.notConfigured(AiProvider.OLLAMA);
    return {
      provider: AiProvider.OLLAMA,
      model: this.ollamaModel(),
      baseUrl,
    };
  }

  private notConfigured(provider: AiProvider): AppException {
    return new AppException(
      ERROR_CODES.AI_PROVIDER_NOT_CONFIGURED,
      HttpStatus.BAD_REQUEST,
      provider === AiProvider.OLLAMA
        ? 'The local model is not available on this server'
        : 'Add an API key for this provider first',
      { provider },
    );
  }

  private ollamaBaseUrl(): string | undefined {
    return this.config.get<string>('OLLAMA_BASE_URL') || undefined;
  }

  private ollamaModel(): string {
    return this.config.get<string>('OLLAMA_MODEL') || DEFAULT_OLLAMA_MODEL;
  }

  private context(userId: string, provider: AiProvider): string {
    return `${userId}:${provider}`;
  }
}
