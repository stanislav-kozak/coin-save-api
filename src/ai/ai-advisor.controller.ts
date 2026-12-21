import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  HttpException,
  HttpStatus,
  Logger,
  Param,
  Post,
  Req,
  Res,
  UseGuards,
} from '@nestjs/common';
import {
  ApiExtraModels,
  ApiNoContentResponse,
  ApiOkResponse,
  ApiOperation,
  ApiProduces,
} from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';
import type { Request, Response } from 'express';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { SpaceMemberGuard } from '../common/guards/space-member.guard';
import { CurrentUser } from '../common/decorators/current-user.decorator';
import type { AuthenticatedUser } from '../common/types/authenticated-user';
import { ApiErrorResponse } from '../common/decorators/api-error-response.decorator';
import { ErrorResponseDto } from '../common/dto/error-response.dto';
import { GENERIC_ERROR_CODES } from '../common/constants/error-codes';
import { EventBus } from '../events/event-bus.service';
import { AiAdvisorService, AdvisorSink } from './ai-advisor.service';
import { AI_CALL_THROTTLE, toCompletionResponse } from './ai.controller';
import { AiGenerateResult } from './ai.service';
import {
  AiActionDto,
  AiAskRequestDto,
  AiConversationDetailDto,
  AiConversationDto,
  AiStreamStartEventDto,
  AiStreamTextEventDto,
} from './dto/ai-advisor.dto';
import {
  AiCompletionResponseDto,
  AiInsightsRequestDto,
} from './dto/ai-completion.dto';

const STREAM_DESCRIPTION = [
  'Streams the answer as server-sent events (`text/event-stream`); read it',
  'with fetch() and a stream reader (EventSource cannot POST). Events, each',
  '`event: <name>` + `data: <JSON>`:',
  '- `start` AiStreamStartEventDto, first;',
  '- `text` AiStreamTextEventDto, the next piece of the answer;',
  '- `action` AiActionDto, a proposed change (enable its button after `done`);',
  '- `done` AiCompletionResponseDto (full text, tokens, cost), last;',
  '- `error` ErrorResponseDto, last, instead of `done`: nothing was saved.',
  'Errors before the stream starts (no key, bad period) are plain JSON',
  'responses with the status codes listed.',
].join('\n');

const STREAM_ERRORS = [
  'VALIDATION_ERROR',
  'INVALID_PERIOD',
  'AI_PROVIDER_NOT_CONFIGURED',
] as const;

@Controller('spaces/:spaceId/ai/conversations')
@UseGuards(JwtAuthGuard, SpaceMemberGuard)
@ApiExtraModels(
  AiStreamStartEventDto,
  AiStreamTextEventDto,
  AiActionDto,
  AiCompletionResponseDto,
  ErrorResponseDto,
)
@ApiErrorResponse(HttpStatus.UNAUTHORIZED, 'HTTP_ERROR')
@ApiErrorResponse(HttpStatus.FORBIDDEN, 'FORBIDDEN_NOT_MEMBER')
export class AiAdvisorController {
  private readonly logger = new Logger(AiAdvisorController.name);

  constructor(
    private readonly advisor: AiAdvisorService,
    private readonly events: EventBus,
  ) {}

  // A new chat: the advisor analyses the period, then takes questions.
  @Post()
  @Throttle(AI_CALL_THROTTLE)
  @ApiOperation({
    summary: 'Start an advisor chat with an analysis of the period',
    description: STREAM_DESCRIPTION,
  })
  @ApiProduces('text/event-stream')
  @ApiOkResponse({
    description: 'Server-sent events, see the description',
    schema: { type: 'string', example: `event: text\ndata: {"delta":"- "}` },
  })
  @ApiErrorResponse(HttpStatus.BAD_REQUEST, ...STREAM_ERRORS)
  @ApiErrorResponse(HttpStatus.SERVICE_UNAVAILABLE, 'CURRENCY_API_UNAVAILABLE')
  async start(
    @CurrentUser() user: AuthenticatedUser,
    @Param('spaceId') spaceId: string,
    @Body() dto: AiInsightsRequestDto,
    @Req() req: Request,
    @Res() res: Response,
  ): Promise<void> {
    const prepared = await this.advisor.start({
      userId: user.id,
      spaceId,
      from: dto.from,
      to: dto.to,
      tz: dto.tz,
      provider: dto.provider,
    });
    await this.stream(req, res, prepared.run);
  }

  @Get()
  @ApiOkResponse({ type: [AiConversationDto] })
  list(
    @CurrentUser() user: AuthenticatedUser,
    @Param('spaceId') spaceId: string,
  ): Promise<AiConversationDto[]> {
    return this.advisor.list(user.id, spaceId);
  }

  @Get(':conversationId')
  @ApiOkResponse({ type: AiConversationDetailDto })
  @ApiErrorResponse(HttpStatus.NOT_FOUND, 'AI_CONVERSATION_NOT_FOUND')
  get(
    @CurrentUser() user: AuthenticatedUser,
    @Param('spaceId') spaceId: string,
    @Param('conversationId') conversationId: string,
  ): Promise<AiConversationDetailDto> {
    return this.advisor.get(user.id, spaceId, conversationId);
  }

