import { createHash, randomBytes } from 'crypto';
import type { INestApplication } from '@nestjs/common';
import request from 'supertest';
import type { createCookieAgent } from './cookie-agent';

/**
 * Runs the whole OAuth flow (register → authorize → approve → token) for a
 * signed-in agent and one of its spaces; returns the tokens.
 */
export async function obtainOAuthTokens(
  app: INestApplication,
  agent: ReturnType<typeof createCookieAgent>,
  spaceId: string,
): Promise<{ accessToken: string; refreshToken: string; clientId: string }> {
  const http = () => request(app.getHttpServer());
  const redirectUri = 'http://127.0.0.1:33418/callback';
  const registered = await http()
    .post('/api/oauth/register')
    .send({
      client_name: 'Test client',
      redirect_uris: [redirectUri],
      token_endpoint_auth_method: 'none',
    })
    .expect(201);
  const clientId = registered.body.client_id as string;
  const verifier = randomBytes(32).toString('base64url');
  const authorize = await http()
    .get('/api/oauth/authorize')
    .query({
      response_type: 'code',
      client_id: clientId,
      redirect_uri: redirectUri,
      code_challenge: createHash('sha256').update(verifier).digest('base64url'),
      code_challenge_method: 'S256',
    })
    .expect(302);
  const requestId = new URL(authorize.headers.location).searchParams.get(
    'request',
  )!;
  const approved = await agent
    .post(`/api/oauth/requests/${requestId}/approve`)
    .send({ spaceId })
    .expect(200);
  const code = new URL(approved.body.redirectUrl as string).searchParams.get(
    'code',
  )!;
  const tokens = await http()
    .post('/api/oauth/token')
    .type('form')
    .send({
      grant_type: 'authorization_code',
      client_id: clientId,
      code,
      code_verifier: verifier,
      redirect_uri: redirectUri,
    })
    .expect(200);
  return {
    accessToken: tokens.body.access_token as string,
    refreshToken: tokens.body.refresh_token as string,
    clientId,
  };
}
