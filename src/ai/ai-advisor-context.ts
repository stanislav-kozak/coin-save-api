import { randomUUID } from 'crypto';
import { AiActionType, Prisma, type TransactionType } from '@prisma/client';
import { tool, type ToolSet } from 'ai';
import { z } from 'zod';
import type { AnalyticsResponse } from '../analytics/analytics.service';

// Months of history behind each category's average, the base for limits.
export const HISTORY_MONTHS = 3;
const MAX_SPLIT_PARTS = 4;

// Where the currency alone names the country. EUR and USD don't.
const CURRENCY_COUNTRY: Record<string, string> = {
  UAH: 'UA',
  PLN: 'PL',
  CZK: 'CZ',
  GBP: 'GB',
  CHF: 'CH',
  CAD: 'CA',
  AUD: 'AU',
  JPY: 'JP',
  TRY: 'TR',
  RON: 'RO',
  RUB: 'RU',
};

export function countryFromCurrency(currency: string): string | null {
  return CURRENCY_COUNTRY[currency] ?? null;
}

/**
 * The HISTORY_MONTHS whole calendar months before the month `from` falls
 * in, as YYYY-MM-DD; `startedAt` (when the space was created) cuts it, so
 * a young space doesn't average over months it didn't exist.
 */
export function historyWindow(
  from: string,
  startedAt: Date,
): { from: string; to: string; months: number } | null {
  const [year, month] = from.split('-').map(Number);
  const first = (monthsBack: number) =>
    new Date(Date.UTC(year, month - 1 - monthsBack, 1));
  // Whole months only: the month the space was created in counts only if
  // it was created on its first day.
  const earliest =
    startedAt.getUTCDate() === 1
      ? firstOfMonth(startedAt)
      : new Date(
          Date.UTC(startedAt.getUTCFullYear(), startedAt.getUTCMonth() + 1, 1),
        );
  let months = HISTORY_MONTHS;
  while (months > 0 && first(months) < earliest) months--;
  if (months === 0) return null;
  const lastDay = new Date(Date.UTC(year, month - 1, 0));
  return { from: ymd(first(months)), to: ymd(lastDay), months };
}

function firstOfMonth(date: Date): Date {
  return new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), 1));
}

function ymd(date: Date): string {
  return date.toISOString().slice(0, 10);
}

export interface AdvisorCategory {
  id: string;
  name: string;
  icon: string | null;
  color: string | null;
  // null = the space's primary currency
  currency: string | null;
  monthlyLimit: Prisma.Decimal | null;
}

export interface AdvisorRecurring {
  categoryId: string | null;
  type: TransactionType;
  amount: Prisma.Decimal;
  currency: string;
}

export interface AdvisorInput {
  country: string | null;
  primaryCurrency: string;
  members: number;
  current: AnalyticsResponse;
  history: { analytics: AnalyticsResponse; months: number } | null;
  // Active (not archived) categories: the only ones actions may target.
  categories: AdvisorCategory[];
  recurring: AdvisorRecurring[];
}

/** A category the model can refer to, by a short ref like "c3". */
export interface CategoryRef extends AdvisorCategory {
  ref: string;
  // The currency its limit and amounts are in.
  limitCurrency: string;
}

/**
 * What the model sees: aggregates only. No notes, member names, recurring
 * payment names or single transactions leave the server. Categories get
 * short refs instead of ids: cheaper, and the model can't mangle them.
 */
export function buildAdvisorData(input: AdvisorInput) {
  const { current, history } = input;
  const refs = new Map<string, CategoryRef>();
  input.categories.forEach((category, i) => {
    refs.set(`c${i + 1}`, {
      ...category,
      ref: `c${i + 1}`,
      limitCurrency: category.currency ?? input.primaryCurrency,
    });
  });
  const byId = (rows: AnalyticsResponse['byCategory'] | undefined) =>
    new Map((rows ?? []).map((row) => [row.categoryId, row]));
  const spentNow = byId(current.byCategory);
  const spentBefore = byId(history?.analytics.byCategory);

  const income = current.totalIncome;
  const savingsRatePct = income.isZero()
    ? null
    : Number(
        income
          .minus(current.totalExpense)
          .div(income)
          .times(100)
          .toDecimalPlaces(1),
      );

  const categories = [...refs.values()].map((category) => {
    const now = spentNow.get(category.id);
    const before = spentBefore.get(category.id);
    return {
      ref: category.ref,
      name: category.name,
      currency: category.limitCurrency,
      limit: category.monthlyLimit?.toString() ?? null,
      spent: (now?.spentInCurrency ?? new Prisma.Decimal(0)).toString(),
      avgMonthly:
        history && before
          ? before.spentInCurrency
              .div(history.months)
              .toDecimalPlaces(0)
              .toString()
          : history
            ? '0'
            : null,
    };
  });

  const recurring = input.recurring.map((r) => ({
    type: r.type,
    category: r.categoryId
      ? ([...refs.values()].find((c) => c.id === r.categoryId)?.ref ?? null)
      : null,
    monthly: `${r.amount.toString()} ${r.currency}`,
  }));

  const data = {
    country: input.country,
    currency: input.primaryCurrency,
    members: input.members,
    period: current.period,
    income: income.toString(),
    expense: current.totalExpense.toString(),
    previousIncome: current.previousPeriodIncome.toString(),
    previousExpense: current.previousPeriodExpense.toString(),
    savingsRatePct,
    historyMonths: history?.months ?? 0,
    uncategorizedSpent: (
      spentNow.get(null)?.spent ?? new Prisma.Decimal(0)
    ).toString(),
    categories,
    recurring,
  };
  return { data, refs };
}

const LANGUAGES: Record<string, string> = { en: 'English', uk: 'Ukrainian' };

