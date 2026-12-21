import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  Patch,
  ParseEnumPipe,
  Post,
  Put,
  UseGuards,
} from '@nestjs/common';
import { ApiNoContentResponse, ApiOkResponse, ApiParam } from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { CurrentUser } from '../common/decorators/current-user.decorator';
import type { AuthenticatedUser } from '../common/types/authenticated-user';
import { ApiErrorResponse } from '../common/decorators/api-error-response.decorator';
import { AiKeysService } from './ai-keys.service';
import { AiGenerateResult, AiService } from './ai.service';
import {
  BYOK_PROVIDERS,
  BYOK_PROVIDER_ENUM,
  type ByokProvider,
} from './ai-providers';
import {
  AiProviderStatusDto,
  SetAiProviderKeyDto,
  UpdateAiProviderDto,
} from './dto/ai-provider.dto';
import {
  AiCompletionResponseDto,
  AiTestRequestDto,
} from './dto/ai-completion.dto';

const ProviderParam = () =>
  Param('provider', new ParseEnumPipe(BYOK_PROVIDER_ENUM));

const ApiProviderParam = () =>
  ApiParam({
    name: 'provider',
    enum: BYOK_PROVIDERS,
    enumName: 'AiKeyProvider',
  });

// Model calls cost the key owner money (or VPS CPU for the local model).
export const AI_CALL_THROTTLE = { default: { limit: 10, ttl: 60_000 } };

export function toCompletionResponse(
  result: AiGenerateResult,
): AiCompletionResponseDto {
  return { ...result, costUsd: result.costUsd?.toString() ?? null };
}

// Keys belong to the caller, not to a space: each user pays for their own
// requests, in whichever space they make them.
@Controller('ai')
@UseGuards(JwtAuthGuard)
@ApiErrorResponse(HttpStatus.UNAUTHORIZED, 'HTTP_ERROR')
export class AiController {
  constructor(
    private readonly keys: AiKeysService,
    private readonly ai: AiService,
  ) {}

  @Get('providers')
  @ApiOkResponse({ type: [AiProviderStatusDto] })
  listProviders(@CurrentUser() user: AuthenticatedUser) {
    return this.keys.listProviders(user.id);
  }

  @Put('providers/:provider/key')
  @ApiProviderParam()
  @ApiErrorResponse(HttpStatus.BAD_REQUEST, 'VALIDATION_ERROR')
  @ApiOkResponse({ type: AiProviderStatusDto })
  setKey(
    @CurrentUser() user: AuthenticatedUser,
    @ProviderParam() provider: ByokProvider,
    @Body() dto: SetAiProviderKeyDto,
  ) {
    return this.keys.setKey(user.id, provider, dto.apiKey, dto.model);
  }

  // Another model for a stored key, without sending the key again.
  @Patch('providers/:provider')
  @ApiProviderParam()
  @ApiErrorResponse(HttpStatus.BAD_REQUEST, 'VALIDATION_ERROR')
  @ApiErrorResponse(HttpStatus.NOT_FOUND, 'AI_PROVIDER_KEY_NOT_FOUND')
  @ApiOkResponse({ type: AiProviderStatusDto })
  updateProvider(
    @CurrentUser() user: AuthenticatedUser,
    @ProviderParam() provider: ByokProvider,
    @Body() dto: UpdateAiProviderDto,
  ) {
    return this.keys.updateModel(user.id, provider, dto.model);
  }

  @Delete('providers/:provider/key')
  @ApiProviderParam()
  @HttpCode(HttpStatus.NO_CONTENT)
  @ApiErrorResponse(HttpStatus.BAD_REQUEST, 'VALIDATION_ERROR')
  @ApiErrorResponse(HttpStatus.NOT_FOUND, 'AI_PROVIDER_KEY_NOT_FOUND')
  @ApiNoContentResponse()
  async deleteKey(
    @CurrentUser() user: AuthenticatedUser,
    @ProviderParam() provider: ByokProvider,
  ): Promise<void> {
    await this.keys.deleteKey(user.id, provider);
  }

  // A one-line round trip: checks that a key (or the local model) works.
  @Post('test')
  @HttpCode(HttpStatus.OK)
  @Throttle(AI_CALL_THROTTLE)
  @ApiErrorResponse(
    HttpStatus.BAD_REQUEST,
    'VALIDATION_ERROR',
    'AI_PROVIDER_NOT_CONFIGURED',
    'AI_INVALID_API_KEY',
    'AI_MODEL_NOT_FOUND',
  )
  @ApiErrorResponse(HttpStatus.TOO_MANY_REQUESTS, 'AI_RATE_LIMITED')
  @ApiErrorResponse(HttpStatus.BAD_GATEWAY, 'AI_PROVIDER_ERROR')
  @ApiOkResponse({ type: AiCompletionResponseDto })
  async test(
    @CurrentUser() user: AuthenticatedUser,
    @Body() dto: AiTestRequestDto,
  ): Promise<AiCompletionResponseDto> {
    const result = await this.ai.generate({
      userId: user.id,
      feature: 'test',
      provider: dto.provider,
      instructions: 'You are a connectivity check. Be brief.',
      prompt: 'Reply with exactly: OK',
      maxOutputTokens: 1_000,
    });
    return toCompletionResponse(result);
  }
}
