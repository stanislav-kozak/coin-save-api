import { BadRequestException, HttpStatus, Injectable } from '@nestjs/common';
import { AiActionType, RecurringFrequency, Role } from '@prisma/client';
import { z } from 'zod';
import { PrismaService } from '../prisma/prisma.service';
import { AppException } from '../common/exceptions/app.exception';
import { ERROR_CODES } from '../common/constants/error-codes';
import { SUPPORTED_CURRENCIES } from '../common/constants/currencies';
import { startOfZonedDay, toZonedDate } from '../common/utils/time-zone';
import { EventBus } from '../events/event-bus.service';
import { CategoriesService } from '../categories/categories.service';
import { CreateCategoryDto } from '../categories/dto/create-category.dto';
import { UpdateCategoryDto } from '../categories/dto/update-category.dto';
import { WalletsService } from '../wallets/wallets.service';
import { CreateWalletDto } from '../wallets/dto/create-wallet.dto';
import { AdjustBalanceDto } from '../wallets/dto/adjust-balance.dto';
import { RecurringService } from '../recurring/recurring.service';
import { CreateRecurringTransactionDto } from '../recurring/dto/create-recurring-transaction.dto';
import { ExpensesService } from '../expenses/expenses.service';
import { SpacesService } from '../spaces/spaces.service';
import { UpdateSpaceDto } from '../spaces/dto/update-space.dto';
import { CreateExpenseDto } from '../expenses/dto/create-expense.dto';
import {
  emptyDetails,
  money,
  validateAs,
  type SpaceActionRecord,
  type SpaceTool,
  type SpaceToolContext,
  type SpaceToolOutcome,
} from './space-tool';

const id = z.string().min(1).max(64);
const amount = z.number().positive().max(1_000_000_000);
const day = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/)
  .refine(isCalendarDay, 'Not a calendar day')
  .describe('A calendar day, YYYY-MM-DD');
const currency = z.enum(SUPPORTED_CURRENCIES);
const icon = z
  .string()
  .max(50)
  .optional()
  .describe('One emoji, e.g. 🛒; omit for the default');
const note = z
  .string()
  .max(500)
  .optional()
  .describe(
    "Short comment shown in the transaction list, in the user's language",
  );

const overviewInput = z.object({});
const renameSpaceInput = z.object({ name: z.string().min(1).max(100) });
const spaceCurrencyInput = z.object({
  currency: currency.describe('The new primary currency of the space'),
});
const createCategoryInput = z.object({
  name: z.string().min(1).max(100),
  monthlyLimit: amount
    .optional()
    .describe('Monthly budget in the category currency; omit for none'),
  currency: currency
    .optional()
    .describe("Budget currency; omit to follow the space's"),
  icon,
});
const setLimitInput = z.object({
  categoryId: id,
  monthlyLimit: amount
    .nullable()
    .describe('In the category limitCurrency; null removes the limit'),
});
const archiveCategoryInput = z.object({
  categoryId: id,
  archived: z
    .boolean()
    .default(true)
    .describe('true hides it from new transactions; false restores it'),
});
const deleteCategoryInput = z.object({ categoryId: id });
const createWalletInput = z.object({
  name: z.string().min(1).max(100),
  currency,
  initialBalance: z
    .number()
    .min(-1_000_000_000)
    .max(1_000_000_000)
    .optional()
    .describe('Balance it starts with (default 0); negative for a debt'),
  icon,
});
const createRecurringInput = z.object({
  walletId: id,
  categoryId: id.optional(),
  type: z.enum(['EXPENSE', 'INCOME']),
  amount: amount.describe('Per payment, in the wallet currency'),
  name: z.string().min(1).max(100).describe('e.g. "Netflix", "Salary"'),
  dayOfMonth: z
    .number()
    .int()
    .min(1)
    .max(31)
    .describe('Day of the month it is due; past month end = last day'),
  startDate: day.optional().describe('First month it applies; default today'),
  endDate: day.optional().describe('Last day it applies; omit for no end'),
  note,
});
const setBalanceInput = z.object({
  walletId: id,
  balance: z
    .number()
    .min(-1_000_000_000)
    .max(1_000_000_000)
    .describe('What the wallet holds now, in its currency'),
  note,
});
const addIncomeInput = z.object({
  walletId: id,
  amount: amount.describe('In the wallet currency'),
  categoryId: id.optional(),
  category: z
    .string()
    .min(1)
    .max(100)
    .optional()
    .describe(
      'Category name exactly as in the space data (preferred to ' +
        'categoryId); omit when no category fits',
    ),

  date: day.optional().describe('When it was received; default today'),
  note,
});
const addExpenseInput = z.object({
  walletId: id,
  amount: amount.describe('In the wallet currency'),
  categoryId: id.optional(),
  category: z
    .string()
    .min(1)
    .max(100)
    .optional()
    .describe(
      'Category name exactly as in the space data (preferred to ' +
        'categoryId); omit when no category fits',
    ),

  date: day.optional().describe('When it was spent; default today'),
  note,
});
const categoryHintsInput = z.object({
  text: z
    .string()
    .trim()
    .min(2)
    .max(100)
    .describe('A shop or kind of spending, e.g. "Silpo" or "coffee"'),
});
const receiptInput = z.object({
  walletId: id.describe('The wallet named in the payment line, if any'),
  shop: z.string().trim().min(1).max(100),
  total: amount.describe(
    'The TOTAL printed on the receipt, exactly as read; never a sum you made',
  ),
  date: day.optional().describe('The receipt date; default today'),
  category: z
    .string()
    .min(1)
    .max(100)
    .optional()
    .describe(
      'One category for the whole receipt (exact name), by the shop or ' +
        'most items; omit when none fits',
    ),
  items: z
    .array(z.string().trim().min(1).max(40))
    .max(8)
    .optional()
    .describe('A few main item names, without prices'),
});
type EntryInput = z.infer<typeof addIncomeInput>;

