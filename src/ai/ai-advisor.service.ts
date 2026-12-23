import { randomUUID } from 'crypto';
import { HttpStatus, Injectable } from '@nestjs/common';
import {
  AiActionStatus,
  AiActionType,
  AiConversationKind,
  AiMessageRole,
  AiProvider,
  Prisma,
  type AiAction,
  type AiConversation,
  type AiMessage,
} from '@prisma/client';
import type { ModelMessage } from 'ai';
import { PrismaService } from '../prisma/prisma.service';
import { AnalyticsService } from '../analytics/analytics.service';
import { CategoriesService } from '../categories/categories.service';
import { AppException } from '../common/exceptions/app.exception';
import { ERROR_CODES } from '../common/constants/error-codes';
import { AiGenerateResult, AiService } from './ai.service';
import { AiKeysService } from './ai-keys.service';
import {
  OPENING_PROMPT,
  ProposedAction,
  advisorInstructions,
  advisorTools,
  buildAdvisorData,
  countryFromCurrency,
  historyWindow,
  languageName,
} from './ai-advisor-context';
import type {
  AiActionDto,
  AiConversationDetailDto,
  AiConversationDto,
  AiMessageDto,
} from './dto/ai-advisor.dto';

/** Where a streamed answer goes (the controller writes it as SSE). */
export interface AdvisorSink {
  start(ids: { conversationId: string; messageId: string }): void;
  text(delta: string): void;
  action(action: AiActionDto): void;
}

export interface StartConversationInput {
  userId: string;
  spaceId: string;
  from: string;
  to: string;
  tz?: string;
  provider?: AiProvider;
}

export interface AskInput {
  userId: string;
  spaceId: string;
  conversationId: string;
  content: string;
  provider?: AiProvider;
}

// The tail of the chat the model sees on a follow-up.
const MAX_HISTORY_MESSAGES = 20;
const MAX_OUTPUT_TOKENS = 2_000;
const PREVIEW_LENGTH = 140;

type SetLimitPayload = {
  currency: string;
  monthlyLimit: string;
  previousLimit: string | null;
};
type SplitPayload = {
  currency: string;
  // The source category's own currency (null = the space's), copied to
  // the new ones.
  categoryCurrency: string | null;
  icon: string | null;
  color: string | null;
  categories: { name: string; monthlyLimit: string | null }[];
};

type ActionRow = AiAction;
type MessageRow = AiMessage & { actions: ActionRow[] };

/**
 * The AI budget advisor: a chat per user and space. The first answer
 * analyses a period; follow-ups ask about it. The model proposes changes
 * through tools, which become actions the user applies with one click.
 */
