import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  HttpStatus,
  Logger,
  Param,
  Post,
  Req,
  Res,
  UploadedFiles,
  UseGuards,
  UseInterceptors,
} from '@nestjs/common';
import { FilesInterceptor } from '@nestjs/platform-express';
import {
  ApiBody,
  ApiConsumes,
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
import { AiAssistantService, AssistantSink } from './ai-assistant.service';
import { AI_CALL_THROTTLE } from './ai.controller';
import { AiGenerateResult } from './ai.service';
import { streamSse } from './sse';
import {
  AiAssistantActionDto,
  AiAssistantConversationDetailDto,
  AiAssistantConversationDto,
  AiAssistantMessageFormDto,
  AiAssistantMessageRequestDto,
} from './dto/ai-assistant.dto';
import {
  IMAGE_UPLOAD_OPTIONS,
  MAX_IMAGES,
  toMessageImages,
  type UploadedImage,
} from './receipt-images';
import {
  AiStreamStartEventDto,
  AiStreamTextEventDto,
} from './dto/ai-advisor.dto';
import { AiCompletionResponseDto } from './dto/ai-completion.dto';

const STREAM_DESCRIPTION = [
  'Streams the answer as server-sent events (`text/event-stream`); read it',
  'with fetch() and a stream reader (EventSource cannot POST). Events, each',
  '`event: <name>` + `data: <JSON>`:',
  '- `start` AiStreamStartEventDto, first;',
  '- `text` AiStreamTextEventDto, the next piece of the answer;',
  '- `action` AiAssistantActionDto: a change already made (APPLIED, the',
  '  usual realtime events are emitted too) or proposed (PENDING: enable',
  '  its confirm button after `done`);',
  '- `done` AiCompletionResponseDto (full text, tokens, cost), last;',
  '- `error` ErrorResponseDto, last, instead of `done`. The chat is saved',
  '  only if changes were already made (they stay made).',
  'Errors before the stream starts (no key, local model) are plain JSON',
  'responses with the status codes listed.',
].join('\n');

const STREAM_ERRORS = [
  'VALIDATION_ERROR',
  'AI_PROVIDER_NOT_CONFIGURED',
  'AI_PROVIDER_KEY_NOT_FOUND',
  'AI_PROVIDER_TOOLS_UNSUPPORTED',
  'AI_IMAGE_UNSUPPORTED',
] as const;

@Controller('spaces/:spaceId/ai/assistant/conversations')
@UseGuards(JwtAuthGuard, SpaceMemberGuard)
@ApiExtraModels(
  // The JSON body; documented requests use its multipart form below.
  AiAssistantMessageRequestDto,
  AiStreamStartEventDto,
  AiStreamTextEventDto,
  AiAssistantActionDto,
  AiCompletionResponseDto,
  ErrorResponseDto,
)
@ApiErrorResponse(HttpStatus.UNAUTHORIZED, 'HTTP_ERROR')
@ApiErrorResponse(HttpStatus.FORBIDDEN, 'FORBIDDEN_NOT_MEMBER')
export class AiAssistantController {
  private readonly logger = new Logger(AiAssistantController.name);

  constructor(private readonly assistant: AiAssistantService) {}

  @Post()
  @Throttle(AI_CALL_THROTTLE)
  @ApiOperation({
    summary: 'Start an assistant chat with a first request',
    description: STREAM_DESCRIPTION,
  })
  @UseInterceptors(FilesInterceptor('images', MAX_IMAGES, IMAGE_UPLOAD_OPTIONS))
  @ApiConsumes('application/json', 'multipart/form-data')
  @ApiBody({ type: AiAssistantMessageFormDto })
  @ApiErrorResponse(HttpStatus.PAYLOAD_TOO_LARGE, 'HTTP_ERROR')
  @ApiProduces('text/event-stream')
  @ApiOkResponse({
    description: 'Server-sent events, see the description',
    schema: { type: 'string', example: `event: text\ndata: {"delta":"Done"}` },
  })
  @ApiErrorResponse(HttpStatus.BAD_REQUEST, ...STREAM_ERRORS)
  async start(
    @CurrentUser() user: AuthenticatedUser,
    @Param('spaceId') spaceId: string,
    @Body() dto: AiAssistantMessageRequestDto,
    @UploadedFiles() files: UploadedImage[] | undefined,
    @Req() req: Request,
    @Res() res: Response,
  ): Promise<void> {
    const prepared = await this.assistant.start({
      userId: user.id,
      spaceId,
      content: dto.content ?? '',
      images: toMessageImages(files),
      tz: dto.tz,
      provider: dto.provider,
    });
    await this.stream(req, res, prepared.run);
  }

  @Get()
  @ApiOkResponse({ type: [AiAssistantConversationDto] })
  list(
    @CurrentUser() user: AuthenticatedUser,
    @Param('spaceId') spaceId: string,
  ): Promise<AiAssistantConversationDto[]> {
    return this.assistant.list(user.id, spaceId);
  }

  @Get(':conversationId')
  @ApiOkResponse({ type: AiAssistantConversationDetailDto })
  @ApiErrorResponse(HttpStatus.NOT_FOUND, 'AI_CONVERSATION_NOT_FOUND')
  get(
    @CurrentUser() user: AuthenticatedUser,
    @Param('spaceId') spaceId: string,
    @Param('conversationId') conversationId: string,
  ): Promise<AiAssistantConversationDetailDto> {
    return this.assistant.get(user.id, spaceId, conversationId);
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
    return this.assistant.remove(user.id, spaceId, conversationId);
  }

  @Post(':conversationId/messages')
  @Throttle(AI_CALL_THROTTLE)
  @ApiOperation({
    summary: 'Send the next request in the chat',
    description: STREAM_DESCRIPTION,
  })
  @UseInterceptors(FilesInterceptor('images', MAX_IMAGES, IMAGE_UPLOAD_OPTIONS))
  @ApiConsumes('application/json', 'multipart/form-data')
  @ApiBody({ type: AiAssistantMessageFormDto })
  @ApiErrorResponse(HttpStatus.PAYLOAD_TOO_LARGE, 'HTTP_ERROR')
  @ApiProduces('text/event-stream')
  @ApiOkResponse({
    description: 'Server-sent events, see the description',
    schema: { type: 'string' },
  })
  @ApiErrorResponse(HttpStatus.BAD_REQUEST, ...STREAM_ERRORS)
  @ApiErrorResponse(HttpStatus.NOT_FOUND, 'AI_CONVERSATION_NOT_FOUND')
  async ask(
    @CurrentUser() user: AuthenticatedUser,
    @Param('spaceId') spaceId: string,
    @Param('conversationId') conversationId: string,
    @Body() dto: AiAssistantMessageRequestDto,
    @UploadedFiles() files: UploadedImage[] | undefined,
    @Req() req: Request,
    @Res() res: Response,
  ): Promise<void> {
    const prepared = await this.assistant.ask({
      userId: user.id,
      spaceId,
      conversationId,
      content: dto.content ?? '',
      images: toMessageImages(files),
      tz: dto.tz,
      provider: dto.provider,
    });
    await this.stream(req, res, prepared.run);
  }

  // The confirm button of a proposed balance or income.
  @Post(':conversationId/actions/:actionId/apply')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary:
      'Confirm a proposed change (SET_BALANCE, ADD_INCOME, ADD_EXPENSE from a photo, DELETE_CATEGORY, SET_SPACE_CURRENCY)',
  })
  @ApiOkResponse({ type: AiAssistantActionDto })
  @ApiErrorResponse(HttpStatus.BAD_REQUEST, 'VALIDATION_ERROR')
  @ApiErrorResponse(
    HttpStatus.NOT_FOUND,
    'AI_CONVERSATION_NOT_FOUND',
    'AI_ACTION_NOT_FOUND',
    'WALLET_NOT_FOUND',
    'CATEGORY_NOT_FOUND',
  )
  @ApiErrorResponse(
    HttpStatus.CONFLICT,
    'AI_ACTION_ALREADY_APPLIED',
    'WALLET_ARCHIVED',
    'CATEGORY_ARCHIVED',
  )
  @ApiErrorResponse(HttpStatus.SERVICE_UNAVAILABLE, 'CURRENCY_API_UNAVAILABLE')
  apply(
    @CurrentUser() user: AuthenticatedUser,
    @Param('spaceId') spaceId: string,
    @Param('conversationId') conversationId: string,
    @Param('actionId') actionId: string,
  ): Promise<AiAssistantActionDto> {
    // The change emits its own realtime events.
    return this.assistant.apply(user.id, spaceId, conversationId, actionId);
  }

  private stream(
    req: Request,
    res: Response,
    run: (
      sink: AssistantSink,
      abortSignal: AbortSignal,
    ) => Promise<AiGenerateResult>,
  ): Promise<void> {
    return streamSse(req, res, this.logger, (send, abortSignal) =>
      run(
        {
          start: (ids) => send('start', ids),
          text: (delta) => send('text', { delta }),
          action: (action) => send('action', action),
        },
        abortSignal,
      ),
    );
  }
}
