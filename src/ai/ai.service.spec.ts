import { AiProvider } from '@prisma/client';
import type { MockLanguageModelV4 } from 'ai/test';
import { AiService } from './ai.service';
import { AppException } from '../common/exceptions/app.exception';
import { buildPrismaMock } from '../../test/helpers/prisma-mock';
import {
  mockModelAnswering,
  mockModelFailing,
} from '../../test/helpers/ai-model-mock';

function buildService(model: MockLanguageModelV4, createRow = vi.fn()) {
  const prisma = buildPrismaMock({ aiRequest: { create: createRow } });
  const keys = {
    resolveCredentials: vi.fn().mockResolvedValue({
      provider: AiProvider.ANTHROPIC,
      model: 'claude-haiku-5-5',
      apiKey: 'sk-test',
    }),
  };
  const models = { create: vi.fn().mockReturnValue(model) };
  const service = new AiService(prisma as never, keys as never, models);
  return { service, prisma, keys };
}

const options = {
  userId: 'u1',
  spaceId: 's1',
  feature: 'insights' as const,
  instructions: 'Be brief.',
  prompt: '{"totalExpense":"10"}',
  maxOutputTokens: 100,
};

const codeOf = (error: unknown) =>
  ((error as AppException).getResponse() as { code: string }).code;

describe('AiService', () => {
  it('returns the answer with usage and cost, and records the call', async () => {
    const model = mockModelAnswering('  - Spent less  ', {
      input: 1_000,
      output: 200,
    });
    const { service, prisma } = buildService(model);

    const result = await service.generate(options);

    expect(result).toMatchObject({
      text: '- Spent less',
      provider: 'ANTHROPIC',
      model: 'claude-haiku-5-5',
      inputTokens: 1_000,
      outputTokens: 200,
    });
    expect(result.costUsd?.toString()).toBe('0.0002');
    expect(prisma.aiRequest.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        userId: 'u1',
        spaceId: 's1',
        feature: 'insights',
        provider: 'ANTHROPIC',
        model: 'claude-haiku-5-5',
        inputTokens: 1_000,
        outputTokens: 200,
        status: 'SUCCESS',
        durationMs: expect.any(Number) as number,
      }) as object,
    });
  });

  it('never stores the prompt or the answer', async () => {
    const { service, prisma } = buildService(
      mockModelAnswering('secret answer'),
    );

    await service.generate(options);

    const row = JSON.stringify(prisma.aiRequest.create.mock.calls[0][0]);
    expect(row).not.toContain('secret answer');
    expect(row).not.toContain('totalExpense');
  });

  it.each([
    [401, 'AI_INVALID_API_KEY', 400],
    [403, 'AI_INVALID_API_KEY', 400],
    [429, 'AI_RATE_LIMITED', 429],
    [500, 'AI_PROVIDER_ERROR', 502],
  ])(
    'maps provider status %i to %s and records the failure',
    async (providerStatus, code, status) => {
      const { service, prisma } = buildService(
        mockModelFailing(providerStatus),
      );

      const error = await service.generate(options).catch((e: unknown) => e);

      expect(error).toBeInstanceOf(AppException);
      expect(codeOf(error)).toBe(code);
      expect((error as AppException).getStatus()).toBe(status);
      expect(prisma.aiRequest.create).toHaveBeenCalledWith({
        data: expect.objectContaining({
          status: 'ERROR',
          errorCode: code,
          costUsd: null,
        }) as object,
      });
    },
  );

  it.each([
    [
      'OpenAI',
      { error: { message: 'gone sk-abc', code: 'model_not_found' } },
      'model_not_found',
    ],
    [
      'Anthropic',
      { type: 'error', error: { type: 'not_found_error', message: 'x' } },
      'not_found_error',
    ],
    ['Google', { error: { code: 404, status: 'NOT_FOUND' } }, 'NOT_FOUND'],
  ])(
    'turns a %s 404 into AI_MODEL_NOT_FOUND with its machine code only',
    async (_, body, providerCode) => {
      const { service } = buildService(mockModelFailing(404, body));

      const error = (await service
        .generate(options)
        .catch((e: unknown) => e)) as AppException;

      expect(codeOf(error)).toBe('AI_MODEL_NOT_FOUND');
      expect(error.getStatus()).toBe(400);
      expect(error.getResponse()).toMatchObject({
        details: {
          provider: 'ANTHROPIC',
          model: 'claude-haiku-5-5',
          providerStatus: 404,
          providerCode,
        },
      });
      expect(JSON.stringify(error.getResponse())).not.toContain('sk-abc');
    },
  );

  it('ignores a provider error body that is not JSON', async () => {
    const { service } = buildService(mockModelFailing(502));

    const error = (await service
      .generate(options)
      .catch((e: unknown) => e)) as AppException;

    expect(codeOf(error)).toBe('AI_PROVIDER_ERROR');
    expect(error.getResponse()).toMatchObject({
      details: { providerStatus: 502 },
    });
  });

  it('still answers when recording the call fails', async () => {
    const { service } = buildService(
      mockModelAnswering('ok'),
      vi.fn().mockRejectedValue(new Error('db down')),
    );

    await expect(service.generate(options)).resolves.toMatchObject({
      text: 'ok',
    });
  });
});