  @Delete(':conversationId')
  @HttpCode(HttpStatus.NO_CONTENT)
  @ApiNoContentResponse()
  @ApiErrorResponse(HttpStatus.NOT_FOUND, 'AI_CONVERSATION_NOT_FOUND')
  remove(
    @CurrentUser() user: AuthenticatedUser,
    @Param('spaceId') spaceId: string,
    @Param('conversationId') conversationId: string,
  ): Promise<void> {
    return this.advisor.remove(user.id, spaceId, conversationId);
  }

  // A follow-up question in the chat.
  @Post(':conversationId/messages')
  @Throttle(AI_CALL_THROTTLE)
  @ApiOperation({
    summary: 'Ask a follow-up question',
    description: STREAM_DESCRIPTION,
  })
  @ApiProduces('text/event-stream')
  @ApiOkResponse({
    description: 'Server-sent events, see the description',
    schema: { type: 'string' },
  })
  @ApiErrorResponse(HttpStatus.BAD_REQUEST, ...STREAM_ERRORS)
  @ApiErrorResponse(HttpStatus.NOT_FOUND, 'AI_CONVERSATION_NOT_FOUND')
  @ApiErrorResponse(HttpStatus.SERVICE_UNAVAILABLE, 'CURRENCY_API_UNAVAILABLE')
  async ask(
    @CurrentUser() user: AuthenticatedUser,
    @Param('spaceId') spaceId: string,
    @Param('conversationId') conversationId: string,
    @Body() dto: AiAskRequestDto,
    @Req() req: Request,
    @Res() res: Response,
  ): Promise<void> {
    const prepared = await this.advisor.ask({
      userId: user.id,
      spaceId,
      conversationId,
      content: dto.content,
      provider: dto.provider,
    });
    await this.stream(req, res, prepared.run);
  }

  // The button under a suggestion: changes the limit or creates the
  // categories of a split.
  @Post(':conversationId/actions/:actionId/apply')
  @HttpCode(HttpStatus.OK)
  @ApiOkResponse({ type: AiActionDto })
  @ApiErrorResponse(
    HttpStatus.NOT_FOUND,
    'AI_ACTION_NOT_FOUND',
    'CATEGORY_NOT_FOUND',
  )
  @ApiErrorResponse(
    HttpStatus.CONFLICT,
    'AI_ACTION_ALREADY_APPLIED',
    'CATEGORY_NAME_TAKEN',
  )
  async apply(
    @CurrentUser() user: AuthenticatedUser,
    @Param('spaceId') spaceId: string,
    @Param('conversationId') conversationId: string,
    @Param('actionId') actionId: string,
  ): Promise<AiActionDto> {
    const action = await this.advisor.apply(
      user.id,
      spaceId,
      conversationId,
      actionId,
    );
    this.events.emitToSpace(spaceId, 'category.changed', user.id);
    return action;
  }

  private async stream(
    req: Request,
    res: Response,
    run: (
      sink: AdvisorSink,
      abortSignal: AbortSignal,
    ) => Promise<AiGenerateResult>,
  ): Promise<void> {
    res.status(HttpStatus.OK);
    res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
    res.setHeader('Cache-Control', 'no-cache, no-transform');
    res.setHeader('Connection', 'keep-alive');
    res.setHeader('X-Accel-Buffering', 'no');
    res.flushHeaders();

    // The user closed the tab or navigated away: stop paying for tokens.
    const abort = new AbortController();
    res.on('close', () => {
      if (!res.writableFinished) abort.abort();
    });
    const send = (event: string, data: unknown) => {
      if (!res.writableEnded) {
        res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
      }
    };

    try {
      const result = await run(
        {
          start: (ids) => send('start', ids),
          text: (delta) => send('text', { delta }),
          action: (action) => send('action', action),
        },
        abort.signal,
      );
      send('done', toCompletionResponse(result));
    } catch (error) {
      send('error', toErrorBody(error));
      if (!(error instanceof HttpException)) {
        this.logger.error(
          `Advisor stream failed: ${(error as Error).message}`,
          (error as Error).stack,
        );
      }
    } finally {
      res.end();
    }
  }
}

function toErrorBody(error: unknown): ErrorResponseDto {
  if (error instanceof HttpException) {
    const body = error.getResponse();
    if (typeof body === 'object' && body !== null && 'code' in body) {
      const typed = body as Omit<ErrorResponseDto, 'statusCode'>;
      return {
        statusCode: error.getStatus(),
        code: typed.code,
        message: typed.message,
        details: typed.details,
      };
    }
  }
  return {
    statusCode: HttpStatus.INTERNAL_SERVER_ERROR,
    code: GENERIC_ERROR_CODES.INTERNAL_ERROR,
    message: 'Internal server error',
  };
}
