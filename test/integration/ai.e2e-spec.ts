import { execSync } from 'child_process';
import { randomBytes } from 'crypto';
import { INestApplication, ValidationPipe } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import cookieParser from 'cookie-parser';
import type { MockLanguageModelV4 } from 'ai/test';
import {
  PostgreSqlContainer,
  StartedPostgreSqlContainer,
} from '@testcontainers/postgresql';
import { AppModule } from '../../src/app.module';
import { AppExceptionFilter } from '../../src/common/filters/app-exception.filter';
import { MailService } from '../../src/mail/mail.service';
import { PrismaService } from '../../src/prisma/prisma.service';
import {
  AiModelFactory,
  ModelCredentials,
} from '../../src/ai/ai-model.factory';
import { createCookieAgent } from '../helpers/cookie-agent';
import {
  mockModelAnswering,
  mockModelFailing,
  promptText,
} from '../helpers/ai-model-mock';

describe('AI (integration)', () => {
  let container: StartedPostgreSqlContainer;
  let app: INestApplication;
  let prisma: PrismaService;
  const capturedEmails: { to: string; vars: Record<string, string> }[] = [];
  // What the next model call answers with, and the credentials it got.
  let nextModel: MockLanguageModelV4;
  const modelCalls: ModelCredentials[] = [];

  beforeAll(async () => {
    container = await new PostgreSqlContainer('postgres:17-alpine')
      .withDatabase('coinsave_test')
      .withUsername('postgres')
      .withPassword('postgres')
      .start();

    process.env.DATABASE_URL = container.getConnectionUri();
    process.env.JWT_ACCESS_SECRET = 'test-access-secret';
    process.env.JWT_REFRESH_SECRET = 'test-refresh-secret';
    process.env.FRONTEND_URL = 'http://localhost:3001';
    process.env.RESEND_API_KEY = 'unused-in-tests';
    process.env.GOOGLE_CLIENT_ID = 'unused-in-tests';
    process.env.GOOGLE_CLIENT_SECRET = 'unused-in-tests';
    process.env.AI_KEYS_ENCRYPTION_KEY = randomBytes(32).toString('base64');
    process.env.OLLAMA_BASE_URL = 'http://ollama.test:11434';
    process.env.OLLAMA_MODEL = 'gemma3:1b';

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
      .overrideProvider(AiModelFactory)
      .useValue({
        create: (credentials: ModelCredentials) => {
          modelCalls.push(credentials);
          return nextModel;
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

    prisma = app.get(PrismaService);
  }, 60_000);

  afterAll(async () => {
    await app.close();
    await container.stop();
  });

  async function signUp(email: string, locale?: 'uk' | 'en') {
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
    const login = await agent
      .post('/api/auth/login')
      .send({ email, password })
      .expect(200);
    if (locale) await agent.patch('/api/users/me').send({ locale }).expect(200);
    return { agent, userId: login.body.user.id as string };
  }

  it('stores a key encrypted, answers with it and records every call', async () => {
    const { agent, userId } = await signUp('owner@example.com', 'uk');

    // Without keys only the server's local model is available.
    const before = await agent.get('/api/ai/providers').expect(200);
    expect(
      (before.body as { provider: string; available: boolean }[]).map((p) => [
        p.provider,
        p.available,
      ]),
    ).toEqual([
      ['ANTHROPIC', false],
      ['OPENAI', false],
      ['GOOGLE', false],
      ['OLLAMA', true],
    ]);

    // OLLAMA takes no key.
    const invalid = await agent
      .put('/api/ai/providers/OLLAMA/key')
      .send({ apiKey: 'sk-ant-whatever' })
      .expect(400);
    expect(invalid.body.code).toBe('VALIDATION_ERROR');

    const apiKey = 'sk-ant-test-key-WXYZ';
    const saved = await agent
      .put('/api/ai/providers/ANTHROPIC/key')
      .send({ apiKey })
      .expect(200);
    expect(saved.body).toMatchObject({
      provider: 'ANTHROPIC',
      requiresKey: true,
      available: true,
      keyHint: 'WXYZ',
      model: 'claude-haiku-5-5',
    });
    expect(
      (saved.body.models as { id: string; isDefault: boolean }[]).map((m) => [
        m.id,
        m.isDefault,
      ]),
    ).toEqual([
      ['claude-haiku-5-5', true],
      ['claude-sonnet-5-5', false],
      ['claude-opus-5-5', false],
    ]);

    // Another model without sending the key again, then back to the default.
    const switched = await agent
      .patch('/api/ai/providers/ANTHROPIC')
      .send({ model: 'claude-sonnet-5-5' })
      .expect(200);
    expect(switched.body).toMatchObject({
      model: 'claude-sonnet-5-5',
      keyHint: 'WXYZ',
    });
    await agent
      .patch('/api/ai/providers/ANTHROPIC')
      .send({ model: null })
      .expect(200);
    const noModel = await agent
      .patch('/api/ai/providers/ANTHROPIC')
      .send({})
      .expect(400);
    expect(noModel.body.code).toBe('VALIDATION_ERROR');
    await agent
      .patch('/api/ai/providers/OLLAMA')
      .send({ model: null })
      .expect(400);
    const noKeyPatch = await agent
      .patch('/api/ai/providers/OPENAI')
      .send({ model: 'gpt-6.1-terra' })
      .expect(404);
    expect(noKeyPatch.body.code).toBe('AI_PROVIDER_KEY_NOT_FOUND');
    const row = await prisma.aiProviderKey.findFirstOrThrow({
      where: { userId },
    });
    expect(row.encryptedKey).not.toContain(apiKey);
    const listed = await agent.get('/api/ai/providers').expect(200);
    expect(JSON.stringify(listed.body)).not.toContain('sk-ant');

    // A provider without a key is refused before any model call.
    const noKey = await agent
      .post('/api/ai/test')
      .send({ provider: 'OPENAI' })
      .expect(400);
    expect(noKey.body.code).toBe('AI_PROVIDER_NOT_CONFIGURED');

    // The test call goes to the saved key, decrypted.
    nextModel = mockModelAnswering('OK', { input: 1_000, output: 200 });
    const test = await agent.post('/api/ai/test').send({}).expect(200);
    expect(test.body).toMatchObject({
      text: 'OK',
      provider: 'ANTHROPIC',
      model: 'claude-haiku-5-5',
      inputTokens: 1_000,
      outputTokens: 200,
      costUsd: '0.0002',
    });
    expect(modelCalls.at(-1)).toEqual({
      provider: 'ANTHROPIC',
      model: 'claude-haiku-5-5',
      apiKey,
    });

    // A model the provider does not have (e.g. retired).
    nextModel = mockModelFailing(404, {
      error: { message: 'The model does not exist', code: 'model_not_found' },
    });
    const missing = await agent.post('/api/ai/test').send({}).expect(400);
    expect(missing.body).toMatchObject({
      code: 'AI_MODEL_NOT_FOUND',
      details: {
        provider: 'ANTHROPIC',
        model: 'claude-haiku-5-5',
        providerCode: 'model_not_found',
      },
    });

    // A key the provider rejects.
    nextModel = mockModelFailing(401);
    const rejected = await agent.post('/api/ai/test').send({}).expect(400);
    expect(rejected.body.code).toBe('AI_INVALID_API_KEY');

    const requests = await prisma.aiRequest.findMany({
      where: { userId },
      orderBy: { createdAt: 'asc' },
    });
    expect(
      requests.map((r) => [
        r.feature,
        r.status,
        r.errorCode,
        r.costUsd?.toString(),
      ]),
    ).toEqual([
      ['test', 'SUCCESS', null, '0.0002'],
      ['test', 'ERROR', 'AI_MODEL_NOT_FOUND', undefined],
      ['test', 'ERROR', 'AI_INVALID_API_KEY', undefined],
    ]);

    // Without the key, calls fall back to the free local model.
    await agent.delete('/api/ai/providers/ANTHROPIC/key').expect(204);
    const gone = await agent
      .delete('/api/ai/providers/ANTHROPIC/key')
      .expect(404);
    expect(gone.body.code).toBe('AI_PROVIDER_KEY_NOT_FOUND');

    nextModel = mockModelAnswering('OK');
    const local = await agent.post('/api/ai/test').send({}).expect(200);
    expect(local.body).toMatchObject({
      provider: 'OLLAMA',
      model: 'gemma3:1b',
      costUsd: '0',
    });
  });

  it("comments a space's spending from aggregates only, for members only", async () => {
    const { agent, userId } = await signUp('family@example.com', 'uk');
    const space = await agent
      .post('/api/spaces')
      .send({ name: 'Family' })
      .expect(201);
    const spaceId = space.body.id as string;
    const wallet = await agent
      .post(`/api/spaces/${spaceId}/wallets`)
      .send({ name: 'Cash', currency: 'EUR', initialBalance: 1000 })
      .expect(201);
    const category = await prisma.category.create({
      data: { spaceId, name: 'Groceries', monthlyLimit: 100 },
    });
    await prisma.expense.create({
      data: {
        spaceId,
        walletId: wallet.body.id as string,
        categoryId: category.id,
        amount: 120,
        walletCurrency: 'EUR',
        amountInPrimary: 120,
        fxRate: 1,
        note: 'Private note about the pharmacy',
        occurredAt: new Date('2026-12-10T12:00:00Z'),
        createdById: userId,
      },
    });

    nextModel = mockModelAnswering('- Продукти перевищили ліміт на 20%');
    const res = await agent
      .post(`/api/spaces/${spaceId}/ai/insights`)
      .send({ from: '2026-12-01', to: '2026-12-31', tz: 'Europe/Kyiv' })
      .expect(200);

    expect(res.body).toMatchObject({
      text: '- Продукти перевищили ліміт на 20%',
      provider: 'OLLAMA',
    });
    const prompt = promptText(nextModel);
    expect(prompt).toContain('Answer in Ukrainian');
    expect(prompt).toContain('Groceries');
    expect(prompt).toContain('120');
    expect(prompt).not.toContain('pharmacy');
    expect(prompt).not.toContain('family@example.com');

    const row = await prisma.aiRequest.findFirstOrThrow({
      where: { userId, feature: 'insights' },
    });
    expect(row.spaceId).toBe(spaceId);

    const { agent: outsider } = await signUp('outsider@example.com');
    const forbidden = await outsider
      .post(`/api/spaces/${spaceId}/ai/insights`)
      .send({ from: '2026-12-01', to: '2026-12-31' })
      .expect(403);
    expect(forbidden.body.code).toBe('FORBIDDEN_NOT_MEMBER');
  });
});