type EntryKind = 'EXPENSE' | 'INCOME';

type WalletRow = {
  id: string;
  name: string;
  currency: string;
  archived: boolean;
};

/**
 * What an assistant can do in a space: one definition per tool (input
 * schema, description, effect), used by the dashboard chat and the MCP
 * server alike. Every change goes through the same services, DTO rules
 * and realtime events as the REST endpoints.
 */
@Injectable()
export class SpaceToolsService {
  readonly tools: readonly SpaceTool[];

  constructor(
    private readonly prisma: PrismaService,
    private readonly events: EventBus,
    private readonly categories: CategoriesService,
    private readonly wallets: WalletsService,
    private readonly recurring: RecurringService,
    private readonly expenses: ExpensesService,
    private readonly spaces: SpacesService,
  ) {
    this.tools = [
      {
        name: 'get_space_overview',
        title: 'Space overview',
        description:
          'The space: primary currency, country, member count, today in ' +
          'the user time zone, the user role (OWNER or MEMBER), active wallets with balances, categories ' +
          'with monthly limits, archived categories, and active recurring ' +
          'payments. Call it to ' +
          'find ids before changing anything.',
        input: overviewInput,
        access: 'read',
        run: (ctx) => this.overview(ctx),
      },
      {
        name: 'rename_space',
        title: 'Rename the space',
        description: 'Renames the space. Owner only (see yourRole).',
        input: renameSpaceInput,
        access: 'write',
        run: (ctx, input) =>
          this.renameSpace(ctx, renameSpaceInput.parse(input)),
      },
      {
        name: 'set_space_currency',
        title: 'Change the space currency',
        description:
          'Changes the primary currency of the space: every transaction ' +
          'is re-converted at the rate of its own day, and limits of ' +
          "categories that follow the space's currency at today's rate, " +
          'rounded. Wallets keep their own currencies. Owner only (see ' +
          'yourRole).',
        input: spaceCurrencyInput,
        access: 'confirm',
        preview: (ctx, input) =>
          this.previewCurrency(ctx, spaceCurrencyInput.parse(input)),
        run: (ctx, input) =>
          this.setCurrency(ctx, spaceCurrencyInput.parse(input)),
      },
      {
        name: 'create_category',
        title: 'Create a category',
        description:
          'Creates a spending category, optionally with a monthly limit. ' +
          'Names are unique in the space (case-insensitive).',
        input: createCategoryInput,
        access: 'write',
        run: (ctx, input) =>
          this.createCategory(ctx, createCategoryInput.parse(input)),
      },
      {
        name: 'set_category_limit',
        title: 'Set a category limit',
        description:
          'Sets or removes the monthly limit of a category, in its ' +
          'limitCurrency.',
        input: setLimitInput,
        access: 'write',
        run: (ctx, input) => this.setLimit(ctx, setLimitInput.parse(input)),
      },
      {
        name: 'set_category_archived',
        title: 'Archive or restore a category',
        description:
          'Archives a category (hidden from new transactions and the ' +
          'budget; its transactions keep it, it can be restored) or ' +
          'restores an archived one. Prefer it to deleting a category ' +
          'that has transactions.',
        input: archiveCategoryInput,
        access: 'write',
        run: (ctx, input) =>
          this.setArchived(ctx, archiveCategoryInput.parse(input)),
      },
      {
        name: 'delete_category',
        title: 'Delete a category',
        description:
          'Deletes a category for good. Its transactions and recurring ' +
          'payments stay but lose their category. Only when the user asks ' +
          'to delete; otherwise archive.',
        input: deleteCategoryInput,
        access: 'confirm',
        preview: (ctx, input) =>
          this.previewDelete(ctx, deleteCategoryInput.parse(input)),
        run: (ctx, input) =>
          this.deleteCategory(ctx, deleteCategoryInput.parse(input)),
      },
      {
        name: 'create_wallet',
        title: 'Create a wallet',
        description:
          'Creates a wallet (cash, card, account) in a currency with a ' +
          'starting balance.',
        input: createWalletInput,
        access: 'write',
        run: (ctx, input) =>
          this.createWallet(ctx, createWalletInput.parse(input)),
      },
      {
        name: 'create_recurring_payment',
        title: 'Create a recurring payment',
        description:
          'Creates a monthly recurring expense or income (rent, ' +
          'subscription, salary) on a wallet. It is recorded on its day ' +
          'each month from startDate; nothing is back-filled.',
        input: createRecurringInput,
        access: 'write',
        run: (ctx, input) =>
          this.createRecurring(ctx, createRecurringInput.parse(input)),
      },
      {
        name: 'set_wallet_balance',
        title: 'Set a wallet balance',
        description:
          'Sets what a wallet holds now by recording one balance ' +
          'adjustment for the difference (not income or an expense; ' +
          'past months keep their balances).',
        input: setBalanceInput,
        access: 'confirm',
        preview: (ctx, input) =>
          this.previewBalance(ctx, setBalanceInput.parse(input)),
        run: (ctx, input) => this.setBalance(ctx, setBalanceInput.parse(input)),
      },
      {
        name: 'add_income',
        title: 'Add income',
        description:
          'Records money received into a wallet (salary, gift, refund), ' +
          'today or on a past day.',
        input: addIncomeInput,
        access: 'confirm',
        preview: (ctx, input) =>
          this.previewEntry(ctx, addIncomeInput.parse(input), 'INCOME'),
        run: (ctx, input) =>
          this.addEntry(ctx, addIncomeInput.parse(input), 'INCOME'),
      },
      {
        name: 'add_expense',
        title: 'Add an expense',
        description:
          'Records money spent from a wallet, today or on a past day, in a ' +
          'category of the space. Pick the category the user would: use ' +
          'category_hints to see where similar spending (same shop or ' +
          'kind) went before.',
        input: addExpenseInput,
        access: 'write',
        preview: (ctx, input) =>
          this.previewEntry(ctx, addExpenseInput.parse(input), 'EXPENSE'),
        run: (ctx, input) =>
          this.addEntry(ctx, addExpenseInput.parse(input), 'EXPENSE'),
      },
      {
        name: 'add_receipt',
        title: 'Add a receipt',
        description:
          'Records one receipt as ONE expense for its printed TOTAL, in one ' +
          'category. Call it once per receipt; it takes no prices, never ' +
          'split a receipt or add up its lines.',
        input: receiptInput,
        access: 'confirm',
        preview: (ctx, input) =>
          this.previewEntry(
            ctx,
            receiptExpense(receiptInput.parse(input)),
            'EXPENSE',
          ),
        run: (ctx, input) =>
          this.addEntry(
            ctx,
            receiptExpense(receiptInput.parse(input)),
            'EXPENSE',
          ),
      },
      {
        name: 'category_hints',
        title: 'Where similar spending went',
        description:
          'How often expenses whose note mentions the text (a shop or ' +
          'kind) were put in each category, most used first. Counts only: ' +
          'it never returns single transactions, notes, amounts or dates. ' +
          'Use it to pick the category the user would.',
        input: categoryHintsInput,
        access: 'read',
        run: (ctx, input) =>
          this.categoryHints(ctx, categoryHintsInput.parse(input)),
      },
    ];
  }

