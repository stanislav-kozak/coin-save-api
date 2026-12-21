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
      const failure = this.toAppException(error, provider, model);
      const code = (failure.getResponse() as { code: ErrorCode }).code;
      const { status, providerCode } = providerError(error);
      // Status and machine code only: provider messages can echo the key.
      this.logger.warn(
        `AI ${options.feature} via ${provider}/${model} failed: ${code}` +
          ` (provider status ${status ?? 'n/a'}, code ${providerCode ?? 'n/a'})`,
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

  private toAppException(
    error: unknown,
    provider: AiProvider,
    model: string,
  ): AppException {
    if (error instanceof AppException) return error;
    const { status, providerCode } = providerError(error);
    const details = {
      ...(status ? { providerStatus: status } : {}),
      ...(providerCode ? { providerCode } : {}),
    };
    if (status === 401 || status === 403) {
      return new AppException(
        ERROR_CODES.AI_INVALID_API_KEY,
        HttpStatus.BAD_REQUEST,
        'The provider rejected the API key',
        details,
      );
    }
    if (status === 404) {
      // Retired model, a typo in the user's model id, or one the key's
      // account has no access to: the fix is another model either way.
      return new AppException(
        ERROR_CODES.AI_MODEL_NOT_FOUND,
        HttpStatus.BAD_REQUEST,
        'The provider has no such model for this key',
        { provider, model, ...details },
      );
    }
    if (status === 429) {
      return new AppException(
        ERROR_CODES.AI_RATE_LIMITED,
        HttpStatus.TOO_MANY_REQUESTS,
        'The provider is rate limiting this key',
        details,
      );
    }
    return new AppException(
      ERROR_CODES.AI_PROVIDER_ERROR,
      HttpStatus.BAD_GATEWAY,
      'The AI provider could not answer',
      Object.keys(details).length ? details : undefined,
      { cause: error },
    );
  }
}

/**
 * HTTP status and the provider's machine-readable error code, e.g. OpenAI
 * `error.code` "model_not_found", Anthropic `error.type` "not_found_error",
 * Google `error.status` "NOT_FOUND". Never the message: it can echo the key.
 */
export function providerError(error: unknown): {
  status?: number;
  providerCode?: string;
} {
  const inner = RetryError.isInstance(error) ? error.lastError : error;
  if (!APICallError.isInstance(inner)) return {};
  let providerCode: string | undefined;
  try {
    const body = JSON.parse(inner.responseBody ?? '') as {
      error?: { code?: unknown; type?: unknown; status?: unknown };
    };
    const candidate = [
      body.error?.code,
      body.error?.type,
      body.error?.status,
    ].find((v) => typeof v === 'string');
    if (typeof candidate === 'string' && /^[\w.-]{1,64}$/.test(candidate)) {
      providerCode = candidate;
    }
  } catch {
    // Not JSON (e.g. an HTML error page): status only.
  }
  return { status: inner.statusCode, providerCode };
}