@Injectable()
export class AiAdvisorService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly analytics: AnalyticsService,
    private readonly categories: CategoriesService,
    private readonly keys: AiKeysService,
    private readonly ai: AiService,
  ) {}

  /**
   * Prepares everything that can fail with a plain HTTP error (no key,
   * bad period) before the caller starts the stream; then run() streams.
   */
  async start(input: StartConversationInput) {
    const credentials = await this.keys.resolveCredentials(
      input.userId,
      input.provider,
    );
    const context = await this.context(input.spaceId, input.userId, {
      from: input.from,
      to: input.to,
      tz: input.tz,
    });
    const conversationId = randomUUID();

    return {
      run: (sink: AdvisorSink, abortSignal?: AbortSignal) =>
        this.answer({
          sink,
          abortSignal,
          credentials,
          context,
          userId: input.userId,
          spaceId: input.spaceId,
          conversationId,
          history: [],
          persist: (tx, assistant) =>
            tx.aiConversation
              .create({
                data: {
                  id: conversationId,
                  spaceId: input.spaceId,
                  userId: input.userId,
                  kind: AiConversationKind.ADVISOR,
                  periodFrom: context.period.from,
                  periodTo: context.period.to,
                  timeZone: context.timeZone,
                  messages: { create: assistant },
                },
              })
              .then(() => undefined),
        }),
    };
  }

  async ask(input: AskInput) {
    const conversation = await this.findConversation(
      input.userId,
      input.spaceId,
      input.conversationId,
    );
    const recent = await this.prisma.aiMessage.findMany({
      where: { conversationId: conversation.id },
      orderBy: { createdAt: 'desc' },
      take: MAX_HISTORY_MESSAGES,
      include: { actions: true },
    });
    const credentials = await this.keys.resolveCredentials(
      input.userId,
      input.provider,
    );
    const context = await this.context(input.spaceId, input.userId, {
      // Always set on an advisor chat.
      from: conversation.periodFrom!,
      to: conversation.periodTo!,
      tz: conversation.timeZone,
    });

    return {
      run: (sink: AdvisorSink, abortSignal?: AbortSignal) =>
        this.answer({
          sink,
          abortSignal,
          credentials,
          context,
          userId: input.userId,
          spaceId: input.spaceId,
          conversationId: conversation.id,
          history: [...recent.reverse(), null],
          question: input.content,
          persist: async (tx, assistant) => {
            const now = Date.now();
            await tx.aiMessage.create({
              data: {
                conversationId: conversation.id,
                role: AiMessageRole.USER,
                content: input.content,
                createdAt: new Date(now - 1),
              },
            });
            await tx.aiMessage.create({
              data: {
                ...assistant,
                conversationId: conversation.id,
                createdAt: new Date(now),
              },
            });
            // Moves the chat to the top of the list.
            await tx.aiConversation.update({
              where: { id: conversation.id },
              data: { updatedAt: new Date(now) },
            });
          },
        }),
    };
  }

  async list(userId: string, spaceId: string): Promise<AiConversationDto[]> {
    const conversations = await this.prisma.aiConversation.findMany({
      where: { userId, spaceId, kind: AiConversationKind.ADVISOR },
      orderBy: { updatedAt: 'desc' },
      include: {
        messages: {
          where: { role: AiMessageRole.ASSISTANT },
          orderBy: { createdAt: 'asc' },
          take: 1,
          select: { content: true },
        },
      },
    });
    return conversations.map((c) =>
      toConversationDto(c, c.messages[0]?.content ?? ''),
    );
  }

  async get(
    userId: string,
    spaceId: string,
    conversationId: string,
  ): Promise<AiConversationDetailDto> {
    const conversation = await this.findConversation(
      userId,
      spaceId,
      conversationId,
    );
    const messages = await this.prisma.aiMessage.findMany({
      where: { conversationId },
      orderBy: { createdAt: 'asc' },
      include: { actions: { orderBy: { createdAt: 'asc' } } },
    });
    const first = messages.find((m) => m.role === AiMessageRole.ASSISTANT);
    return {
      ...toConversationDto(conversation, first?.content ?? ''),
      messages: messages.map(toMessageDto),
    };
  }

  async remove(
    userId: string,
    spaceId: string,
    conversationId: string,
  ): Promise<void> {
    const { count } = await this.prisma.aiConversation.deleteMany({
      where: {
        id: conversationId,
        userId,
        spaceId,
        kind: AiConversationKind.ADVISOR,
      },
    });
    if (count === 0) throw conversationNotFound();
  }

  /**
   * Applies a proposed change. The action is claimed first (PENDING →
   * APPLIED in one conditional update), so a double click or two tabs
   * can't apply it twice; if the change itself fails, the claim is undone.
   */
  async apply(
    userId: string,
    spaceId: string,
    conversationId: string,
    actionId: string,
  ): Promise<AiActionDto> {
    const action = await this.prisma.aiAction.findFirst({
      where: {
        id: actionId,
        message: {
          conversation: {
            id: conversationId,
            userId,
            spaceId,
            kind: AiConversationKind.ADVISOR,
          },
        },
      },
    });
    if (!action) {
      throw new AppException(
        ERROR_CODES.AI_ACTION_NOT_FOUND,
        HttpStatus.NOT_FOUND,
        'Action not found',
      );
    }
    if (!action.categoryId) {
      throw new AppException(
        ERROR_CODES.CATEGORY_NOT_FOUND,
        HttpStatus.NOT_FOUND,
        'The category of this action was deleted',
      );
    }
    const appliedAt = new Date();
    const { count } = await this.prisma.aiAction.updateMany({
      where: { id: action.id, status: AiActionStatus.PENDING },
      data: { status: AiActionStatus.APPLIED, appliedAt },
    });
    if (count === 0) {
      throw new AppException(
        ERROR_CODES.AI_ACTION_ALREADY_APPLIED,
        HttpStatus.CONFLICT,
        'This action was already applied',
      );
    }

    try {
      if (action.type === AiActionType.SET_LIMIT) {
        const payload = action.payload as SetLimitPayload;
        await this.categories.updateCategory(spaceId, action.categoryId, {
          monthlyLimit: Number(payload.monthlyLimit),
        });
      } else {
        await this.createSplit(spaceId, action.payload as SplitPayload);
      }
    } catch (error) {
      await this.prisma.aiAction.update({
        where: { id: action.id },
        data: { status: AiActionStatus.PENDING, appliedAt: null },
      });
      throw error;
    }
    return toActionDto({
      ...action,
      status: AiActionStatus.APPLIED,
      appliedAt,
    });
  }

  private async createSplit(spaceId: string, payload: SplitPayload) {
    await this.prisma.$transaction(async (tx) => {
      const names = payload.categories.map((c) => c.name);
      const taken = await tx.category.findFirst({
        where: { spaceId, name: { in: names } },
        select: { name: true },
      });
      if (taken) {
        throw new AppException(
          ERROR_CODES.CATEGORY_NAME_TAKEN,
          HttpStatus.CONFLICT,
          'A category with this name already exists',
          { name: taken.name },
        );
      }
      const max = await tx.category.aggregate({
        where: { spaceId },
        _max: { sortOrder: true },
      });
      const next = (max._max.sortOrder ?? -1) + 1;
      await tx.category.createMany({
        data: payload.categories.map((c, i) => ({
          spaceId,
          name: c.name,
          icon: payload.icon,
          color: payload.color,
          currency: payload.categoryCurrency,
          monthlyLimit: c.monthlyLimit,
          sortOrder: next + i,
        })),
      });
    });
  }

  private async answer(options: {
    sink: AdvisorSink;
    abortSignal?: AbortSignal;
    credentials: Awaited<ReturnType<AiKeysService['resolveCredentials']>>;
    context: Awaited<ReturnType<AiAdvisorService['context']>>;
    userId: string;
    spaceId: string;
    conversationId: string;
    // Earlier messages; null marks where the new question goes.
    history: (MessageRow | null)[];
    question?: string;
    persist: (
      tx: Prisma.TransactionClient,
      assistant: Prisma.AiMessageUncheckedCreateWithoutConversationInput,
    ) => Promise<void>;
  }): Promise<AiGenerateResult> {
    const { sink, context, credentials } = options;
    const messageId = randomUUID();
    sink.start({ conversationId: options.conversationId, messageId });

    const proposed: ProposedAction[] = [];
    // A small local model handles tools poorly: it advises in text only.
    const canSuggest = credentials.provider !== AiProvider.OLLAMA;
    const tools = canSuggest
      ? advisorTools(context.refs, context.categoryNames, (action) => {
          proposed.push(action);
          sink.action(toActionDto(toActionRow(action, messageId)));
        })
      : undefined;

    const messages: ModelMessage[] = [
      { role: 'user', content: OPENING_PROMPT },
    ];
    for (const message of options.history) {
      if (message === null) {
        messages.push({ role: 'user', content: options.question! });
      } else {
        messages.push(toModelMessage(message));
      }
    }

    const result = await this.ai.stream({
      userId: options.userId,
      spaceId: options.spaceId,
      feature: 'advisor',
      credentials,
      instructions: advisorInstructions(
        context.data,
        context.language,
        canSuggest,
      ),
      messages,
      tools,
      maxOutputTokens: MAX_OUTPUT_TOKENS,
      abortSignal: options.abortSignal,
      onText: (delta) => sink.text(delta),
    });

    await this.prisma.$transaction((tx) =>
      options.persist(tx, {
        id: messageId,
        role: AiMessageRole.ASSISTANT,
        content: result.text,
        actions: {
          create: proposed.map((action) => {
            const row = toActionRow(action, messageId);
            return {
              id: row.id,
              type: row.type,
              categoryId: row.categoryId,
              categoryName: row.categoryName,
              reason: row.reason,
              payload: row.payload as Prisma.InputJsonValue,
            };
          }),
        },
      }),
    );
    return result;
  }

  private async context(
    spaceId: string,
    userId: string,
    period: { from: string; to: string; tz?: string },
  ) {
    const [space, members, user, current, categories, recurring] =
      await Promise.all([
        this.prisma.space.findUniqueOrThrow({
          where: { id: spaceId },
          select: { primaryCurrency: true, country: true, createdAt: true },
        }),
        this.prisma.membership.count({ where: { spaceId } }),
        this.prisma.user.findUniqueOrThrow({
          where: { id: userId },
          select: { locale: true },
        }),
        this.analytics.getAnalytics(spaceId, period),
        this.prisma.category.findMany({
          where: { spaceId, archived: false },
          orderBy: { sortOrder: 'asc' },
          select: {
            id: true,
            name: true,
            icon: true,
            color: true,
            currency: true,
            monthlyLimit: true,
          },
        }),
        this.prisma.recurringTransaction.findMany({
          where: { spaceId, active: true },
          select: {
            categoryId: true,
            type: true,
            amount: true,
            currency: true,
          },
        }),
      ]);

    const window = historyWindow(current.period.from, space.createdAt);
    const history = window
      ? {
          analytics: await this.analytics.getAnalytics(spaceId, {
            from: window.from,
            to: window.to,
            tz: current.timeZone,
          }),
          months: window.months,
        }
      : null;

    const { data, refs } = buildAdvisorData({
      country: space.country ?? countryFromCurrency(space.primaryCurrency),
      primaryCurrency: space.primaryCurrency,
      members,
      current,
      history,
      categories,
      recurring,
    });
    return {
      data,
      refs,
      categoryNames: categories.map((c) => c.name),
      period: current.period,
      timeZone: current.timeZone,
      language: languageName(user.locale),
    };
  }

  private async findConversation(
    userId: string,
    spaceId: string,
    conversationId: string,
  ): Promise<AiConversation> {
    const conversation = await this.prisma.aiConversation.findFirst({
      where: {
        id: conversationId,
        userId,
        spaceId,
        kind: AiConversationKind.ADVISOR,
      },
    });
    if (!conversation) throw conversationNotFound();
    return conversation;
  }
}

