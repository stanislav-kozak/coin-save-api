import type { NestExpressApplication } from '@nestjs/platform-express';

/**
 * In production every request reaches the API through exactly one proxy,
 * Caddy (the api container publishes no port), which sets X-Forwarded-For
 * to the client's address. Trusting that one hop makes `req.ip` the
 * client's IP, so the throttler counts each client separately (without it
 * all users share Caddy's address and one 100/min budget) and sessions
 * record the real address. Trusting more hops would let clients spoof it.
 */
export const TRUSTED_PROXY_HOPS = 1;

export function trustProxy(app: NestExpressApplication): void {
  app.set('trust proxy', TRUSTED_PROXY_HOPS);
}