export function languageName(locale: string): string {
  return LANGUAGES[locale] ?? LANGUAGES.en;
}

export function advisorInstructions(
  data: ReturnType<typeof buildAdvisorData>['data'],
  language: string,
  canSuggest: boolean,
): string {
  return [
    'You are a seasoned personal-finance advisor for a household, inside a',
    'family expense tracker. The user already sees their charts: never just',
    'restate numbers. Interpret them like a professional would:',
    '- savings rate (income vs expense) and whether it is healthy;',
    '- spending per household member and per category against typical',
    '  shares and price levels in the given country (if country is null,',
    '  judge by the currency);',
    '- categories that drift from their 3-month average or exceed limits;',
    '- concrete, prioritised steps.',
    '',
    'Data (JSON) for the analysed period. Amounts are strings in `currency`;',
    'each category has its own `currency` for spent, limit and avgMonthly',
    '(its average per month over the previous `historyMonths` whole months;',
    'null when there is no history). `recurring` lists monthly fixed',
    'payments. Category `ref` (c1, c2, ...) identifies a category in tools;',
    'never show refs to the user, use category names exactly as given.',
    JSON.stringify(data),
    '',
    canSuggest
      ? [
          'When a limit should change (or be set), call suggest_limit; when one',
          'category mixes clearly different kinds of spending and is large,',
          'call suggest_split. The user gets a button for each suggestion, so',
          'mention it in one short phrase instead of describing it at length.',
          'At most 3 suggestions per answer, only well-founded ones: base',
          'limits on the average, income and local prices, rounded to a',
          'sensible whole amount in the category currency.',
        ].join(' ')
      : 'Give limit advice in text: the user applies it by hand.',
    '',
    'Style: at most 5 short bullet points starting with "- " (or a short',
    'direct answer to a follow-up question), under 120 words in total, no',
    'headings, no tables, no greetings. Use only numbers from the data or',
    'derived from it; never invent figures. If the period has too little',
    'data, say so briefly.',
    `Answer in ${language}.`,
  ].join('\n');
}

/** What the user's first message asks for; not stored or shown. */
export const OPENING_PROMPT =
  'Analyse my budget for this period and tell me what to change.';

export interface ProposedAction {
  id: string;
  type: AiActionType;
  category: CategoryRef;
  reason: string;
  // SET_LIMIT
  monthlyLimit?: Prisma.Decimal;
  // SPLIT_CATEGORY
  parts?: { name: string; monthlyLimit: Prisma.Decimal | null }[];
}

const amount = z
  .number()
  .positive()
  .max(1_000_000_000)
  .describe('Monthly limit in the category currency');

const reasonSchema = z
  .string()
  .max(200)
  .describe('One short sentence in the answer language');

const limitInput = z.object({
  category: z.string().describe('Category ref, e.g. c2'),
  monthlyLimit: amount,
  reason: reasonSchema,
});
type LimitInput = z.infer<typeof limitInput>;

const splitInput = z.object({
  category: z.string().describe('Category ref, e.g. c2'),
  into: z
    .array(
      z.object({
        name: z.string().min(1).max(50),
        monthlyLimit: amount.nullable(),
      }),
    )
    .min(2)
    .max(MAX_SPLIT_PARTS),
  reason: reasonSchema,
});
type SplitInput = z.infer<typeof splitInput>;

/**
 * Tools the model calls to propose a change. execute() only validates and
 * hands the proposal to onAction (the user applies it with a button), and
 * tells the model whether it was accepted so it can correct itself.
 */
export function advisorTools(
  refs: Map<string, CategoryRef>,
  existingNames: string[],
  onAction: (action: ProposedAction) => void,
): ToolSet {
  const suggested = new Set<string>();
  const taken = new Set(existingNames.map((n) => n.toLowerCase()));
  const rounded = (value: number) =>
    new Prisma.Decimal(Math.max(1, Math.round(value)));
  const lookup = (ref: string) => {
    const category = refs.get(ref);
    if (!category) return { error: `Unknown category ref ${ref}` } as const;
    if (suggested.has(ref)) {
      return { error: `Already suggested a change for ${ref}` } as const;
    }
    return { category } as const;
  };

  return {
    suggest_limit: tool({
      description:
        "Propose a new monthly limit for one category (shown to the user as an 'apply' button).",
      inputSchema: limitInput,
      execute: (input: LimitInput) => {
        const found = lookup(input.category);
        if ('error' in found) return found;
        suggested.add(input.category);
        onAction({
          id: randomUUID(),
          type: AiActionType.SET_LIMIT,
          category: found.category,
          reason: input.reason,
          monthlyLimit: rounded(input.monthlyLimit),
        });
        return { ok: true };
      },
    }),
    suggest_split: tool({
      description:
        'Propose splitting one category into 2-4 new categories with their own monthly limits (the old one stays for past spending).',
      inputSchema: splitInput,
      execute: (input: SplitInput) => {
        const found = lookup(input.category);
        if ('error' in found) return found;
        const names = input.into.map((part) => part.name.trim());
        const lower = names.map((n) => n.toLowerCase());
        const clash = names.find(
          (name, i) => taken.has(lower[i]) || lower.indexOf(lower[i]) !== i,
        );
        if (clash) {
          return { error: `Category name "${clash}" already exists` };
        }
        suggested.add(input.category);
        onAction({
          id: randomUUID(),
          type: AiActionType.SPLIT_CATEGORY,
          category: found.category,
          reason: input.reason,
          parts: input.into.map((part, i) => ({
            name: names[i],
            monthlyLimit:
              part.monthlyLimit === null ? null : rounded(part.monthlyLimit),
          })),
        });
        return { ok: true };
      },
    }),
  };
}
