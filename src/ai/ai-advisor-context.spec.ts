import { Prisma } from '@prisma/client';
import type { AnalyticsResponse } from '../analytics/analytics.service';
import {
  ProposedAction,
  advisorTools,
  buildAdvisorData,
  countryFromCurrency,
  historyWindow,
} from './ai-advisor-context';

const D = (v: number | string) => new Prisma.Decimal(v);

function analytics(
  overrides: Partial<AnalyticsResponse> = {},
): AnalyticsResponse {
  return {
    currency: 'UAH',
    period: { from: '2026-12-01', to: '2026-12-31' },
    timeZone: 'Europe/Kyiv',
    totalExpense: D(30000),
    totalIncome: D(40000),
    previousPeriodExpense: D(28000),
    previousPeriodIncome: D(40000),
    byCategory: [],
    byDay: [],
    expenses: [],
    ...overrides,
  };
}

const spent = (categoryId: string | null, amount: number) => ({
  categoryId,
  name: 'x',
  icon: null,
  color: null,
  spent: D(amount),
  currency: 'UAH',
  spentInCurrency: D(amount),
  limit: null,
  pct: 0,
});

const category = (id: string, name: string, limit: number | null = null) => ({
  id,
  name,
  icon: null,
  color: null,
  currency: null,
  monthlyLimit: limit === null ? null : D(limit),
});

describe('countryFromCurrency', () => {
  it('names the country only when the currency is unambiguous', () => {
    expect(countryFromCurrency('UAH')).toBe('UA');
    expect(countryFromCurrency('PLN')).toBe('PL');
    expect(countryFromCurrency('EUR')).toBeNull();
    expect(countryFromCurrency('USD')).toBeNull();
  });
});

describe('historyWindow', () => {
  it('takes the 3 whole months before the period month', () => {
    expect(historyWindow('2026-12-01', new Date('2025-01-10'))).toEqual({
      from: '2026-09-01',
      to: '2026-11-30',
      months: 3,
    });
    // Across a year boundary.
    expect(historyWindow('2026-02-15', new Date('2025-01-10'))).toEqual({
      from: '2025-11-01',
      to: '2026-01-31',
      months: 3,
    });
  });

  it('skips months before the space existed and its partial first month', () => {
    expect(historyWindow('2026-12-01', new Date('2026-10-15'))).toEqual({
      from: '2026-11-01',
      to: '2026-11-30',
      months: 1,
    });
    expect(historyWindow('2026-12-01', new Date('2026-10-01'))).toEqual({
      from: '2026-10-01',
      to: '2026-11-30',
      months: 2,
    });
    expect(historyWindow('2026-12-01', new Date('2026-11-20'))).toBeNull();
  });
});

describe('buildAdvisorData', () => {
  it('sends aggregates with refs, averages and the savings rate', () => {
    const { data, refs } = buildAdvisorData({
      country: 'UA',
      primaryCurrency: 'UAH',
      members: 2,
      current: analytics({
        byCategory: [spent('cat-food', 12000), spent(null, 500)],
      }),
      history: {
        analytics: analytics({ byCategory: [spent('cat-food', 31000)] }),
        months: 3,
      },
      categories: [
        category('cat-food', 'Їжа', 10000),
        category('cat-fun', 'Розваги'),
      ],
      recurring: [
        {
          categoryId: 'cat-fun',
          type: 'EXPENSE',
          amount: D(300),
          currency: 'UAH',
        },
      ],
    });

    expect(data).toMatchObject({
      country: 'UA',
      members: 2,
      savingsRatePct: 25,
      historyMonths: 3,
      uncategorizedSpent: '500',
      categories: [
        {
          ref: 'c1',
          name: 'Їжа',
          currency: 'UAH',
          limit: '10000',
          spent: '12000',
          avgMonthly: '10333',
        },
        {
          ref: 'c2',
          name: 'Розваги',
          limit: null,
          spent: '0',
          avgMonthly: '0',
        },
      ],
      recurring: [{ type: 'EXPENSE', category: 'c2', monthly: '300 UAH' }],
    });
    expect(refs.get('c1')?.id).toBe('cat-food');
    // Ids never reach the model.
    expect(JSON.stringify(data)).not.toContain('cat-food');
  });

  it('has no savings rate without income and no averages without history', () => {
    const { data } = buildAdvisorData({
      country: null,
      primaryCurrency: 'EUR',
      members: 1,
      current: analytics({ totalIncome: D(0) }),
      history: null,
      categories: [category('a', 'Food')],
      recurring: [],
    });
    expect(data.savingsRatePct).toBeNull();
    expect(data.categories[0].avgMonthly).toBeNull();
  });
});

describe('advisorTools', () => {
  function setup() {
    const { refs } = buildAdvisorData({
      country: null,
      primaryCurrency: 'EUR',
      members: 1,
      current: analytics(),
      history: null,
      categories: [category('a', 'Food'), category('b', 'Fun')],
      recurring: [],
    });
    const actions: ProposedAction[] = [];
    const tools = advisorTools(refs, ['Food', 'Fun'], (a) => actions.push(a));
    const run = (name: string, input: unknown) =>
      (tools[name].execute as (input: unknown, options: unknown) => unknown)(
        input,
        { toolCallId: 'x', messages: [] },
      );
    return { actions, run };
  }

  it('rounds limits and refuses unknown or repeated categories', async () => {
    const { actions, run } = setup();
    expect(
      await run('suggest_limit', {
        category: 'c1',
        monthlyLimit: 0.3,
        reason: 'r',
      }),
    ).toEqual({ ok: true });
    expect(actions[0].monthlyLimit?.toString()).toBe('1');
    expect(
      await run('suggest_limit', {
        category: 'c1',
        monthlyLimit: 5,
        reason: 'r',
      }),
    ).toEqual({ error: 'Already suggested a change for c1' });
    expect(
      await run('suggest_limit', {
        category: 'c7',
        monthlyLimit: 5,
        reason: 'r',
      }),
    ).toEqual({ error: 'Unknown category ref c7' });
    expect(actions).toHaveLength(1);
  });

  it('refuses a split into names that exist or repeat', async () => {
    const { actions, run } = setup();
    const split = (names: string[]) =>
      run('suggest_split', {
        category: 'c2',
        into: names.map((name) => ({ name, monthlyLimit: null })),
        reason: 'r',
      });
    expect(await split(['Cinema', 'food'])).toEqual({
      error: 'Category name "food" already exists',
    });
    expect(await split(['Cinema', 'cinema '])).toEqual({
      error: 'Category name "cinema" already exists',
    });
    expect(await split([' Cinema ', 'Games'])).toEqual({ ok: true });
    expect(actions[0].parts).toEqual([
      { name: 'Cinema', monthlyLimit: null },
      { name: 'Games', monthlyLimit: null },
    ]);
  });
});
