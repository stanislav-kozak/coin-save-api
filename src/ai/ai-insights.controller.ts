import {
  Body,
  Controller,
  HttpCode,
  HttpStatus,
  Param,
  Post,
  UseGuards,
} from '@nestjs/common';
import { ApiOkResponse, ApiOperation } from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { SpaceMemberGuard } from '../common/guards/space-member.guard';
import { CurrentUser } from '../common/decorators/current-user.decorator';
import type { AuthenticatedUser } from '../common/types/authenticated-user';
import { ApiErrorResponse } from '../common/decorators/api-error-response.decorator';
import { AiInsightsService } from './ai-insights.service';
import { AI_CALL_THROTTLE, toCompletionResponse } from './ai.controller';
import {
  AiCompletionResponseDto,
  AiInsightsRequestDto,
} from './dto/ai-completion.dto';

@Controller('spaces/:spaceId/ai')
@UseGuards(JwtAuthGuard, SpaceMemberGuard)
@ApiErrorResponse(HttpStatus.UNAUTHORIZED, 'HTTP_ERROR')
@ApiErrorResponse(HttpStatus.FORBIDDEN, 'FORBIDDEN_NOT_MEMBER')
export class AiInsightsController {
  constructor(private readonly insightsService: AiInsightsService) {}

  // A short commentary on the period's spending, in the caller's language,
  // paid with the caller's own key (or the free local model).
  @Post('insights')
  @ApiOperation({
    deprecated: true,
    description:
      'Superseded by the advisor chat (POST /spaces/{spaceId}/ai/conversations); kept until the frontend moves.',
  })
  @HttpCode(HttpStatus.OK)
  @Throttle(AI_CALL_THROTTLE)
  @ApiErrorResponse(
    HttpStatus.BAD_REQUEST,
    'VALIDATION_ERROR',
    'INVALID_PERIOD',
    'AI_PROVIDER_NOT_CONFIGURED',
    'AI_INVALID_API_KEY',
    'AI_MODEL_NOT_FOUND',
  )
  @ApiErrorResponse(HttpStatus.TOO_MANY_REQUESTS, 'AI_RATE_LIMITED')
  @ApiErrorResponse(HttpStatus.BAD_GATEWAY, 'AI_PROVIDER_ERROR')
  @ApiErrorResponse(HttpStatus.SERVICE_UNAVAILABLE, 'CURRENCY_API_UNAVAILABLE')
  @ApiOkResponse({ type: AiCompletionResponseDto })
  async insights(
    @CurrentUser() user: AuthenticatedUser,
    @Param('spaceId') spaceId: string,
    @Body() dto: AiInsightsRequestDto,
  ): Promise<AiCompletionResponseDto> {
    const result = await this.insightsService.generate({
      userId: user.id,
      spaceId,
      from: dto.from,
      to: dto.to,
      tz: dto.tz,
      provider: dto.provider,
    });
    return toCompletionResponse(result);
  }
}
