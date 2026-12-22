import {
  Body,
  Controller,
  Get,
  Headers,
  HttpCode,
  HttpStatus,
  Post,
  Query,
  Res,
  UseFilters,
} from '@nestjs/common';
import { ApiExcludeController } from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';
import type { Response } from 'express';
import {
  OAuthService,
  type AuthorizeQuery,
  type ClientCredentials,
  type RegistrationRequest,
  type TokenRequest,
} from './oauth.service';
import { OAuthError, OAuthErrorFilter } from './oauth.errors';

/**
 * The OAuth protocol endpoints MCP clients call. They speak OAuth (form
 * bodies, { error, error_description }), not this API's conventions, so
 * they are left out of the OpenAPI document the frontend is built from.
 * The /.well-known paths reach here through Caddy (rewritten under /api).
 */
@Controller()
@ApiExcludeController()
@UseFilters(OAuthErrorFilter)
export class OAuthController {
  constructor(private readonly oauth: OAuthService) {}

  // RFC 8414
  @Get('.well-known/oauth-authorization-server')
  authorizationServer() {
    return this.oauth.authorizationServerMetadata();
  }

  // RFC 9728, at both places MCP clients look.
  @Get([
    '.well-known/oauth-protected-resource',
    '.well-known/oauth-protected-resource/api/mcp',
  ])
  protectedResource() {
    return this.oauth.protectedResourceMetadata();
  }

  @Post('oauth/register')
  @Throttle({ default: { limit: 20, ttl: 60_000 } })
  async register(@Body() body: RegistrationRequest, @Res() res: Response) {
    const client = await this.oauth.register(body ?? {});
    res.setHeader('Cache-Control', 'no-store');
    res.status(HttpStatus.CREATED).json(client);
  }

  @Get('oauth/authorize')
  async authorize(@Query() query: AuthorizeQuery, @Res() res: Response) {
    const outcome = await this.oauth.authorize(single(query));
    res.redirect(HttpStatus.FOUND, outcome.location);
  }

  @Post('oauth/token')
  async token(
    @Body() body: TokenRequest & ClientFields,
    @Headers('authorization') authorization: string | undefined,
    @Res() res: Response,
  ) {
    const fields = single(body ?? {});
    const tokens = await this.oauth.token(
      clientCredentials(authorization, fields),
      fields,
    );
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Pragma', 'no-cache');
    res.status(HttpStatus.OK).json(tokens);
  }

  @Post('oauth/revoke')
  @HttpCode(HttpStatus.OK)
  async revoke(
    @Body() body: { token?: string } & ClientFields,
    @Headers('authorization') authorization: string | undefined,
  ): Promise<void> {
    const fields = single(body ?? {});
    await this.oauth.revoke(
      clientCredentials(authorization, fields),
      fields.token,
    );
  }
}

interface ClientFields {
  client_id?: string;
  client_secret?: string;
}

// A repeated parameter is an error in OAuth; express makes it an array.
function single<T extends object>(params: T): T {
  for (const [key, value] of Object.entries(params)) {
    if (Array.isArray(value)) {
      throw new OAuthError('invalid_request', `${key} must be sent once`);
    }
    if (value !== undefined && typeof value !== 'string') {
      throw new OAuthError('invalid_request', `${key} must be a string`);
    }
  }
  return params;
}

/** Basic header (RFC 6749 §2.3.1, form-encoded parts) or body fields. */
function clientCredentials(
  authorization: string | undefined,
  body: ClientFields,
): ClientCredentials {
  if (authorization?.startsWith('Basic ')) {
    const decoded = Buffer.from(authorization.slice(6), 'base64').toString();
    const colon = decoded.indexOf(':');
    if (colon < 0) {
      throw new OAuthError(
        'invalid_client',
        'Malformed Basic credentials',
        HttpStatus.UNAUTHORIZED,
      );
    }
    try {
      return {
        method: 'basic',
        clientId: decodeURIComponent(decoded.slice(0, colon)),
        clientSecret: decodeURIComponent(decoded.slice(colon + 1)),
      };
    } catch {
      throw new OAuthError(
        'invalid_client',
        'Malformed Basic credentials',
        HttpStatus.UNAUTHORIZED,
      );
    }
  }
  return {
    method: body.client_secret ? 'post' : 'none',
    clientId: body.client_id,
    clientSecret: body.client_secret,
  };
}
