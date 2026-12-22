import { execSync } from 'child_process';
import { createHash, randomBytes } from 'crypto';
import { INestApplication, ValidationPipe } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import cookieParser from 'cookie-parser';
import request from 'supertest';
import {
  PostgreSqlContainer,
  StartedPostgreSqlContainer,
} from '@testcontainers/postgresql';
import { AppModule } from '../../src/app.module';
import { AppExceptionFilter } from '../../src/common/filters/app-exception.filter';
import { MailService } from '../../src/mail/mail.service';
import { OAuthService } from '../../src/oauth/oauth.service';
import { createCookieAgent } from '../helpers/cookie-agent';

const ISSUER = 'http://localhost:3001';
const RESOURCE = `${ISSUER}/api/mcp`;

function pkce() {
  const verifier = randomBytes(32).toString('base64url');
  const challenge = createHash('sha256').update(verifier).digest('base64url');
  return { verifier, challenge };
}

describe('OAuth authorization server (integration)', () => {
  let container: StartedPostgreSqlContainer;
  let app: INestApplication;
  let oauth: OAuthService;
  const capturedEmails: { to: string; vars: Record<string, string> }[] = [];

  beforeAll(async () => {
    container = await new PostgreSqlContainer('postgres:17-alpine')
      .withDatabase('coinsave_test')
      .withUsername('postgres')
      .withPassword('postgres')
      .start();

    process.env.DATABASE_URL = container.getConnectionUri();
    process.env.JWT_ACCESS_SECRET = 'test-access-secret';
    process.env.JWT_REFRESH_SECRET = 'test-refresh-secret';
    process.env.FRONTEND_URL = ISSUER;
    process.env.RESEND_API_KEY = 'unused-in-tests';
    process.env.GOOGLE_CLIENT_ID = 'unused-in-tests';
    process.env.GOOGLE_CLIENT_SECRET = 'unused-in-tests';

    execSync('npx prisma migrate deploy', {
      env: process.env,
      stdio: 'inherit',
    });

    const moduleRef = await Test.createTestingModule({ imports: [AppModule] })
      .overrideProvider(MailService)
      .useValue({
        send: (
          to: string,
          _locale: string,
          _template: string,
          vars: Record<string, string>,
        ): Promise<void> => {
          capturedEmails.push({ to, vars });
          return Promise.resolve();
        },
      })
      .compile();

    app = moduleRef.createNestApplication();
    app.setGlobalPrefix('api');
    app.use(cookieParser());
    app.useGlobalPipes(
      new ValidationPipe({ whitelist: true, transform: true }),
    );
    app.useGlobalFilters(new AppExceptionFilter());
    await app.init();

    oauth = app.get(OAuthService);
  }, 60_000);

  afterAll(async () => {
    await app.close();
    await container.stop();
  });

  const http = () => request(app.getHttpServer());

  async function signUp(email: string) {
    const agent = createCookieAgent(app);
    const password = 'super-secret-1';
    await agent.post('/api/auth/signup').send({ email, password }).expect(201);
    const verifyToken = new URL(
      capturedEmails.find((e) => e.to === email)!.vars.verifyUrl,
    ).searchParams.get('token');
    await agent
      .post('/api/auth/verify-email')
      .send({ token: verifyToken })
      .expect(200);
    await agent.post('/api/auth/login').send({ email, password }).expect(200);
    const space = await agent
      .post('/api/spaces')
      .send({ name: `${email} space` })
      .expect(201);
    return { agent, spaceId: space.body.id as string };
  }

  async function register(body: Record<string, unknown>) {
    const res = await http().post('/api/oauth/register').send(body).expect(201);
    return res.body as {
      client_id: string;
      client_secret?: string;
      redirect_uris: string[];
    };
  }

  /** /authorize → consent page → approve; returns the code. */
  async function authorizeAndApprove(
    agent: ReturnType<typeof createCookieAgent>,
    spaceId: string,
    clientId: string,
    redirectUri: string,
    challenge: string,
  ) {
    const authorize = await http()
      .get('/api/oauth/authorize')
      .query({
        response_type: 'code',
        client_id: clientId,
        redirect_uri: redirectUri,
        code_challenge: challenge,
        code_challenge_method: 'S256',
        state: 'st-1',
        scope: 'coinsave',
        resource: RESOURCE,
      })
      .expect(302);
    const consent = new URL(authorize.headers.location);
    expect(`${consent.origin}${consent.pathname}`).toBe(
      `${ISSUER}/oauth/consent`,
    );
    const requestId = consent.searchParams.get('request')!;
    const approved = await agent
      .post(`/api/oauth/requests/${requestId}/approve`)
      .send({ spaceId })
      .expect(200);
    const back = new URL(approved.body.redirectUrl as string);
    expect(back.searchParams.get('state')).toBe('st-1');
    expect(back.searchParams.get('iss')).toBe(ISSUER);
    return { code: back.searchParams.get('code')!, back, requestId };
  }

  it('publishes metadata and lets browser clients call it', async () => {
    const as = await http()
      .get('/api/.well-known/oauth-authorization-server')
      .expect(200);
    expect(as.body).toMatchObject({
      issuer: ISSUER,
      authorization_endpoint: `${ISSUER}/api/oauth/authorize`,
      token_endpoint: `${ISSUER}/api/oauth/token`,
      registration_endpoint: `${ISSUER}/api/oauth/register`,
      code_challenge_methods_supported: ['S256'],
    });
    expect(as.headers['access-control-allow-origin']).toBe('*');

    for (const path of [
      '/api/.well-known/oauth-protected-resource',
      '/api/.well-known/oauth-protected-resource/api/mcp',
    ]) {
      const prm = await http().get(path).expect(200);
      expect(prm.body).toMatchObject({
        resource: RESOURCE,
        authorization_servers: [ISSUER],
      });
    }

    const preflight = await http()
      .options('/api/oauth/token')
      .set('Origin', 'http://localhost:6274')
      .set('Access-Control-Request-Method', 'POST')
      .expect(204);
    expect(preflight.headers['access-control-allow-origin']).toBe('*');
    // The app's own endpoints get no such header.
    const own = await http().get('/api/health');
    expect(own.headers['access-control-allow-origin']).toBeUndefined();
  });

  it('runs the code flow with PKCE, rotates refresh tokens and detects reuse', async () => {
    const { agent, spaceId } = await signUp('oauth-owner@example.com');
    const stranger = await signUp('oauth-stranger@example.com');

    for (const redirect_uris of [
      ['http://evil.example.com/cb'],
      ['https://app.example.com/cb#x'],
      [],
    ]) {
      const bad = await http()
        .post('/api/oauth/register')
        .send({ redirect_uris })
        .expect(400);
      expect(bad.body.error).toBe('invalid_redirect_uri');
    }
    const client = await register({
      client_name: 'Claude Code',
      redirect_uris: ['http://127.0.0.1:33418/callback'],
      token_endpoint_auth_method: 'none',
    });
    expect(client.client_secret).toBeUndefined();
    const { verifier, challenge } = pkce();

    // Shown to the user, not redirected: unknown client or redirect URI.
    const unknown = await http()
      .get('/api/oauth/authorize')
      .query({ client_id: 'nope', response_type: 'code' })
      .expect(400);
    expect(unknown.body.error).toBe('invalid_client');
    await http()
      .get('/api/oauth/authorize')
      .query({
        client_id: client.client_id,
        redirect_uri: 'https://evil.example.com/cb',
        response_type: 'code',
      })
      .expect(400);
    // Known redirect: the error goes back to the client.
    const noPkce = await http()
      .get('/api/oauth/authorize')
      .query({
        client_id: client.client_id,
        redirect_uri: 'http://127.0.0.1:33418/callback',
        response_type: 'code',
        state: 'abc',
      })
      .expect(302);
    const noPkceUrl = new URL(noPkce.headers.location);
    expect(noPkceUrl.searchParams.get('error')).toBe('invalid_request');
    expect(noPkceUrl.searchParams.get('state')).toBe('abc');

    // A loopback redirect may use another port than registered.
    const redirectUri = 'http://127.0.0.1:50123/callback';
    const authorize = await http()
      .get('/api/oauth/authorize')
      .query({
        response_type: 'code',
        client_id: client.client_id,
        redirect_uri: redirectUri,
        code_challenge: challenge,
        code_challenge_method: 'S256',
        state: 'st-1',
      })
      .expect(302);
    const requestId = new URL(authorize.headers.location).searchParams.get(
      'request',
    )!;

    await http().get(`/api/oauth/requests/${requestId}`).expect(401);
    const consent = await agent
      .get(`/api/oauth/requests/${requestId}`)
      .expect(200);
    expect(consent.body).toMatchObject({
      clientName: 'Claude Code',
      redirectHost: '127.0.0.1:50123',
      isLocalhost: true,
      scope: 'coinsave',
      spaces: [{ id: spaceId, role: 'OWNER' }],
    });
    const notMine = await agent
      .post(`/api/oauth/requests/${requestId}/approve`)
      .send({ spaceId: stranger.spaceId })
      .expect(403);
    expect(notMine.body.code).toBe('FORBIDDEN_NOT_MEMBER');
    const approved = await agent
      .post(`/api/oauth/requests/${requestId}/approve`)
      .send({ spaceId })
      .expect(200);
    const back = new URL(approved.body.redirectUrl as string);
    expect(`${back.origin}${back.pathname}`).toBe(redirectUri);
    const code = back.searchParams.get('code')!;
    const twice = await agent
      .post(`/api/oauth/requests/${requestId}/approve`)
      .send({ spaceId })
      .expect(404);
    expect(twice.body.code).toBe('OAUTH_REQUEST_NOT_FOUND');

    const exchange = (fields: Record<string, string>) =>
      http()
        .post('/api/oauth/token')
        .type('form')
        .send({
          grant_type: 'authorization_code',
          client_id: client.client_id,
          redirect_uri: redirectUri,
          resource: RESOURCE,
          ...fields,
        });
    const wrongVerifier = await exchange({
      code,
      code_verifier: pkce().verifier,
    }).expect(400);
    expect(wrongVerifier.body.error).toBe('invalid_grant');
    const wrongResource = await exchange({
      code,
      code_verifier: verifier,
      resource: 'https://other.example.com/mcp',
    }).expect(400);
    expect(wrongResource.body.error).toBe('invalid_target');

    const tokens = await exchange({ code, code_verifier: verifier }).expect(
      200,
    );
    expect(tokens.headers['cache-control']).toBe('no-store');
    expect(tokens.body).toMatchObject({
      token_type: 'Bearer',
      expires_in: 3600,
      scope: 'coinsave',
    });
    const access = tokens.body.access_token as string;
    expect(await oauth.verifyAccessToken(access)).toMatchObject({
      spaceId,
      clientId: client.client_id,
    });
    expect(await oauth.verifyAccessToken('csk_at_nope')).toBeNull();

    const refresh = (refreshToken: string) =>
      http().post('/api/oauth/token').type('form').send({
        grant_type: 'refresh_token',
        client_id: client.client_id,
        refresh_token: refreshToken,
      });
    const rotated = await refresh(tokens.body.refresh_token as string).expect(
      200,
    );
    expect(rotated.body.refresh_token).not.toBe(tokens.body.refresh_token);
    const newAccess = rotated.body.access_token as string;
    expect(await oauth.verifyAccessToken(newAccess)).not.toBeNull();

    // The old refresh token again: someone copied it, end the grant.
    const reused = await refresh(tokens.body.refresh_token as string).expect(
      400,
    );
    expect(reused.body.error).toBe('invalid_grant');
    expect(await oauth.verifyAccessToken(newAccess)).toBeNull();
    await refresh(rotated.body.refresh_token as string).expect(400);

    // A replayed code ends its grant too.
    const second = pkce();
    const flow = await authorizeAndApprove(
      agent,
      spaceId,
      client.client_id,
      redirectUri,
      second.challenge,
    );
    const ok = await exchange({
      code: flow.code,
      code_verifier: second.verifier,
    }).expect(200);
    const replay = await exchange({
      code: flow.code,
      code_verifier: second.verifier,
    }).expect(400);
    expect(replay.body.error).toBe('invalid_grant');
    expect(
      await oauth.verifyAccessToken(ok.body.access_token as string),
    ).toBeNull();

    const unsupported = await http()
      .post('/api/oauth/token')
      .type('form')
      .send({ grant_type: 'password', client_id: client.client_id })
      .expect(400);
    expect(unsupported.body.error).toBe('unsupported_grant_type');
  });

  it('authenticates confidential clients, revokes and disconnects', async () => {
    const { agent, spaceId } = await signUp('oauth-apps@example.com');
    const client = await register({
      client_name: 'Web app',
      redirect_uris: ['https://claude.example.com/api/callback'],
      token_endpoint_auth_method: 'client_secret_basic',
    });
    expect(client.client_secret).toMatch(/^csk_secret_/);
    const redirectUri = client.redirect_uris[0];
    const basic = `Basic ${Buffer.from(`${client.client_id}:${client.client_secret}`).toString('base64')}`;

    const { verifier, challenge } = pkce();
    const flow = await authorizeAndApprove(
      agent,
      spaceId,
      client.client_id,
      redirectUri,
      challenge,
    );
    const body = {
      grant_type: 'authorization_code',
      code: flow.code,
      code_verifier: verifier,
      redirect_uri: redirectUri,
    };
    const noSecret = await http()
      .post('/api/oauth/token')
      .type('form')
      .send({ ...body, client_id: client.client_id })
      .expect(401);
    expect(noSecret.body.error).toBe('invalid_client');
    const tokens = await http()
      .post('/api/oauth/token')
      .set('Authorization', basic)
      .type('form')
      .send(body)
      .expect(200);

    // Revoking the refresh token logs the client out of the grant.
    await http()
      .post('/api/oauth/revoke')
      .set('Authorization', basic)
      .type('form')
      .send({ token: tokens.body.refresh_token as string })
      .expect(200);
    expect(
      await oauth.verifyAccessToken(tokens.body.access_token as string),
    ).toBeNull();
    // Unknown tokens are no error (RFC 7009).
    await http()
      .post('/api/oauth/revoke')
      .set('Authorization', basic)
      .type('form')
      .send({ token: 'whatever' })
      .expect(200);

    // Connected apps: listed, disconnected from settings.
    const again = pkce();
    const second = await authorizeAndApprove(
      agent,
      spaceId,
      client.client_id,
      redirectUri,
      again.challenge,
    );
    const live = await http()
      .post('/api/oauth/token')
      .set('Authorization', basic)
      .type('form')
      .send({ ...body, code: second.code, code_verifier: again.verifier })
      .expect(200);
    const grants = await agent.get('/api/oauth/grants').expect(200);
    expect(grants.body).toHaveLength(1);
    expect(grants.body[0]).toMatchObject({
      clientName: 'Web app',
      spaceId,
      scope: 'coinsave',
    });
    await agent
      .delete(`/api/oauth/grants/${grants.body[0].id as string}`)
      .expect(204);
    expect(
      await oauth.verifyAccessToken(live.body.access_token as string),
    ).toBeNull();
    expect((await agent.get('/api/oauth/grants').expect(200)).body).toEqual([]);
    const gone = await agent
      .delete(`/api/oauth/grants/${grants.body[0].id as string}`)
      .expect(404);
    expect(gone.body.code).toBe('OAUTH_GRANT_NOT_FOUND');

    // Denying sends the user back with access_denied.
    const authorize = await http()
      .get('/api/oauth/authorize')
      .query({
        response_type: 'code',
        client_id: client.client_id,
        code_challenge: challenge,
        code_challenge_method: 'S256',
        state: 'no-thanks',
      })
      .expect(302);
    const requestId = new URL(authorize.headers.location).searchParams.get(
      'request',
    )!;
    const denied = await agent
      .post(`/api/oauth/requests/${requestId}/deny`)
      .expect(200);
    const deniedUrl = new URL(denied.body.redirectUrl as string);
    expect(deniedUrl.searchParams.get('error')).toBe('access_denied');
    expect(deniedUrl.searchParams.get('state')).toBe('no-thanks');
  });
});
