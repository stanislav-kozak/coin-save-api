import { Prisma } from '@prisma/client';
import type { AnalyticsResponse } from '../analytics/analytics.service';
import { summarize } from './ai-insights.service';

const D = (v: string | number) => new Prisma.Decimal(v);

const category = (
  name: string,
  spent: number,
  limit: number | null = null,
  currency = 'EUR',
) => ({
  categoryId: name,
  name,
  icon: null,
  color: null,
  spent: D(spent),
  currency,
  spentInCurrency: D(spent),
  limit: limit === null ? null : D(limit),
  pct: limit ? Math.round((spent / limit) * 100) : 0,
});

const analytics: AnalyticsResponse = {
  currency: 'EUR',
  period: { from: '2026-12-01', to: '2026-12-31' },
  timeZone: 'Europe/Kyiv',
  totalExpense: D('450.5'),
  totalIncome: D(2000),
  previousPeriodExpense: D(380),
  previousPeriodIncome: D(2000),
  byCategory: [
    category('Transport', 50),
    category('Food', 400.5, 350),
    category('Gifts', 0),
    category('Travel', 0, 300, 'USD'),
  ],
  byDay: [],
  expenses: [
    {
      note: 'Birthday present for Olena',
      createdByName: 'Olena',
    } as AnalyticsResponse['expenses'][number],
  ],
};

describe('summarize', () => {
  it('sends totals and categories by spending, skipping empty ones without a limit', () => {
    expect(summarize(analytics)).toEqual({
      currency: 'EUR',
      period: { from: '2026-12-01', to: '2026-12-31' },
      totalExpense: '450.5',
      totalIncome: '2000',
      previousPeriodExpense: '380',
      previousPeriodIncome: '2000',
      byCategory: [
        { name: 'Food', spent: '400.5', limit: '350 EUR', pct: 114 },
        { name: 'Transport', spent: '50', limit: null, pct: 0 },
        { name: 'Travel', spent: '0', limit: '300 USD', pct: 0 },
      ],
    });
  });

  it('leaves out notes, member names and single transactions', () => {
    const json = JSON.stringify(summarize(analytics));

    expect(json).not.toContain('Olena');
    expect(json).not.toContain('Birthday');
  });
});
