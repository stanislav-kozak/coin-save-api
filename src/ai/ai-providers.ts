import { AiProvider, Prisma } from '@prisma/client';

// Providers a user can store their own key for. OLLAMA is self-hosted and
// needs none: it is configured for everyone with OLLAMA_BASE_URL.
export const BYOK_PROVIDERS = [
  AiProvider.ANTHROPIC,
  AiProvider.OPENAI,
  AiProvider.GOOGLE,
] as const;

export type ByokProvider = (typeof BYOK_PROVIDERS)[number];

// For ParseEnumPipe, which wants an enum-like object.
export const BYOK_PROVIDER_ENUM = Object.fromEntries(
  BYOK_PROVIDERS.map((p) => [p, p]),
) as { [P in ByokProvider]: P };

// Cheap, fast models: the first features are short summaries. A user can
// pick another model per key (AiProviderKey.model).
export const DEFAULT_MODELS: Record<ByokProvider, string> = {
  ANTHROPIC: 'claude-haiku-5-5',
  // gpt-5-mini was shut down in the API on 2026-12-11.
  OPENAI: 'gpt-5.4-mini',
  GOOGLE: 'gemini-3.8-flash',
};

export const DEFAULT_OLLAMA_MODEL = 'gemma3:1b';

interface ModelPrice {
  inputPerMTok: string;
  outputPerMTok: string;
}

// USD per million tokens, standard tier, prompts under 100k tokens (Haiku 5.5
// costs more above that; our prompts are a few thousand tokens at most).
// Prices change: update this table when a provider changes them. A model
// that is missing here is still usable, its requests just get costUsd null.
// Sources (2026-12): platform.claude.com/docs/en/about-claude/pricing;
// developers.openai.com/api/docs/pricing; Gemini as reported by aggregators,
// at the standard price that applies from 2027-01-01.
const MODEL_PRICES: Record<string, ModelPrice> = {
  'claude-haiku-5-5': { inputPerMTok: '0.10', outputPerMTok: '0.50' },
  'claude-sonnet-5-5': { inputPerMTok: '2', outputPerMTok: '10' },
  'claude-opus-5-5': { inputPerMTok: '4', outputPerMTok: '20' },
  'gpt-5.4-mini': { inputPerMTok: '0.75', outputPerMTok: '4.50' },
  'gpt-6.1-terra': { inputPerMTok: '1', outputPerMTok: '5' },
  'gemini-3.8-flash': { inputPerMTok: '1.50', outputPerMTok: '7.50' },
};

// Models offered in the picker, in display order, the default first. A
// user may still save any other model id (checked by POST /ai/test).
const MODEL_CHOICES: Record<ByokProvider, string[]> = {
  ANTHROPIC: ['claude-haiku-5-5', 'claude-sonnet-5-5', 'claude-opus-5-5'],
  OPENAI: ['gpt-5.4-mini', 'gpt-6.1-terra'],
  GOOGLE: ['gemini-3.8-flash'],
};

export interface AiModelOption {
  id: string;
  isDefault: boolean;
  inputPerMTok: string | null;
  outputPerMTok: string | null;
}

export function modelOptions(provider: ByokProvider): AiModelOption[] {
  return MODEL_CHOICES[provider].map((id) => ({
    id,
    isDefault: id === DEFAULT_MODELS[provider],
    inputPerMTok: MODEL_PRICES[id]?.inputPerMTok ?? null,
    outputPerMTok: MODEL_PRICES[id]?.outputPerMTok ?? null,
  }));
}

export function ollamaModelOptions(model: string): AiModelOption[] {
  return [
    { id: model, isDefault: true, inputPerMTok: '0', outputPerMTok: '0' },
  ];
}

const MILLION = new Prisma.Decimal(1_000_000);

export function computeCostUsd(
  provider: AiProvider,
  model: string,
  inputTokens: number | undefined,
  outputTokens: number | undefined,
): Prisma.Decimal | null {
  if (provider === AiProvider.OLLAMA) return new Prisma.Decimal(0);
  const price = MODEL_PRICES[model];
  if (!price || inputTokens === undefined || outputTokens === undefined) {
    return null;
  }
  return new Prisma.Decimal(price.inputPerMTok)
    .mul(inputTokens)
    .add(new Prisma.Decimal(price.outputPerMTok).mul(outputTokens))
    .div(MILLION)
    .toDecimalPlaces(8);
}
