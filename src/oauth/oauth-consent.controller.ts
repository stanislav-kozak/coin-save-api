import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  Post,
  UseGuards,
} from '@nestjs/common';
import {
  ApiNoContentResponse,
  ApiOkResponse,
  ApiOperation,
} from '@nestjs/swagger';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { CurrentUser } from '../common/decorators/current-user.decorator';
import type { AuthenticatedUser } from '../common/types/authenticated-user';
import { ApiErrorResponse } from '../common/decorators/api-error-response.decorator';
import { OAuthService } from './oauth.service';
import {
  OAuthApproveRequestDto,
  OAuthAuthorizationRequestDto,
  OAuthGrantDto,
  OAuthRedirectDto,
} from './dto/oauth.dto';

/**
 * The frontend side of OAuth: the consent page (/oauth/consent?request=)
 * and the connected apps in settings. Signed-in users only, regular API
 * conventions.
 */
@Controller('oauth')
@UseGuards(JwtAuthGuard)
@ApiErrorResponse(HttpStatus.UNAUTHORIZED, 'HTTP_ERROR')
export class OAuthConsentController {
  constructor(private readonly oauth: OAuthService) {}

  @Get('requests/:requestId')
  @ApiOperation({ summary: 'What an app asks for, for the consent page' })
  @ApiOkResponse({ type: OAuthAuthorizationRequestDto })
  @ApiErrorResponse(HttpStatus.NOT_FOUND, 'OAUTH_REQUEST_NOT_FOUND')
  getRequest(
    @CurrentUser() user: AuthenticatedUser,
    @Param('requestId') requestId: string,
  ): Promise<OAuthAuthorizationRequestDto> {
    return this.oauth.getRequest(user.id, requestId);
  }

  @Post('requests/:requestId/approve')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: 'Let the app act as the user in one space',
    description: 'Then navigate the browser to redirectUrl.',
  })
  @ApiOkResponse({ type: OAuthRedirectDto })
  @ApiErrorResponse(HttpStatus.BAD_REQUEST, 'VALIDATION_ERROR')
  @ApiErrorResponse(HttpStatus.FORBIDDEN, 'FORBIDDEN_NOT_MEMBER')
  @ApiErrorResponse(HttpStatus.NOT_FOUND, 'OAUTH_REQUEST_NOT_FOUND')
  approve(
    @CurrentUser() user: AuthenticatedUser,
    @Param('requestId') requestId: string,
    @Body() dto: OAuthApproveRequestDto,
  ): Promise<OAuthRedirectDto> {
    return this.oauth.approve(user.id, requestId, dto.spaceId);
  }

  @Post('requests/:requestId/deny')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: 'Refuse; then navigate the browser to redirectUrl',
  })
  @ApiOkResponse({ type: OAuthRedirectDto })
  @ApiErrorResponse(HttpStatus.NOT_FOUND, 'OAUTH_REQUEST_NOT_FOUND')
  deny(@Param('requestId') requestId: string): Promise<OAuthRedirectDto> {
    return this.oauth.deny(requestId);
  }

  @Get('grants')
  @ApiOperation({ summary: 'Connected apps' })
  @ApiOkResponse({ type: [OAuthGrantDto] })
  listGrants(@CurrentUser() user: AuthenticatedUser): Promise<OAuthGrantDto[]> {
    return this.oauth.listGrants(user.id);
  }

  @Delete('grants/:grantId')
  @HttpCode(HttpStatus.NO_CONTENT)
  @ApiOperation({ summary: 'Disconnect an app: all its tokens stop working' })
  @ApiNoContentResponse()
  @ApiErrorResponse(HttpStatus.NOT_FOUND, 'OAUTH_GRANT_NOT_FOUND')
  deleteGrant(
    @CurrentUser() user: AuthenticatedUser,
    @Param('grantId') grantId: string,
  ): Promise<void> {
    return this.oauth.deleteGrant(user.id, grantId);
  }
}
