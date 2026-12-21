import { Injectable } from '@nestjs/common';
import { AiProvider } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import {
  AnalyticsResponse,
  AnalyticsService,
} from '../analytics/analytics.service';
import { AiGenerateResult, AiService } from './ai.service';

export interface InsightsRequest {
  userId: string;
  spaceId: string;
  from: string;
  to: string;
  tz?: string;
  provider?: AiProvider;
}

const LANGUAGES: Record<string, string> = { en: 'English', uk: 'Ukrainian' };

// The categories that explain most of the spending; the rest is noise for
// a short summary and only costs tokens.
const MAX_CATEGORIES = 15;

const INSTRUCTIONS = (language: string) =>
  [
    'You are the assistant of a family expense tracker.',
    'You get one period of a family budget as JSON: totals, the previous',
    'period of the same length, and spending by category with monthly limits',
    '(pct is spent / limit in percent; 0 when there is no limit). Amounts are',
    'in `currency`; a limit carries its own currency code.',
    'Write 3 to 5 short bullet points with the most useful observations:',
    'changes against the previous period, categories over or close to their',
    'limit, the biggest categories, and one practical suggestion.',
    'Use only numbers from the data; never invent figures.',
    `Answer in ${language}. Plain text bullets starting with "- ", no headings.`,
  ].join(' ');

@Injectable()
export class AiInsightsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly analytics: AnalyticsService,
    private readonly ai: AiService,
  ) {}

  async generate(request: InsightsRequest): Promise<AiGenerateResult> {
    const [analytics, user] = await Promise.all([
      this.analytics.getAnalytics(request.spaceId, {
        from: request.from,
        to: request.to,
        tz: request.tz,
      }),
      this.prisma.user.findUniqueOrThrow({
        where: { id: request.userId },
        select: { locale: true },
      }),
    ]);

    return this.ai.generate({
      userId: request.userId,
      spaceId: request.spaceId,
      feature: 'insights',
      provider: request.provider,
      instructions: INSTRUCTIONS(LANGUAGES[user.locale] ?? LANGUAGES.en),
      prompt: JSON.stringify(summarize(analytics)),
      maxOutputTokens: 2_000,
    });
  }
}

/**
 * Aggregates only: no notes, member names or single transactions leave the
 * server, whichever provider the user picked.
 */
export function summarize(analytics: AnalyticsResponse) {
  return {
    currency: analytics.currency,
    period: analytics.period,
    totalExpense: analytics.totalExpense.toString(),
    totalIncome: analytics.totalIncome.toString(),
    previousPeriodExpense: analytics.previousPeriodExpense.toString(),
    previousPeriodIncome: analytics.previousPeriodIncome.toString(),
    byCategory: analytics.byCategory
      .filter((c) => !c.spent.isZero() || c.limit !== null)
      .sort((a, b) => b.spent.comparedTo(a.spent))
      .slice(0, MAX_CATEGORIES)
      .map((c) => ({
        name: c.name,
        spent: c.spent.toString(),
        // A category's limit can be in its own currency.
        limit: c.limit ? `${c.limit.toString()} ${c.currency}` : null,
        pct: c.pct,
      })),
  };
}
