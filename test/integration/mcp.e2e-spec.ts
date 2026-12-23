import { execSync } from 'child_process';
import type { AddressInfo } from 'net';
import { INestApplication, ValidationPipe } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import cookieParser from 'cookie-parser';
import request from 'supertest';
import {
  PostgreSqlContainer,
  StartedPostgreSqlContainer,
} from '@testcontainers/postgresql';
import {
  Client,
  StreamableHTTPClientTransport,
} from '@modelcontextprotocol/client';
import { AppModule } from '../../src/app.module';
import { AppExceptionFilter } from '../../src/common/filters/app-exception.filter';
import { MailService } from '../../src/mail/mail.service';
import { PrismaService } from '../../src/prisma/prisma.service';
import { createCookieAgent } from '../helpers/cookie-agent';
import { obtainOAuthTokens } from '../helpers/oauth';

const ISSUER = 'http://localhost:3001';

// A JSON-RPC answer, sent as plain JSON or as one SSE event.
function rpcResult(res: request.Response): Record<string, unknown> {
  const text = res.text;
  const json = res.headers['content-type']?.includes('text/event-stream')
    ? text
        .split('\n')
        .filter((line) => line.startsWith('data: '))
        .map((line) => line.slice(6))
        .join('')
    : text;
  return JSON.parse(json) as Record<string, unknown>;
}

