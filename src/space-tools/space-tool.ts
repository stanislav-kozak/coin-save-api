import { BadRequestException, HttpException, HttpStatus } from '@nestjs/common';
import type { AiActionType } from '@prisma/client';
import { plainToInstance } from 'class-transformer';
import { validate, type ValidationError } from 'class-validator';
import type { z } from 'zod';
import { GENERIC_ERROR_CODES } from '../common/constants/error-codes';

/** Who acts, where, and which calendar "today" means. */
export interface SpaceToolContext {
  spaceId: string;
  userId: string;
  timeZone: string;
}

/**
 * read: returns data. write: changes the space at once. confirm: changes
 * it too, but a chat shows it as a card the user confirms first (an MCP
 * client asks the user before any call anyway).
 */
export type SpaceToolAccess = 'read' | 'write' | 'confirm';

/** What a change did or would do, as a chat card shows it. */
export interface SpaceActionDetails {
  // The created category, wallet or recurring payment.
  name: string | null;
  walletName: string | null;
  categoryName: string | null;
  recurringId: string | null;
  // Limit, initial or target balance, income or payment amount.
  amount: string | null;
  // The limit or balance before.
  previousAmount: string | null;
  currency: string | null;
  // YYYY-MM-DD: income date or first payment.
  date: string | null;
  dayOfMonth: number | null;
  transactionType: 'EXPENSE' | 'INCOME' | null;
  // DELETE_CATEGORY: transactions and recurring payments left uncategorized.
  transactionCount: number | null;
  recurringCount: number | null;
  // RENAME_SPACE: the name before; SET_SPACE_CURRENCY: the currency before.
  previousValue: string | null;
  // ADD_EXPENSE/ADD_INCOME: the note recorded with it.
  note: string | null;
}

export interface SpaceActionRecord {
  type: AiActionType;
  walletId: string | null;
  categoryId: string | null;
  // The transaction a change recorded (ADD_EXPENSE, ADD_INCOME).
  expenseId?: string | null;
  details: SpaceActionDetails;
}

export interface SpaceToolOutcome {
  // What the model reads back.
  result: Record<string, unknown>;
  record?: SpaceActionRecord;
}

export interface SpaceTool {
  name: string;
  title: string;
  description: string;
  input: z.ZodType;
  access: SpaceToolAccess;
  run(ctx: SpaceToolContext, input: unknown): Promise<SpaceToolOutcome>;
  /**
   * Checks the input and describes the change, no writes: confirm tools,
   * and write tools a chat may also turn into a proposal.
   */
  preview?(ctx: SpaceToolContext, input: unknown): Promise<SpaceActionRecord>;
}

export function emptyDetails(): SpaceActionDetails {
  return {
    name: null,
    walletName: null,
    categoryName: null,
    recurringId: null,
    amount: null,
    previousAmount: null,
    currency: null,
    date: null,
    dayOfMonth: null,
    transactionType: null,
    transactionCount: null,
    recurringCount: null,
    previousValue: null,
    note: null,
  };
}

/**
 * Validates a tool input with the endpoint's own DTO, so a tool can't
 * accept what the REST API refuses.
 */
export async function validateAs<T extends object>(
  dto: new () => T,
  input: object,
): Promise<T> {
  const instance = plainToInstance(dto, input);
  const errors = await validate(instance, {
    whitelist: true,
    forbidUnknownValues: true,
  });
  if (errors.length) {
    throw new BadRequestException(flatten(errors));
  }
  return instance;
}

function flatten(errors: ValidationError[]): string[] {
  return errors.flatMap((e) => [
    ...Object.values(e.constraints ?? {}),
    ...flatten(e.children ?? []),
  ]);
}

/** An error the model can act on ({ error: code, message }). */
export function toToolError(error: unknown): Record<string, unknown> | null {
  if (!(error instanceof HttpException)) return null;
  const body = error.getResponse();
  if (typeof body === 'object' && body !== null && 'code' in body) {
    const { code, message, details } = body as {
      code: string;
      message: string;
      details?: unknown;
    };
    return { error: code, message, ...(details ? { details } : {}) };
  }
  const message =
    typeof body === 'object' && body !== null && 'message' in body
      ? body.message
      : error.message;
  return {
    error:
      error.getStatus() === Number(HttpStatus.BAD_REQUEST)
        ? GENERIC_ERROR_CODES.VALIDATION_ERROR
        : GENERIC_ERROR_CODES.HTTP_ERROR,
    message: Array.isArray(message) ? message.join('; ') : String(message),
  };
}

/** Rounds to the 4 decimal places money is stored with. */
export function money(value: number): number {
  return Math.round(value * 10_000) / 10_000;
}
