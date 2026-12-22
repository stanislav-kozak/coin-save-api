import {
  ArgumentsHost,
  Catch,
  ExceptionFilter,
  HttpException,
  HttpStatus,
  Logger,
} from '@nestjs/common';
import type { Response } from 'express';
import { ThrottlerException } from '@nestjs/throttler';

/**
 * An error of the OAuth protocol endpoints, answered the way RFC 6749
 * §5.2 and RFC 7591 §3.2.2 say ({ error, error_description }), not in
 * this API's own error format: OAuth clients parse these.
 */
export class OAuthError extends Error {
  constructor(
    readonly error: string,
    readonly description: string,
    readonly status: number = HttpStatus.BAD_REQUEST,
  ) {
    super(description);
  }
}

@Catch()
export class OAuthErrorFilter implements ExceptionFilter {
  private readonly logger = new Logger(OAuthErrorFilter.name);

  catch(exception: unknown, host: ArgumentsHost): void {
    const res = host.switchToHttp().getResponse<Response>();
    let status: number = HttpStatus.INTERNAL_SERVER_ERROR;
    let body = {
      error: 'server_error',
      error_description: 'Internal server error',
    };
    if (exception instanceof OAuthError) {
      status = exception.status;
      body = {
        error: exception.error,
        error_description: exception.description,
      };
    } else if (exception instanceof ThrottlerException) {
      status = HttpStatus.TOO_MANY_REQUESTS;
      body = { error: 'slow_down', error_description: 'Too many requests' };
    } else if (exception instanceof HttpException) {
      status = exception.getStatus();
      body = { error: 'invalid_request', error_description: exception.message };
    } else {
      this.logger.error(
        `OAuth endpoint failed: ${(exception as Error).message}`,
        (exception as Error).stack,
      );
    }
    if (status === Number(HttpStatus.UNAUTHORIZED)) {
      res.setHeader('WWW-Authenticate', 'Basic realm="oauth"');
    }
    res.setHeader('Cache-Control', 'no-store');
    res.status(status).json(body);
  }
}
