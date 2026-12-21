import { APICallError } from 'ai';
import { MockLanguageModelV4 } from 'ai/test';

/** A model that answers `text` and reports the given token usage. */
export function mockModelAnswering(
  text: string,
  usage: { input: number; output: number } = { input: 100, output: 20 },
): MockLanguageModelV4 {
  return new MockLanguageModelV4({
    doGenerate: () =>
      Promise.resolve({
        content: [{ type: 'text', text }],
        finishReason: { unified: 'stop', raw: 'stop' },
        usage: {
          inputTokens: {
            total: usage.input,
            noCache: usage.input,
            cacheRead: undefined,
            cacheWrite: undefined,
          },
          outputTokens: {
            total: usage.output,
            text: usage.output,
            reasoning: undefined,
          },
        },
        warnings: [],
      }),
  });
}

/**
 * A model whose provider answers with an HTTP error, e.g. 401 for a bad key,
 * optionally with the provider's JSON error body.
 */
export function mockModelFailing(
  statusCode: number,
  responseBody?: unknown,
): MockLanguageModelV4 {
  return new MockLanguageModelV4({
    doGenerate: () =>
      Promise.reject(
        new APICallError({
          message: `Provider error ${statusCode}`,
          url: 'https://provider.test/v1',
          requestBodyValues: {},
          statusCode,
          responseBody:
            responseBody === undefined
              ? undefined
              : JSON.stringify(responseBody),
          isRetryable: false,
        }),
      ),
  });
}

/** The prompt text the model received in its first call. */
export function promptText(model: MockLanguageModelV4): string {
  return JSON.stringify(model.doGenerateCalls[0]?.prompt ?? []);
}
