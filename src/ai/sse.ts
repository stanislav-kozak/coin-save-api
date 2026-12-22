import { HttpException, HttpStatus, type Logger } from '@nestjs/common';
import type { Request, Response } from 'express';
import { ErrorResponseDto } from '../common/dto/error-response.dto';
import { GENERIC_ERROR_CODES } from '../common/constants/error-codes';
import { toCompletionResponse } from './ai.controller';
import type { AiGenerateResult } from './ai.service';

export type SseSend = (event: string, data: unknown) => void;

/**
 * Runs a streamed answer as server-sent events: whatever run() sends, then
 * `done` with the completion, or `error` (ErrorResponseDto) if it throws.
 * Closing the connection aborts the model call.
 */
export async function streamSse(
  req: Request,
  res: Response,
  logger: Logger,
  run: (send: SseSend, abortSignal: AbortSignal) => Promise<AiGenerateResult>,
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
  const send: SseSend = (event, data) => {
    if (!res.writableEnded) {
      res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
    }
  };

  try {
    const result = await run(send, abort.signal);
    send('done', toCompletionResponse(result));
  } catch (error) {
    send('error', toErrorBody(error));
    if (!(error instanceof HttpException)) {
      logger.error(
        `AI stream failed: ${(error as Error).message}`,
        (error as Error).stack,
      );
    }
  } finally {
    res.end();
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