  find(name: string): SpaceTool | undefined {
    return this.tools.find((t) => t.name === name);
  }

  private async overview(ctx: SpaceToolContext): Promise<SpaceToolOutcome> {
    const [space, members, wallets, categories, recurring, role] =
      await Promise.all([
        this.space(ctx.spaceId),
        this.prisma.membership.count({ where: { spaceId: ctx.spaceId } }),
        this.wallets.listWallets(ctx.spaceId, false),
        this.categories.listCategories(ctx.spaceId, true),
        this.recurring.listRecurringTransactions(ctx.spaceId, false),
        this.role(ctx),
      ]);
    const active = categories.filter((c) => !c.archived);
    const walletNames = new Map(wallets.map((w) => [w.id, w.name]));
    const categoryNames = new Map(categories.map((c) => [c.id, c.name]));
    return {
      result: {
        space: {
          name: space.name,
          primaryCurrency: space.primaryCurrency,
          country: space.country,
          members,
        },
        // Only an OWNER may rename the space or change its currency.
        yourRole: role,
        today: toZonedDate(new Date(), ctx.timeZone),
        wallets: wallets.map((w) => ({
          id: w.id,
          name: w.name,
          currency: w.currency,
          balance: w.balance.toString(),
        })),
        categories: active.map((c) => ({
          id: c.id,
          name: c.name,
          limitCurrency: c.currency ?? space.primaryCurrency,
          monthlyLimit: c.monthlyLimit?.toString() ?? null,
        })),
        archivedCategories: categories
          .filter((c) => c.archived)
          .map((c) => ({ id: c.id, name: c.name })),
        recurring: recurring.map((r) => ({
          id: r.id,
          name: r.name,
          type: r.type,
          amount: r.amount.toString(),
          currency: r.currency,
          dayOfMonth: r.dayOfMonth,
          wallet: walletNames.get(r.walletId) ?? null,
          category: r.categoryId
            ? (categoryNames.get(r.categoryId) ?? null)
            : null,
        })),
      },
    };
  }