function conversationNotFound(): AppException {
  return new AppException(
    ERROR_CODES.AI_CONVERSATION_NOT_FOUND,
    HttpStatus.NOT_FOUND,
    'Conversation not found',
  );
}

function toActionRow(action: ProposedAction, messageId: string): ActionRow {
  const { category } = action;
  const payload: SetLimitPayload | SplitPayload =
    action.type === AiActionType.SET_LIMIT
      ? {
          currency: category.limitCurrency,
          monthlyLimit: action.monthlyLimit!.toString(),
          previousLimit: category.monthlyLimit?.toString() ?? null,
        }
      : {
          currency: category.limitCurrency,
          categoryCurrency: category.currency,
          icon: category.icon,
          color: category.color,
          categories: action.parts!.map((part) => ({
            name: part.name,
            monthlyLimit: part.monthlyLimit?.toString() ?? null,
          })),
        };
  return {
    id: action.id,
    messageId,
    type: action.type,
    walletId: null,
    expenseId: null,
    categoryId: category.id,
    categoryName: category.name,
    reason: action.reason,
    payload,
    status: AiActionStatus.PENDING,
    appliedAt: null,
    createdAt: new Date(),
  };
}

export function toActionDto(row: ActionRow): AiActionDto {
  const payload = row.payload as Partial<SetLimitPayload & SplitPayload>;
  return {
    id: row.id,
    type: row.type,
    status: row.status,
    categoryId: row.categoryId,
    categoryName: row.categoryName ?? '',
    reason: row.reason ?? '',
    currency: payload.currency ?? '',
    monthlyLimit:
      row.type === AiActionType.SET_LIMIT
        ? (payload.monthlyLimit ?? null)
        : null,
    previousLimit:
      row.type === AiActionType.SET_LIMIT
        ? (payload.previousLimit ?? null)
        : null,
    categories:
      row.type === AiActionType.SPLIT_CATEGORY
        ? (payload.categories ?? [])
        : [],
    appliedAt: row.appliedAt?.toISOString() ?? null,
  };
}

