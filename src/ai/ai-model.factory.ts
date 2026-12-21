import { Injectable } from '@nestjs/common';
import { AiProvider } from '@prisma/client';
import type { LanguageModel } from 'ai';
import { createAnthropic } from '@ai-sdk/anthropic';
import { createGoogleGenerativeAI } from '@ai-sdk/google';
import { createOpenAI } from '@ai-sdk/openai';
import { createOpenAICompatible } from '@ai-sdk/openai-compatible';

export interface ModelCredentials {
  provider: AiProvider;
  model: string;
  // The user's key; for OLLAMA, the server's base URL instead.
  apiKey?: string;
  baseUrl?: string;
}

/**
 * The one place that knows how each provider is reached. Everything else
 * works with the AI SDK's provider-neutral LanguageModel. Tests replace
 * this provider with one that returns a mock model.
 */
@Injectable()
export class AiModelFactory {
  create(credentials: ModelCredentials): LanguageModel {
    const { provider, model, apiKey, baseUrl } = credentials;
    switch (provider) {
      case AiProvider.ANTHROPIC:
        return createAnthropic({ apiKey })(model);
      case AiProvider.OPENAI:
        return createOpenAI({ apiKey })(model);
      case AiProvider.GOOGLE:
        return createGoogleGenerativeAI({ apiKey })(model);
      case AiProvider.OLLAMA:
        // Ollama serves an OpenAI-compatible API under /v1.
        return createOpenAICompatible({
          name: 'ollama',
          baseURL: `${baseUrl!.replace(/\/+$/, '')}/v1`,
          includeUsage: true,
        })(model);
    }
  }
}
