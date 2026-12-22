import { All, Controller, HttpStatus, Req, Res } from '@nestjs/common';
import { ApiExcludeController } from '@nestjs/swagger';
import type { Request, Response } from 'express';
import { OAuthService } from '../oauth/oauth.service';
import { OAUTH_SCOPE } from '../oauth/oauth.constants';
import { McpService, type McpPrincipal } from './mcp.service';

/**
 * POST/GET/DELETE /api/mcp. A request needs a bearer access token from
 * this API's OAuth server; without a valid one it gets the 401 challenge
 * that points MCP clients at the protected resource metadata (RFC 9728).
 */
@Controller('mcp')
@ApiExcludeController()
export class McpController {
  constructor(
    private readonly mcp: McpService,
    private readonly oauth: OAuthService,
  ) {}

  @All()
  async handle(@Req() req: Request, @Res() res: Response): Promise<void> {
    const header = req.headers.authorization;
    const token = header?.startsWith('Bearer ')
      ? header.slice(7).trim()
      : undefined;
    const access = token ? await this.oauth.verifyAccessToken(token) : null;
    if (!token || !access) {
      const challenge = [
        `resource_metadata="${this.oauth.urls.protectedResourceMetadata}"`,
        `scope="${OAUTH_SCOPE}"`,
        ...(token
          ? [
              'error="invalid_token"',
              'error_description="The access token is invalid or expired"',
            ]
          : []),
      ].join(', ');
      res.setHeader('WWW-Authenticate', `Bearer ${challenge}`);
      res.status(HttpStatus.UNAUTHORIZED).json({
        error: token ? 'invalid_token' : 'unauthorized',
        error_description: token
          ? 'The access token is invalid or expired'
          : 'Authorization required',
      });
      return;
    }

    const principal: McpPrincipal = {
      userId: access.userId,
      spaceId: access.spaceId,
    };
    (req as Request & { auth?: unknown }).auth = {
      token,
      clientId: access.clientId,
      scopes: access.scope.split(' '),
      resource: new URL(this.oauth.urls.resource),
      resourceMetadataUrl: this.oauth.urls.protectedResourceMetadata,
      extra: principal,
    };
    // express.json() already read the body: hand it over parsed.
    await this.mcp.handle(req as never, res as never, req.body);
  }
}
