import { BadRequestException, HttpStatus, Injectable } from '@nestjs/common';
import { Prisma, TransactionType, type Wallet } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { CurrencyService } from '../currencies/currencies.service';
import { AppException } from '../common/exceptions/app.exception';
import { ERROR_CODES } from '../common/constants/error-codes';

export interface WalletWithBalance {
  id: string;
  spaceId: string;
  name: string;
  currency: string;
  icon: string | null;
  color: string | null;
  initialBalance: Prisma.Decimal;
  balance: Prisma.Decimal;
  archived: boolean;
  createdAt: Date;
  updatedAt: Date;
}

export interface CreateWalletInput {
  name: string;
  currency: string;
  icon?: string;
  color?: string;
  initialBalance: number;
}

export interface AdjustBalanceInput {
  targetBalance: number;
  note?: string;
}

export interface UpdateWalletInput {
  name?: string;
  icon?: string | null;
  color?: string | null;
  initialBalance?: number;
  currency?: string;
}

@Injectable()
export class WalletsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly currency: CurrencyService,
  ) {}

  async createWallet(
    spaceId: string,
    input: CreateWalletInput,
  ): Promise<WalletWithBalance> {
    const wallet = await this.prisma.wallet.create({
      data: {
        spaceId,
        name: input.name,
        currency: input.currency,
        icon: input.icon,
        color: input.color,
        initialBalance: input.initialBalance,
      },
    });

    return this.toWalletWithBalance(wallet, new Prisma.Decimal(0));
  }

  async listWallets(
    spaceId: string,
    includeArchived: boolean,
  ): Promise<WalletWithBalance[]> {
    const wallets = await this.prisma.wallet.findMany({
      where: { spaceId, ...(includeArchived ? {} : { archived: false }) },
      orderBy: { createdAt: 'asc' },
    });

    const movements = await this.sumMovements(wallets.map((w) => w.id));

    return wallets.map((wallet) =>
      this.toWalletWithBalance(
        wallet,
        movements.get(wallet.id) ?? new Prisma.Decimal(0),
      ),
    );
  }

  async getWallet(
    spaceId: string,
    walletId: string,
  ): Promise<WalletWithBalance> {
    const wallet = await this.findWalletOrThrow(spaceId, walletId);
    const movements = await this.sumMovements([wallet.id]);
    return this.toWalletWithBalance(
      wallet,
      movements.get(wallet.id) ?? new Prisma.Decimal(0),
    );
  }

  async updateWallet(
    spaceId: string,
    walletId: string,
    input: UpdateWalletInput,
  ): Promise<WalletWithBalance> {
    const current = await this.findWalletOrThrow(spaceId, walletId);
    if (input.currency && input.currency !== current.currency) {
      return this.changeCurrency(current, input);
    }

    const wallet = await this.prisma.wallet.update({
      where: { id: walletId },
      data: {
        name: input.name,
        icon: input.icon,
        color: input.color,
        initialBalance: input.initialBalance,
      },
    });

    const movements = await this.sumMovements([wallet.id]);
    return this.toWalletWithBalance(
      wallet,
      movements.get(wallet.id) ?? new Prisma.Decimal(0),
    );
  }

  // Converts everything denominated in the wallet's currency (including
  // what transfers brought into it) at today's rate, so the balance converts
  // exactly (old balance x rate). Amounts in the space currency
  // (amountInPrimary) are kept and fxRate is re-derived from them. One
  // statement: atomic and a single round trip.
  private async changeCurrency(
    wallet: Wallet,
    input: UpdateWalletInput,
  ): Promise<WalletWithBalance> {
    if (input.initialBalance !== undefined) {
      // Which currency would that balance be in? Ask for two requests.
      throw new BadRequestException(
        'currency and initialBalance cannot be changed in the same request',
      );
    }
    if (wallet.archived) {
      throw new AppException(
        ERROR_CODES.WALLET_ARCHIVED,
        HttpStatus.CONFLICT,
        'Cannot change the currency of an archived wallet',
      );
    }

    const to = input.currency!;
    const rate = (
      await this.currency.getRate(wallet.currency, to, new Date())
    ).toString();

    await this.prisma.$queryRaw`
      WITH e AS (
        UPDATE "Expense"
        SET "amount" = ROUND("amount" * ${rate}::numeric, 4),
            "walletCurrency" = ${to},
            "fxRate" = CASE
              WHEN ROUND("amount" * ${rate}::numeric, 4) = 0 THEN "fxRate"
              ELSE ROUND(
                "amountInPrimary" / ROUND("amount" * ${rate}::numeric, 4), 8)
            END,
            "updatedAt" = NOW()
        WHERE "walletId" = ${wallet.id}
        RETURNING 1
      ), t AS (
        UPDATE "Expense"
        SET "toAmount" = ROUND("toAmount" * ${rate}::numeric, 4),
            "toWalletCurrency" = ${to},
            "updatedAt" = NOW()
        WHERE "toWalletId" = ${wallet.id}
        RETURNING 1
      ), r AS (
        UPDATE "RecurringTransaction"
        SET "amount" = ROUND("amount" * ${rate}::numeric, 4),
            "currency" = ${to},
            "updatedAt" = NOW()
        WHERE "walletId" = ${wallet.id}
        RETURNING 1
      )
      UPDATE "Wallet"
      SET "currency" = ${to},
          "initialBalance" = ROUND("initialBalance" * ${rate}::numeric, 4),
          "name" = COALESCE(${input.name ?? null}::text, "name"),
          "icon" = CASE WHEN ${input.icon === undefined}::boolean THEN "icon"
                        ELSE ${input.icon ?? null}::text END,
          "color" = CASE WHEN ${input.color === undefined}::boolean THEN "color"
                         ELSE ${input.color ?? null}::text END,
          "updatedAt" = NOW()
      WHERE "id" = ${wallet.id}
      RETURNING "id"`;

    return this.getWallet(wallet.spaceId, wallet.id);
  }

  // Brings the balance to targetBalance with one ADJUSTMENT row for the
  // difference, dated now, so past periods keep their balances (unlike
  // editing initialBalance). No row when the balance already matches.
  async adjustBalance(
    spaceId: string,
    walletId: string,
    createdById: string,
    input: AdjustBalanceInput,
  ): Promise<WalletWithBalance> {
    const wallet = await this.findWalletOrThrow(spaceId, walletId);
    if (wallet.archived) {
      throw new AppException(
        ERROR_CODES.WALLET_ARCHIVED,
        HttpStatus.CONFLICT,
        'Cannot adjust the balance of an archived wallet',
      );
    }

    const movements = await this.sumMovements([wallet.id]);
    const movement = movements.get(wallet.id) ?? new Prisma.Decimal(0);
    const current = this.toWalletWithBalance(wallet, movement);
    const delta = new Prisma.Decimal(input.targetBalance).minus(
      current.balance,
    );
    if (delta.isZero()) {
      return current;
    }

    const space = await this.prisma.space.findUnique({
      where: { id: spaceId },
      select: { primaryCurrency: true },
    });
    if (!space) {
      throw new AppException(
        ERROR_CODES.SPACE_NOT_FOUND,
        HttpStatus.NOT_FOUND,
        'Space not found',
      );
    }

    const occurredAt = new Date();
    const fxRate = (
      await this.currency.getRate(
        wallet.currency,
        space.primaryCurrency,
        occurredAt,
      )
    ).toDecimalPlaces(8);

    await this.prisma.expense.create({
      data: {
        spaceId,
        walletId: wallet.id,
        type: TransactionType.ADJUSTMENT,
        amount: delta,
        walletCurrency: wallet.currency,
        amountInPrimary: delta.times(fxRate),
        fxRate,
        note: input.note,
        occurredAt,
        createdById,
      },
    });

    return this.toWalletWithBalance(wallet, movement.plus(delta));
  }

  archiveWallet(spaceId: string, walletId: string): Promise<WalletWithBalance> {
    return this.setArchived(spaceId, walletId, true);
  }

  unarchiveWallet(
    spaceId: string,
    walletId: string,
  ): Promise<WalletWithBalance> {
    return this.setArchived(spaceId, walletId, false);
  }

  private async setArchived(
    spaceId: string,
    walletId: string,
    archived: boolean,
  ): Promise<WalletWithBalance> {
    await this.findWalletOrThrow(spaceId, walletId);

    const wallet = await this.prisma.wallet.update({
      where: { id: walletId },
      data: { archived },
    });

    const movements = await this.sumMovements([wallet.id]);
    return this.toWalletWithBalance(
      wallet,
      movements.get(wallet.id) ?? new Prisma.Decimal(0),
    );
  }

  private async findWalletOrThrow(
    spaceId: string,
    walletId: string,
  ): Promise<Wallet> {
    const wallet = await this.prisma.wallet.findUnique({
      where: { id: walletId },
    });
    if (!wallet || wallet.spaceId !== spaceId) {
      throw new AppException(
        ERROR_CODES.WALLET_NOT_FOUND,
        HttpStatus.NOT_FOUND,
        'Wallet not found',
      );
    }
    return wallet;
  }

  private async sumMovements(
    walletIds: string[],
  ): Promise<Map<string, Prisma.Decimal>> {
    const movements = new Map<string, Prisma.Decimal>();
    for (const walletId of walletIds) {
      movements.set(walletId, new Prisma.Decimal(0));
    }

    if (walletIds.length === 0) {
      return movements;
    }

    // Money leaves a wallet as an expense or a transfer out (walletId side)
    // and arrives as an income or a transfer in (toWalletId side, toAmount).
    // An adjustment's amount is already signed.
    const [sums, transfersIn] = await Promise.all([
      this.prisma.expense.groupBy({
        by: ['walletId', 'type'],
        where: { walletId: { in: walletIds } },
        _sum: { amount: true },
      }),
      this.prisma.expense.groupBy({
        by: ['toWalletId'],
        where: {
          type: TransactionType.TRANSFER,
          toWalletId: { in: walletIds },
        },
        _sum: { toAmount: true },
      }),
    ]);

    for (const row of sums) {
      const current = movements.get(row.walletId) ?? new Prisma.Decimal(0);
      const amount = row._sum.amount ?? new Prisma.Decimal(0);
      const signed =
        row.type === TransactionType.INCOME ||
        row.type === TransactionType.ADJUSTMENT
          ? amount
          : amount.negated();
      movements.set(row.walletId, current.plus(signed));
    }
    for (const row of transfersIn) {
      const walletId = row.toWalletId!;
      const current = movements.get(walletId) ?? new Prisma.Decimal(0);
      movements.set(
        walletId,
        current.plus(row._sum.toAmount ?? new Prisma.Decimal(0)),
      );
    }

    return movements;
  }

  private toWalletWithBalance(
    wallet: Wallet,
    movement: Prisma.Decimal,
  ): WalletWithBalance {
    return {
      id: wallet.id,
      spaceId: wallet.spaceId,
      name: wallet.name,
      currency: wallet.currency,
      icon: wallet.icon,
      color: wallet.color,
      initialBalance: wallet.initialBalance,
      balance: new Prisma.Decimal(wallet.initialBalance).plus(movement),
      archived: wallet.archived,
      createdAt: wallet.createdAt,
      updatedAt: wallet.updatedAt,
    };
  }
}