  private async renameSpace(
    ctx: SpaceToolContext,
    input: z.infer<typeof renameSpaceInput>,
  ): Promise<SpaceToolOutcome> {
    await this.assertOwner(ctx);
    const dto = await validateAs(UpdateSpaceDto, { name: input.name.trim() });
    const before = await this.space(ctx.spaceId);
    const space = await this.spaces.updateSpace(ctx.spaceId, {
      name: dto.name,
    });
    this.events.emitToSpace(ctx.spaceId, 'space.changed', ctx.userId);
    return {
      result: { space: { name: space.name } },
      record: {
        type: AiActionType.RENAME_SPACE,
        walletId: null,
        categoryId: null,
        details: {
          ...emptyDetails(),
          name: space.name,
          previousValue: before.name,
        },
      },
    };
  }

  private async previewCurrency(
    ctx: SpaceToolContext,
    input: z.infer<typeof spaceCurrencyInput>,
  ): Promise<SpaceActionRecord> {
    await this.assertOwner(ctx);
    const dto = await validateAs(UpdateSpaceDto, {
      primaryCurrency: input.currency,
    });
    const [space, transactionCount] = await Promise.all([
      this.space(ctx.spaceId),
      this.prisma.expense.count({ where: { spaceId: ctx.spaceId } }),
    ]);
    if (space.primaryCurrency === dto.primaryCurrency) {
      throw new BadRequestException(
        `The space currency is already ${space.primaryCurrency}`,
      );
    }
    return {
      type: AiActionType.SET_SPACE_CURRENCY,
      walletId: null,
      categoryId: null,
      details: {
        ...emptyDetails(),
        currency: dto.primaryCurrency!,
        previousValue: space.primaryCurrency,
        transactionCount,
      },
    };
  }

  private async setCurrency(
    ctx: SpaceToolContext,
    input: z.infer<typeof spaceCurrencyInput>,
  ): Promise<SpaceToolOutcome> {
    const record = await this.previewCurrency(ctx, input);
    const space = await this.spaces.updateSpace(ctx.spaceId, {
      primaryCurrency: record.details.currency!,
    });
    // As PATCH /spaces/:id: primary amounts and limits were rewritten.
    this.events.emitToSpace(ctx.spaceId, 'space.changed', ctx.userId);
    this.events.emitToSpace(ctx.spaceId, 'expense.changed', ctx.userId);
    this.events.emitToSpace(ctx.spaceId, 'category.changed', ctx.userId);
    return {
      result: {
        space: { primaryCurrency: space.primaryCurrency },
        reconvertedTransactions: record.details.transactionCount,
      },
      record,
    };
  }