describe('MCP server (integration)', () => {
  let container: StartedPostgreSqlContainer;
  let app: INestApplication;
  let prisma: PrismaService;
  let baseUrl: string;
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
    await app.listen(0, '127.0.0.1');
    const server = app.getHttpServer() as { address(): AddressInfo };
    const { port } = server.address();
    baseUrl = `http://127.0.0.1:${port}`;

    prisma = app.get(PrismaService);
  }, 60_000);

  afterAll(async () => {
    await app.close();
    await container.stop();
  });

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
      .send({ name: 'Home', locale: 'en' })
      .expect(201);
    return {
      agent,
      spaceId: space.body.id as string,
      currency: space.body.primaryCurrency as string,
    };
  }

  it('challenges requests without a valid token', async () => {
    const none = await request(app.getHttpServer())
      .post('/api/mcp')
      .send({ jsonrpc: '2.0', id: 1, method: 'tools/list' })
      .expect(401);
    expect(none.headers['www-authenticate']).toBe(
      `Bearer resource_metadata="${ISSUER}/.well-known/oauth-protected-resource/api/mcp", scope="coinsave"`,
    );
    const bad = await request(app.getHttpServer())
      .post('/api/mcp')
      .set('Authorization', 'Bearer csk_at_nope')
      .send({ jsonrpc: '2.0', id: 1, method: 'tools/list' })
      .expect(401);
    expect(bad.headers['www-authenticate']).toContain('error="invalid_token"');
    // Browser clients may read the challenge.
    expect(none.headers['access-control-expose-headers']).toContain(
      'WWW-Authenticate',
    );
  });

  it('serves 2025-era clients statelessly over plain JSON-RPC', async () => {
    const { agent, spaceId } = await signUp('mcp-legacy@example.com');
    const { accessToken } = await obtainOAuthTokens(app, agent, spaceId);
    const rpc = (body: Record<string, unknown>) =>
      request(app.getHttpServer())
        .post('/api/mcp')
        .set('Authorization', `Bearer ${accessToken}`)
        .set('Accept', 'application/json, text/event-stream')
        .set('MCP-Protocol-Version', '2025-11-25')
        .send({ jsonrpc: '2.0', id: 1, ...body })
        .expect(200);

    const init = rpcResult(
      await rpc({
        method: 'initialize',
        params: {
          protocolVersion: '2025-11-25',
          capabilities: {},
          clientInfo: { name: 'legacy-test', version: '1.0.0' },
        },
      }),
    );
    expect(init.result).toMatchObject({
      serverInfo: { name: 'coinsave' },
      capabilities: { tools: {} },
    });

    const list = rpcResult(await rpc({ method: 'tools/list' })) as {
      result: {
        tools: { name: string; annotations: Record<string, boolean> }[];
      };
    };
    const tools = Object.fromEntries(
      list.result.tools.map((t) => [t.name, t.annotations]),
    );
    expect(Object.keys(tools).sort()).toEqual([
      'add_expense',
      'add_income',
      'add_receipt',
      'category_hints',
      'create_category',
      'create_recurring_payment',
      'create_wallet',
      'delete_category',
      'get_space_overview',
      'rename_space',
      'set_category_archived',
      'set_category_limit',
      'set_space_currency',
      'set_wallet_balance',
    ]);
    expect(tools.get_space_overview).toMatchObject({ readOnlyHint: true });
    expect(tools.set_wallet_balance).toMatchObject({
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: true,
    });
    expect(tools.create_category).toMatchObject({ destructiveHint: false });
    expect(tools.delete_category).toMatchObject({ destructiveHint: true });

    const created = rpcResult(
      await rpc({
        method: 'tools/call',
        params: {
          name: 'create_category',
          arguments: { name: 'Books', monthlyLimit: 300 },
        },
      }),
    ) as { result: { structuredContent: { category: { id: string } } } };
    const categoryId = created.result.structuredContent.category.id;
    const row = await prisma.category.findUniqueOrThrow({
      where: { id: categoryId },
    });
    expect(row).toMatchObject({ spaceId, name: 'Books' });
    expect(row.monthlyLimit?.toString()).toBe('300');
  });

  it('serves the official client: tools run in the token space, errors come back to the model', async () => {
    const { agent, spaceId, currency } = await signUp('mcp-client@example.com');
    const wallet = await agent
      .post(`/api/spaces/${spaceId}/wallets`)
      .send({ name: 'Card', currency, initialBalance: 100 })
      .expect(201);
    const walletId = wallet.body.id as string;
    const { accessToken } = await obtainOAuthTokens(app, agent, spaceId);

    const client = new Client({ name: 'test-client', version: '1.0.0' });
    await client.connect(
      new StreamableHTTPClientTransport(new URL(`${baseUrl}/api/mcp`), {
        requestInit: { headers: { Authorization: `Bearer ${accessToken}` } },
      }),
    );
    try {
      const { tools } = await client.listTools();
      expect(tools).toHaveLength(14);

      const overview = await client.callTool({
        name: 'get_space_overview',
        arguments: {},
      });
      expect(overview.isError).toBeFalsy();
      expect(overview.structuredContent).toMatchObject({
        space: { name: 'Home', members: 1 },
        wallets: [{ id: walletId, name: 'Card', balance: '100' }],
      });

      // Over MCP the client confirms with the user, so this runs at once.
      const balance = await client.callTool({
        name: 'set_wallet_balance',
        arguments: { walletId, balance: 250 },
      });
      expect(balance.structuredContent).toMatchObject({
        wallet: { id: walletId, balance: '250' },
      });
      const card = await agent
        .get(`/api/spaces/${spaceId}/wallets/${walletId}`)
        .expect(200);
      expect(Number(card.body.balance)).toBe(250);

      // An expense is recorded at once; hints then count it by its note,
      // without giving the note, amount or date back.
      const spent = await client.callTool({
        name: 'add_expense',
        arguments: { walletId, amount: 42.5, note: 'Silpo groceries' },
      });
      expect(spent.isError).toBeFalsy();
      const hints = await client.callTool({
        name: 'category_hints',
        arguments: { text: 'silpo' },
      });
      expect(hints.structuredContent).toEqual({
        text: 'silpo',
        categories: [
          { categoryId: null, category: null, archived: false, count: 1 },
        ],
      });
      expect(JSON.stringify(hints.content)).not.toMatch(/42\.5|groceries/);

      const missing = await client.callTool({
        name: 'add_income',
        arguments: { walletId: 'nope', amount: 10 },
      });
      expect(missing.isError).toBe(true);
      expect(JSON.stringify(missing.content)).toContain('WALLET_NOT_FOUND');

      // Another space's wallet is out of reach of this token.
      const other = await signUp('mcp-other@example.com');
      const theirs = await other.agent
        .post(`/api/spaces/${other.spaceId}/wallets`)
        .send({ name: 'Theirs', currency: other.currency, initialBalance: 5 })
        .expect(201);
      const foreign = await client.callTool({
        name: 'set_wallet_balance',
        arguments: { walletId: theirs.body.id as string, balance: 0 },
      });
      expect(foreign.isError).toBe(true);
      expect(JSON.stringify(foreign.content)).toContain('WALLET_NOT_FOUND');
    } finally {
      await client.close();
    }

    // Disconnecting the app in settings cuts it off at once.
    const grants = await agent.get('/api/oauth/grants').expect(200);
    await agent
      .delete(`/api/oauth/grants/${grants.body[0].id as string}`)
      .expect(204);
    await request(app.getHttpServer())
      .post('/api/mcp')
      .set('Authorization', `Bearer ${accessToken}`)
      .send({ jsonrpc: '2.0', id: 1, method: 'tools/list' })
      .expect(401);
  });
  it('lets only an owner rename the space or change its currency', async () => {
    const owner = await signUp('mcp-owner@example.com');
    const member = await signUp('mcp-member@example.com');
    const memberUser = await prisma.user.findFirstOrThrow({
      where: { email: 'mcp-member@example.com' },
    });
    await prisma.membership.create({
      data: { userId: memberUser.id, spaceId: owner.spaceId, role: 'MEMBER' },
    });
    const target = owner.currency === 'PLN' ? 'CZK' : 'PLN';

    const connect = async (accessToken: string) => {
      const client = new Client({ name: 'test-client', version: '1.0.0' });
      await client.connect(
        new StreamableHTTPClientTransport(new URL(`${baseUrl}/api/mcp`), {
          requestInit: { headers: { Authorization: `Bearer ${accessToken}` } },
        }),
      );
      return client;
    };

    const asMember = await connect(
      (await obtainOAuthTokens(app, member.agent, owner.spaceId)).accessToken,
    );
    try {
      const overview = await asMember.callTool({
        name: 'get_space_overview',
        arguments: {},
      });
      expect(overview.structuredContent).toMatchObject({ yourRole: 'MEMBER' });
      for (const call of [
        { name: 'rename_space', arguments: { name: 'Mine now' } },
        { name: 'set_space_currency', arguments: { currency: target } },
      ]) {
        const refused = await asMember.callTool(call);
        expect(refused.isError).toBe(true);
        expect(JSON.stringify(refused.content)).toContain(
          'FORBIDDEN_NOT_OWNER',
        );
      }
    } finally {
      await asMember.close();
    }
    expect(
      await prisma.space.findUniqueOrThrow({ where: { id: owner.spaceId } }),
    ).toMatchObject({ name: 'Home', primaryCurrency: owner.currency });

    const asOwner = await connect(
      (await obtainOAuthTokens(app, owner.agent, owner.spaceId)).accessToken,
    );
    try {
      const renamed = await asOwner.callTool({
        name: 'rename_space',
        arguments: { name: 'Family budget' },
      });
      expect(renamed.structuredContent).toMatchObject({
        space: { name: 'Family budget' },
      });
      const same = await asOwner.callTool({
        name: 'set_space_currency',
        arguments: { currency: owner.currency },
      });
      expect(same.isError).toBe(true);
      const changed = await asOwner.callTool({
        name: 'set_space_currency',
        arguments: { currency: target },
      });
      expect(changed.structuredContent).toMatchObject({
        space: { primaryCurrency: target },
        reconvertedTransactions: 0,
      });
    } finally {
      await asOwner.close();
    }
    expect(
      await prisma.space.findUniqueOrThrow({ where: { id: owner.spaceId } }),
    ).toMatchObject({ name: 'Family budget', primaryCurrency: target });
  });
});