function toMessageDto(message: MessageRow): AiMessageDto {
  return {
    id: message.id,
    role: message.role,
    content: message.content,
    actions: message.actions.map(toActionDto),
    createdAt: message.createdAt.toISOString(),
  };
}

function toConversationDto(
  conversation: AiConversation,
  firstAnswer: string,
): AiConversationDto {
  return {
    id: conversation.id,
    periodFrom: conversation.periodFrom ?? '',
    periodTo: conversation.periodTo ?? '',
    timeZone: conversation.timeZone,
    preview: firstAnswer.slice(0, PREVIEW_LENGTH),
    createdAt: conversation.createdAt.toISOString(),
    updatedAt: conversation.updatedAt.toISOString(),
  };
}

/**
 * An earlier message as the model sees it. Its own suggestions are added
 * as a note (with whether the user applied them), so it doesn't repeat
 * them; tool calls themselves aren't replayed.
 */
function toModelMessage(message: MessageRow): ModelMessage {
  if (message.role === AiMessageRole.USER) {
    return { role: 'user', content: message.content };
  }
  const notes = message.actions.map((row) => {
    const action = toActionDto(row);
    const what =
      action.type === AiActionType.SET_LIMIT
        ? `limit ${action.monthlyLimit} ${action.currency} for "${action.categoryName}"`
        : `split "${action.categoryName}" into ${action.categories
            .map((c) => `"${c.name}"`)
            .join(', ')}`;
    return `- suggested ${what} (${action.status === AiActionStatus.APPLIED ? 'applied by the user' : 'not applied yet'})`;
  });
  return {
    role: 'assistant',
    content: notes.length
      ? `${message.content}\n\n[Suggestions]\n${notes.join('\n')}`
      : message.content,
  };
}