  private async createCategory(
    ctx: SpaceToolContext,
    input: z.infer<typeof createCategoryInput>,
  ): Promise<SpaceToolOutcome> {
    const dto = await validateAs(CreateCategoryDto, {
      ...input,
      monthlyLimit:
        input.monthlyLimit === undefined
          ? undefined
          : money(input.monthlyLimit),
    });
    const [space, category] = await Promise.all([
      this.space(ctx.spaceId),
      this.categories.createCategory(ctx.spaceId, dto),
    ]);
    this.events.emitToSpace(ctx.spaceId, 'category.changed', ctx.userId);
    const limitCurrency = category.currency ?? space.primaryCurrency;
    const monthlyLimit = category.monthlyLimit?.toString() ?? null;
    return {
      result: {
        category: {
          id: category.id,
          name: category.name,
          limitCurrency,
          monthlyLimit,
        },
      },
      record: {
        type: AiActionType.CREATE_CATEGORY,
        walletId: null,
        categoryId: category.id,
        details: {
          ...emptyDetails(),
          name: category.name,
          categoryName: category.name,
          amount: monthlyLimit,
          currency: limitCurrency,
        },
      },
    };
  }

  private async setLimit(
    ctx: SpaceToolContext,
    input: z.infer<typeof setLimitInput>,
  ): Promise<SpaceToolOutcome> {
    const dto = await validateAs(UpdateCategoryDto, {
      monthlyLimit:
        input.monthlyLimit === null ? null : money(input.monthlyLimit),
    });
    const [space, before] = await Promise.all([
      this.space(ctx.spaceId),
      this.categories.getCategory(ctx.spaceId, input.categoryId),
    ]);
    const category = await this.categories.updateCategory(
      ctx.spaceId,
      before.id,
      { monthlyLimit: dto.monthlyLimit },
    );
    this.events.emitToSpace(ctx.spaceId, 'category.changed', ctx.userId);
    const limitCurrency = category.currency ?? space.primaryCurrency;
    const monthlyLimit = category.monthlyLimit?.toString() ?? null;
    return {
      result: {
        category: {
          id: category.id,
          name: category.name,
          limitCurrency,
          monthlyLimit,
        },
      },
      record: {
        type: AiActionType.SET_LIMIT,
        walletId: null,
        categoryId: category.id,
        details: {
          ...emptyDetails(),
          categoryName: category.name,
          amount: monthlyLimit,
          previousAmount: before.monthlyLimit?.toString() ?? null,
          currency: limitCurrency,
        },
      },
    };
  }

  private async setArchived(
    ctx: SpaceToolContext,
    input: z.infer<typeof archiveCategoryInput>,
  ): Promise<SpaceToolOutcome> {
    const category = input.archived
      ? await this.categories.archiveCategory(ctx.spaceId, input.categoryId)
      : await this.categories.unarchiveCategory(ctx.spaceId, input.categoryId);
    this.events.emitToSpace(ctx.spaceId, 'category.changed', ctx.userId);
    return {
      result: {
        category: {
          id: category.id,
          name: category.name,
          archived: category.archived,
        },
      },
      record: {
        type: input.archived
          ? AiActionType.ARCHIVE_CATEGORY
          : AiActionType.UNARCHIVE_CATEGORY,
        walletId: null,
        categoryId: category.id,
        details: { ...emptyDetails(), categoryName: category.name },
      },
    };
  }

  private async previewDelete(
    ctx: SpaceToolContext,
    input: z.infer<typeof deleteCategoryInput>,
  ): Promise<SpaceActionRecord> {
    const category = await this.findCategory(ctx.spaceId, input.categoryId);
    const [transactionCount, recurringCount] = await Promise.all([
      this.prisma.expense.count({ where: { categoryId: category.id } }),
      this.prisma.recurringTransaction.count({
        where: { categoryId: category.id },
      }),
    ]);
    return {
      type: AiActionType.DELETE_CATEGORY,
      walletId: null,
      categoryId: category.id,
      details: {
        ...emptyDetails(),
        categoryName: category.name,
        transactionCount,
        recurringCount,
      },
    };
  }

  private async deleteCategory(
    ctx: SpaceToolContext,
    input: z.infer<typeof deleteCategoryInput>,
  ): Promise<SpaceToolOutcome> {
    // Counted just before it goes, for the card.
    const record = await this.previewDelete(ctx, input);
    await this.categories.deleteCategory(ctx.spaceId, input.categoryId);
    this.events.emitToSpace(ctx.spaceId, 'category.changed', ctx.userId);
    return {
      result: {
        deleted: {
          categoryId: input.categoryId,
          name: record.details.categoryName,
          uncategorizedTransactions: record.details.transactionCount,
          uncategorizedRecurring: record.details.recurringCount,
        },
      },
      // The row is gone: nothing to link to.
      record: { ...record, categoryId: null },
    };
  }

