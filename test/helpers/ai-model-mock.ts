import { APICallError } from 'ai';
import type { LanguageModelV4StreamPart } from '@ai-sdk/provider';
import { MockLanguageModelV4, simulateReadableStream } from 'ai/test';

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

const usageOf = (input: number, output: number) => ({
  inputTokens: {
    total: input,
    noCache: input,
    cacheRead: undefined,
    cacheWrite: undefined,
  },
  outputTokens: { total: output, text: output, reasoning: undefined },
});

/** One model call of a streamed answer: text and/or tool calls. */
export interface MockStreamStep {
  text?: string[];
  toolCalls?: { name: string; input: unknown }[];
  usage?: { input: number; output: number };
  // This call fails with an HTTP error from the provider instead.
  failWith?: number;
}

/**
 * A model that streams: each call answers the next step (text pieces,
 * then tool calls). After a step with tool calls the SDK calls again
 * with the tool results, which answers the following step.
 */
export function mockModelStreaming(
  steps: MockStreamStep[],
): MockLanguageModelV4 {
  let call = 0;
  return new MockLanguageModelV4({
    doStream: () => {
      const step = steps[Math.min(call++, steps.length - 1)];
      if (step.failWith) {
        return Promise.reject(providerFailure(step.failWith));
      }
      const usage = step.usage ?? { input: 100, output: 20 };
      const chunks: LanguageModelV4StreamPart[] = [
        { type: 'stream-start', warnings: [] },
      ];
      if (step.text?.length) {
        chunks.push({ type: 'text-start', id: 't' });
        for (const delta of step.text) {
          chunks.push({ type: 'text-delta', id: 't', delta });
        }
        chunks.push({ type: 'text-end', id: 't' });
      }
      (step.toolCalls ?? []).forEach((toolCall, i) => {
        chunks.push({
          type: 'tool-call',
          toolCallId: `call-${call}-${i}`,
          toolName: toolCall.name,
          input: JSON.stringify(toolCall.input),
        });
      });
      chunks.push({
        type: 'finish',
        finishReason: step.toolCalls?.length
          ? { unified: 'tool-calls', raw: 'tool_calls' }
          : { unified: 'stop', raw: 'stop' },
        usage: usageOf(usage.input, usage.output),
      });
      return Promise.resolve({
        stream: simulateReadableStream({ chunks }),
      });
    },
  });
}

function providerFailure(statusCode: number): APICallError {
  return new APICallError({
    message: `Provider error ${statusCode}`,
    url: 'https://provider.test/v1',
    requestBodyValues: {},
    statusCode,
    isRetryable: false,
  });
}

/** A streaming model whose provider answers with an HTTP error. */
export function mockModelStreamFailing(
  statusCode: number,
): MockLanguageModelV4 {
  return new MockLanguageModelV4({
    doStream: () => Promise.reject(providerFailure(statusCode)),
  });
}

/** What the model got in its n-th streamed call (instructions + messages). */
export function streamPromptText(model: MockLanguageModelV4, n = 0): string {
  return JSON.stringify(model.doStreamCalls[n]?.prompt ?? []);
}
