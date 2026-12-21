import { AiProvider } from '@prisma/client';
import { computeCostUsd } from './ai-providers';

describe('computeCostUsd', () => {
  it('prices input and output tokens per million', () => {
    // 0.10 * 1000 / 1e6 + 0.50 * 200 / 1e6 = 0.0001 + 0.0001
    const cost = computeCostUsd(
      AiProvider.ANTHROPIC,
      'claude-haiku-5-5',
      1_000,
      200,
    );

    expect(cost?.toString()).toBe('0.0002');
  });

  it('keeps sub-cent precision to 8 decimal places', () => {
    const cost = computeCostUsd(AiProvider.OPENAI, 'gpt-5.4-mini', 7, 3);

    // 0.75 * 7 / 1e6 + 4.5 * 3 / 1e6 = 0.00001875
    expect(cost?.toString()).toBe('0.00001875');
  });

  it('is free for the self-hosted model', () => {
    expect(
      computeCostUsd(AiProvider.OLLAMA, 'gemma3:1b', 5_000, 500)?.toString(),
    ).toBe('0');
  });

  it('is unknown for a model without a price or without usage', () => {
    expect(computeCostUsd(AiProvider.OPENAI, 'gpt-unknown', 10, 10)).toBeNull();
    expect(
      computeCostUsd(AiProvider.ANTHROPIC, 'claude-haiku-5-5', undefined, 10),
    ).toBeNull();
  });
});
