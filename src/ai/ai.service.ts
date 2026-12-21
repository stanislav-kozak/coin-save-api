import { HttpStatus, Injectable, Logger } from '@nestjs/common';
import { AiProvider, AiRequestStatus, Prisma } from '@prisma/client';
import { APICallError, RetryError, generateText } from 'ai';
import { PrismaService } from '../prisma/prisma.service';
import { AppException } from '../common/exceptions/app.exception';
import { ERROR_CODES, ErrorCode } from '../common/constants/error-codes';
import { AiKeysService } from './ai-keys.service';
import { AiModelFactory } from './ai-model.factory';
import { computeCostUsd } from './ai-providers';

export type AiFeature = 'test' | 'insights';

export interface AiGenerateOptions {
  userId: string;
  spaceId?: string;
  feature: AiFeature;
  provider?: AiProvider;
  instructions: string;
  prompt: string;
  maxOutputTokens: number;
}

export interface AiGenerateResult {
  text: string;
  provider: AiProvider;
  model: string;
  inputTokens: number | null;
  outputTokens: number | null;
  costUsd: Prisma.Decimal | null;
  durationMs: number;
}

// A small model on the VPS CPU is far slower than a hosted API.
const TIMEOUT_MS = { hosted: 30_000, ollama: 90_000 };

/**
 * Every AI feature calls models through here: it picks the caller's
 * provider, makes the call and records it in AiRequest (model, tokens,
 * cost, duration), successful or not. Prompts and answers are not stored.
 */
@Injectable()
export class AiService {
  private readonly logger = new Logger(AiService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly keys: AiKeysService,
    private readonly models: AiModelFactory,
  ) {}

  async generate(options: AiGenerateOptions): Promise<AiGenerateResult> {
    const credentials = await this.keys.resolveCredentials(
      options.userId,
      options.provider,
    );
    const { provider, model } = credentials;
    const started = Date.now();

    try {
      const result = await generateText({
        model: this.models.create(credentials),
        instructions: options.instructions,
        prompt: options.prompt,
        maxOutputTokens: options.maxOutputTokens,
        maxRetries: 1,
        timeout:
          provider === AiProvider.OLLAMA
            ? TIMEOUT_MS.ollama
            : TIMEOUT_MS.hosted,
      });
      const { inputTokens, outputTokens } = result.usage;
      const generated: AiGenerateResult = {
        text: result.text.trim(),
        provider,
        model,
        inputTokens: inputTokens ?? null,
        outputTokens: outputTokens ?? null,
        costUsd: computeCostUsd(provider, model, inputTokens, outputTokens),
        durationMs: Date.now() - started,
      };
      await this.record(options, generated, AiRequestStatus.SUCCESS);
      return generated;
    } catch (error) {
      const failure = this.toAppException(error);
      const code = (failure.getResponse() as { code: ErrorCode }).code;
      // Status code only: provider error messages can echo parts of the key.
      this.logger.warn(
        `AI ${options.feature} via ${provider}/${model} failed: ${code}` +
          ` (provider status ${this.providerStatus(error) ?? 'n/a'})`,
      );
      await this.record(
        options,
        {
          provider,
          model,
          inputTokens: null,
          outputTokens: null,
          costUsd: null,
          durationMs: Date.now() - started,
        },
        AiRequestStatus.ERROR,
        code,
      );
      throw failure;
    }
  }

  private async record(
    options: AiGenerateOptions,
    result: Omit<AiGenerateResult, 'text'>,
    status: AiRequestStatus,
    errorCode?: ErrorCode,
  ): Promise<void> {
    try {
      await this.prisma.aiRequest.create({
        data: {
          userId: options.userId,
          spaceId: options.spaceId,
          feature: options.feature,
          provider: result.provider,
          model: result.model,
          inputTokens: result.inputTokens,
          outputTokens: result.outputTokens,
          costUsd: result.costUsd,
          durationMs: result.durationMs,
          status,
          errorCode,
        },
      });
    } catch (error) {
      // Usage bookkeeping must not cost the user an answer they paid for.
      this.logger.error(
        `Failed to record AI request: ${(error as Error).message}`,
      );
    }
  }

  private toAppException(error: unknown): AppException {
    if (error instanceof AppException) return error;
    const status = this.providerStatus(error);
    if (status === 401 || status === 403) {
      return new AppException(
        ERROR_CODES.AI_INVALID_API_KEY,
        HttpStatus.BAD_REQUEST,
        'The provider rejected the API key',
      );
    }
    if (status === 429) {
      return new AppException(
        ERROR_CODES.AI_RATE_LIMITED,
        HttpStatus.TOO_MANY_REQUESTS,
        'The provider is rate limiting this key',
      );
    }
    return new AppException(
      ERROR_CODES.AI_PROVIDER_ERROR,
      HttpStatus.BAD_GATEWAY,
      'The AI provider could not answer',
      status ? { providerStatus: status } : undefined,
      { cause: error },
    );
  }

  private providerStatus(error: unknown): number | undefined {
    const inner = RetryError.isInstance(error) ? error.lastError : error;
    return APICallError.isInstance(inner) ? inner.statusCode : undefined;
  }
}