  private async createWallet(
    ctx: SpaceToolContext,
    input: z.infer<typeof createWalletInput>,
  ): Promise<SpaceToolOutcome> {
    const dto = await validateAs(CreateWalletDto, {
      ...input,
      initialBalance: money(input.initialBalance ?? 0),
    });
    const wallet = await this.wallets.createWallet(ctx.spaceId, dto);
    this.events.emitToSpace(ctx.spaceId, 'wallet.changed', ctx.userId);
    return {
      result: {
        wallet: {
          id: wallet.id,
          name: wallet.name,
          currency: wallet.currency,
          balance: wallet.balance.toString(),
        },
      },
      record: {
        type: AiActionType.CREATE_WALLET,
        walletId: wallet.id,
        categoryId: null,
        details: {
          ...emptyDetails(),
          name: wallet.name,
          walletName: wallet.name,
          amount: wallet.initialBalance.toString(),
          currency: wallet.currency,
        },
      },
    };
  }

  private async createRecurring(
    ctx: SpaceToolContext,
    input: z.infer<typeof createRecurringInput>,
  ): Promise<SpaceToolOutcome> {
    const dto = await validateAs(CreateRecurringTransactionDto, {
      ...input,
      amount: money(input.amount),
      frequency: RecurringFrequency.MONTHLY,
      startDate: input.startDate ?? toZonedDate(new Date(), ctx.timeZone),
    });
    const recurring = await this.recurring.createRecurringTransaction(
      ctx.spaceId,
      ctx.userId,
      dto,
    );
    this.events.emitToSpace(ctx.spaceId, 'recurring.changed', ctx.userId);
    const [wallet, category] = await Promise.all([
      this.findWallet(ctx.spaceId, recurring.walletId),
      recurring.categoryId
        ? this.categories.getCategory(ctx.spaceId, recurring.categoryId)
        : null,
    ]);
    const startDate = dto.startDate.slice(0, 10);
    return {
      result: {
        recurring: {
          id: recurring.id,
          name: recurring.name,
          type: recurring.type,
          amount: recurring.amount.toString(),
          currency: recurring.currency,
          dayOfMonth: recurring.dayOfMonth,
          startDate,
        },
      },
      record: {
        type: AiActionType.CREATE_RECURRING,
        walletId: wallet.id,
        categoryId: category?.id ?? null,
        details: {
          ...emptyDetails(),
          name: recurring.name,
          walletName: wallet.name,
          categoryName: category?.name ?? null,
          recurringId: recurring.id,
          amount: recurring.amount.toString(),
          currency: recurring.currency,
          date: startDate,
          dayOfMonth: recurring.dayOfMonth,
          transactionType: input.type,
        },
      },
    };
  }

  private async previewBalance(
    ctx: SpaceToolContext,
    input: z.infer<typeof setBalanceInput>,
  ): Promise<SpaceActionRecord> {
    const dto = await this.balanceDto(input);
    const wallet = await this.wallets.getWallet(ctx.spaceId, input.walletId);
    assertActive(wallet);
    return balanceRecord(wallet, dto.targetBalance, wallet.balance.toString());
  }

  private async setBalance(
    ctx: SpaceToolContext,
    input: z.infer<typeof setBalanceInput>,
  ): Promise<SpaceToolOutcome> {
    const dto = await this.balanceDto(input);
    const before = await this.wallets.getWallet(ctx.spaceId, input.walletId);
    const wallet = await this.wallets.adjustBalance(
      ctx.spaceId,
      before.id,
      ctx.userId,
      dto,
    );
    this.events.emitToSpace(ctx.spaceId, 'wallet.changed', ctx.userId);
    this.events.emitToSpace(ctx.spaceId, 'expense.changed', ctx.userId);
    return {
      result: {
        wallet: {
          id: wallet.id,
          name: wallet.name,
          currency: wallet.currency,
          balance: wallet.balance.toString(),
        },
      },
      record: balanceRecord(
        wallet,
        dto.targetBalance,
        before.balance.toString(),
      ),
    };
  }

  private balanceDto(input: z.infer<typeof setBalanceInput>) {
    return validateAs(AdjustBalanceDto, {
      targetBalance: money(input.balance),
      note: input.note,
    });
  }

