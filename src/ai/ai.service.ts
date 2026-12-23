import { HttpStatus, Injectable, Logger } from '@nestjs/common';
import { AiProvider, AiRequestStatus, Prisma } from '@prisma/client';
import {
  APICallError,
  RetryError,
  generateText,
  isStepCount,
  streamText,
  type ModelMessage,
  type ToolSet,
} from 'ai';
import { PrismaService } from '../prisma/prisma.service';
import { AppException } from '../common/exceptions/app.exception';
import { ERROR_CODES, ErrorCode } from '../common/constants/error-codes';
import { AiKeysService } from './ai-keys.service';
import { AiModelFactory, type ModelCredentials } from './ai-model.factory';
import { computeCostUsd } from './ai-providers';

export type AiFeature = 'test' | 'insights' | 'advisor' | 'assistant';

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

export interface AiStreamOptions {
  userId: string;
  spaceId?: string;
  feature: AiFeature;
  credentials: ModelCredentials;
  instructions: string;
  messages: ModelMessage[];
  /** Tools the model may call; their execute() runs during the stream. */
  tools?: ToolSet;
  /** Model calls at most (text, tool calls, text...); default 4. */
  maxSteps?: number;
  maxOutputTokens: number;
  abortSignal?: AbortSignal;
  onText: (delta: string) => void;
}

// A small model on the VPS CPU is far slower than a hosted API.
const TIMEOUT_MS = { hosted: 30_000, ollama: 90_000 };
// A streamed answer may take several steps (text, tool calls, more text).
const STREAM_TIMEOUT_MS = { hosted: 90_000, ollama: 180_000 };
// Text, tool calls, then the closing text: room for one more round.
const MAX_STREAM_STEPS = 4;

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
      throw await this.fail(options, error, provider, model, started);
    }
  }

  /**
   * Streams an answer: text deltas go to onText as they arrive, tool calls
   * run their execute(). Recorded in AiRequest like generate(). The caller
   * resolves the credentials first, so a missing key fails before any
   * response is streamed.
   */
  async stream(options: AiStreamOptions): Promise<AiGenerateResult> {
    const { provider, model } = options.credentials;
    const started = Date.now();
    const isOllama = provider === AiProvider.OLLAMA;
    let text = '';

    try {
      const result = streamText({
        model: this.models.create(options.credentials),
        instructions: options.instructions,
        messages: options.messages,
        tools: options.tools,
        stopWhen: isStepCount(options.maxSteps ?? MAX_STREAM_STEPS),
        maxOutputTokens: options.maxOutputTokens,
        maxRetries: 1,
        timeout: isOllama ? STREAM_TIMEOUT_MS.ollama : STREAM_TIMEOUT_MS.hosted,
        abortSignal: options.abortSignal,
        // Errors arrive as stream parts and are handled below; the default
        // handler would log provider messages, which can echo the key.
        onError: () => undefined,
      });
      // Text of a step after tool calls continues the answer: keep it
      // apart from the text before, or sentences run together.
      let newStep = false;
      for await (const part of result.fullStream) {
        if (part.type === 'start-step') {
          newStep = true;
        } else if (part.type === 'text-delta') {
          let delta = part.text;
          if (newStep && delta) {
            if (text && !/\s$/.test(text) && !/^\s/.test(delta)) {
              delta = `\n\n${delta}`;
            }
            newStep = false;
          }
          text += delta;
          options.onText(delta);
        } else if (part.type === 'error') {
          throw part.error;
        } else if (part.type === 'tool-error') {
          // A tool's execute() threw: a bug on our side, not the model's.
          throw part.error;
        }
      }
      const { inputTokens, outputTokens } = await result.totalUsage;
      const generated: AiGenerateResult = {
        text: text.trim(),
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
      throw await this.fail(options, error, provider, model, started);
    }
  }

  private async fail(
    options: Pick<AiGenerateOptions, 'userId' | 'spaceId' | 'feature'>,
    error: unknown,
    provider: AiProvider,
    model: string,
    started: number,
  ): Promise<AppException> {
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
    return failure;
  }

  private async record(
    options: Pick<AiGenerateOptions, 'userId' | 'spaceId' | 'feature'>,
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