  /** Checks an income or expense and describes it; no writes. */
  private async previewEntry(
    ctx: SpaceToolContext,
    input: EntryInput,
    type: EntryKind,
  ): Promise<SpaceActionRecord> {
    const { dto, date } = await this.entryDto(ctx, input, type);
    const [wallet, category] = await Promise.all([
      this.findWallet(ctx.spaceId, dto.walletId),
      dto.categoryId ? this.findCategory(ctx.spaceId, dto.categoryId) : null,
    ]);
    assertActive(wallet);
    if (category?.archived) {
      throw new AppException(
        ERROR_CODES.CATEGORY_ARCHIVED,
        HttpStatus.CONFLICT,
        'Cannot use an archived category',
      );
    }
    return entryRecord(type, wallet, category, dto.amount, date, dto.note);
  }

  private async addEntry(
    ctx: SpaceToolContext,
    input: EntryInput,
    type: EntryKind,
  ): Promise<SpaceToolOutcome> {
    const record = await this.previewEntry(ctx, input, type);
    const { dto } = await this.entryDto(ctx, input, type);
    const entry = await this.expenses.createExpense(
      ctx.spaceId,
      ctx.userId,
      dto,
    );
    this.events.emitToSpace(ctx.spaceId, 'expense.changed', ctx.userId);
    return {
      record: { ...record, expenseId: entry.id },
      result: {
        [type === 'INCOME' ? 'income' : 'expense']: {
          id: entry.id,
          amount: record.details.amount,
          currency: record.details.currency,
          wallet: record.details.walletName,
          category: record.details.categoryName,
          date: record.details.date,
        },
      },
    };
  }

  // A past day is booked at its local noon; today (or no date) at now.
  private async entryDto(
    ctx: SpaceToolContext,
    input: EntryInput,
    type: EntryKind,
  ) {
    const today = toZonedDate(new Date(), ctx.timeZone);
    const date = input.date ?? today;
    if (date > today) {
      throw new AppException(
        ERROR_CODES.INVALID_OCCURRED_AT,
        HttpStatus.BAD_REQUEST,
        `${type === 'INCOME' ? 'Income' : 'An expense'} cannot be dated in the future`,
      );
    }
    const occurredAt =
      date === today
        ? new Date()
        : new Date(
            startOfZonedDay(date, ctx.timeZone).getTime() + 12 * 3_600_000,
          );
    const categoryId = await this.resolveCategory(ctx, input);
    const dto = await validateAs(CreateExpenseDto, {
      walletId: input.walletId,
      categoryId,
      type,
      amount: money(input.amount),
      occurredAt: occurredAt.toISOString(),
      note: input.note,
    });
    return { dto, date };
  }

  /**
   * A category given by name (what models get right) or id (what they
   * mix up); both given must agree, so a mixed-up id is caught instead of
   * landing in an unrelated category.
   */
  private async resolveCategory(
    ctx: SpaceToolContext,
    input: { categoryId?: string; category?: string },
  ): Promise<string | undefined> {
    if (!input.category) return input.categoryId;
    const wanted = input.category.trim().toLowerCase();
    const active = await this.prisma.category.findMany({
      where: { spaceId: ctx.spaceId, archived: false },
      select: { id: true, name: true },
    });
    const byName = active.find((c) => c.name.toLowerCase() === wanted);
    if (!byName) {
      // The names it can use, so the model retries instead of giving up.
      throw new AppException(
        ERROR_CODES.CATEGORY_NOT_FOUND,
        HttpStatus.NOT_FOUND,
        `No category named "${input.category}". Use one of: ` +
          `${active.map((c) => c.name).join(', ')}; or omit category ` +
          'to record it uncategorized',
      );
    }
    if (input.categoryId && input.categoryId !== byName.id) {
      throw new BadRequestException(
        `categoryId is not the category "${input.category}"; pass one of them`,
      );
    }
    return byName.id;
  }

  /**
   * Category counts for expenses whose note contains the text. Only
   * aggregates leave the database: privacy copy promises the model never
   * sees notes or single transactions.
   */
  private async categoryHints(
    ctx: SpaceToolContext,
    input: z.infer<typeof categoryHintsInput>,
  ): Promise<SpaceToolOutcome> {
    const groups = await this.prisma.expense.groupBy({
      by: ['categoryId'],
      where: {
        spaceId: ctx.spaceId,
        type: 'EXPENSE',
        note: { contains: input.text, mode: 'insensitive' },
      },
      _count: { _all: true },
    });
    const ids = groups.flatMap((g) => (g.categoryId ? [g.categoryId] : []));
    const names = new Map(
      (
        await this.prisma.category.findMany({
          where: { id: { in: ids }, spaceId: ctx.spaceId },
          select: { id: true, name: true, archived: true },
        })
      ).map((c) => [c.id, c]),
    );
    const categories = groups
      .map((g) => {
        const category = g.categoryId ? names.get(g.categoryId) : undefined;
        return {
          categoryId: category?.id ?? null,
          category: category?.name ?? null,
          archived: category?.archived ?? false,
          count: g._count._all,
        };
      })
      .sort((x, y) => y.count - x.count);
    return { result: { text: input.text, categories } };
  }

  private async role(ctx: SpaceToolContext): Promise<Role> {
    const membership = await this.prisma.membership.findUnique({
      where: { userId_spaceId: { userId: ctx.userId, spaceId: ctx.spaceId } },
      select: { role: true },
    });
    if (!membership) {
      throw new AppException(
        ERROR_CODES.FORBIDDEN_NOT_MEMBER,
        HttpStatus.FORBIDDEN,
        'Not a member of this space',
      );
    }
    return membership.role;
  }

  // Same rule as SpaceOwnerGuard on PATCH /spaces/:id.
  private async assertOwner(ctx: SpaceToolContext): Promise<void> {
    if ((await this.role(ctx)) !== Role.OWNER) {
      throw new AppException(
        ERROR_CODES.FORBIDDEN_NOT_OWNER,
        HttpStatus.FORBIDDEN,
        'Only an owner can change the space name or currency',
      );
    }
  }

  private space(spaceId: string) {
    return this.prisma.space.findUniqueOrThrow({
      where: { id: spaceId },
      select: { name: true, primaryCurrency: true, country: true },
    });
  }

  private async findWallet(
    spaceId: string,
    walletId: string,
  ): Promise<WalletRow> {
    const wallet = await this.prisma.wallet.findFirst({
      where: { id: walletId, spaceId },
      select: { id: true, name: true, currency: true, archived: true },
    });
    if (!wallet) {
      throw new AppException(
        ERROR_CODES.WALLET_NOT_FOUND,
        HttpStatus.NOT_FOUND,
        'Wallet not found',
      );
    }
    return wallet;
  }

  private async findCategory(spaceId: string, categoryId: string) {
    const category = await this.prisma.category.findFirst({
      where: { id: categoryId, spaceId },
      select: { id: true, name: true, archived: true },
    });
    if (!category) {
      throw new AppException(
        ERROR_CODES.CATEGORY_NOT_FOUND,
        HttpStatus.NOT_FOUND,
        'Category not found',
      );
    }
    return category;
  }
}

function isCalendarDay(value: string): boolean {
  const parsed = new Date(`${value}T00:00:00Z`);
  return (
    !Number.isNaN(parsed.getTime()) &&
    parsed.toISOString().slice(0, 10) === value
  );
}

function assertActive(wallet: { archived: boolean }): void {
  if (wallet.archived) {
    throw new AppException(
      ERROR_CODES.WALLET_ARCHIVED,
      HttpStatus.CONFLICT,
      'Cannot use an archived wallet',
    );
  }
}

function balanceRecord(
  wallet: { id: string; name: string; currency: string },
  target: number,
  previous: string,
): SpaceActionRecord {
  return {
    type: AiActionType.SET_BALANCE,
    walletId: wallet.id,
    categoryId: null,
    details: {
      ...emptyDetails(),
      walletName: wallet.name,
      amount: target.toString(),
      previousAmount: previous,
      currency: wallet.currency,
    },
  };
}

function entryRecord(
  type: EntryKind,
  wallet: WalletRow,
  category: { id: string; name: string } | null,
  amount: number,
  date: string,
  note: string | undefined,
): SpaceActionRecord {
  return {
    type:
      type === 'INCOME' ? AiActionType.ADD_INCOME : AiActionType.ADD_EXPENSE,
    walletId: wallet.id,
    categoryId: category?.id ?? null,
    details: {
      ...emptyDetails(),
      walletName: wallet.name,
      categoryName: category?.name ?? null,
      amount: amount.toString(),
      currency: wallet.currency,
      date,
      transactionType: type,
      note: note ?? null,
    },
  };
}

// A receipt as the one expense it becomes: the printed total, no prices.
function receiptExpense(
  input: z.infer<typeof receiptInput>,
): z.infer<typeof addExpenseInput> {
  const items = input.items?.length ? `: ${input.items.join(', ')}` : '';
  return {
    walletId: input.walletId,
    amount: input.total,
    category: input.category,
    date: input.date,
    note: `${input.shop}${items}`.slice(0, 500),
  };
}
