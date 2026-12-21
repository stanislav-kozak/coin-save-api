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
import type request from 'supertest';
import {
  mockModelStreamFailing,
  mockModelStreaming,
  streamPromptText,
} from '../helpers/ai-model-mock';

interface SseEvent {
  event: string;
  data: Record<string, unknown>;
}

// Reads a server-sent-events body into its events.
function readEvents(test: request.Test): Promise<SseEvent[]> {
  return new Promise((resolve, reject) => {
    void test
      .buffer(true)
      .parse((res, done) => {
        let body = '';
        res.setEncoding('utf8');
        res.on('data', (chunk: string) => (body += chunk));
        res.on('end', () => done(null, body));
      })
      .then((res) => {
        expect(res.status).toBe(200);
        expect(res.headers['content-type']).toContain('text/event-stream');
        const events = (res.body as string)
          .split('\n\n')
          .filter(Boolean)
          .map((block) => {
            const [eventLine, dataLine] = block.split('\n');
            return {
              event: eventLine.replace('event: ', ''),
              data: JSON.parse(dataLine.replace('data: ', '')) as Record<
                string,
                unknown
              >,
            };
          });
        resolve(events);
      }, reject);
  });
}

describe('AI advisor (integration)', () => {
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

  it('analyses a period as a stream, proposes changes and applies them', async () => {
    const { agent } = await signUp('advisor@example.com');
    const space = await agent
      .post('/api/spaces')
      .send({ name: 'Home', locale: 'en' })
      .expect(201);
    const spaceId = space.body.id as string;
    await agent
      .patch(`/api/spaces/${spaceId}`)
      .send({ country: 'UA' })
      .expect(200);
    await agent
      .put('/api/ai/providers/ANTHROPIC/key')
      .send({ apiKey: 'sk-ant-test-key-WXYZ' })
      .expect(200);
    const categories = (
      await agent.get(`/api/spaces/${spaceId}/categories`).expect(200)
    ).body as { id: string; name: string; monthlyLimit: string | null }[];
    const base = `/api/spaces/${spaceId}/ai/conversations`;

    // A bad period fails before the stream, as a plain JSON error.
    const invalid = await agent
      .post(base)
      .send({ from: 'yesterday', to: '2026-12-31' })
      .expect(400);
    expect(invalid.body.code).toBe('VALIDATION_ERROR');

    nextModel = mockModelStreaming([
      {
        text: ['- Spending ', 'is fine.'],
        toolCalls: [
          {
            name: 'suggest_limit',
            input: { category: 'c1', monthlyLimit: 449.6, reason: 'Average' },
          },
          {
            name: 'suggest_split',
            input: {
              category: 'c2',
              into: [
                { name: 'Cafe', monthlyLimit: 100 },
                { name: 'Delivery', monthlyLimit: null },
              ],
              reason: 'Mixed',
            },
          },
          // An unknown category is refused, the model is told why.
          {
            name: 'suggest_limit',
            input: { category: 'c99', monthlyLimit: 10, reason: 'x' },
          },
        ],
        usage: { input: 1000, output: 100 },
      },
      { text: ['\n- Apply the buttons.'], usage: { input: 1200, output: 20 } },
    ]);
    const events = await readEvents(
      agent.post(base).send({ from: '2026-12-01', to: '2026-12-31' }),
    );
    const firstModel = nextModel;

    expect(events[0].event).toBe('start');
    expect(events.at(-1)!.event).toBe('done');
    const conversationId = events[0].data.conversationId as string;
    const text = events
      .filter((e) => e.event === 'text')
      .map((e) => e.data.delta)
      .join('');
    expect(text).toBe('- Spending is fine.\n- Apply the buttons.');
    const actions = events
      .filter((e) => e.event === 'action')
      .map((e) => e.data);
    expect(actions).toHaveLength(2);
    expect(actions[0]).toMatchObject({
      type: 'SET_LIMIT',
      status: 'PENDING',
      categoryId: categories[0].id,
      categoryName: categories[0].name,
      monthlyLimit: '450',
      currency: 'EUR',
      categories: [],
    });
    expect(actions[1]).toMatchObject({
      type: 'SPLIT_CATEGORY',
      categoryId: categories[1].id,
      monthlyLimit: null,
      categories: [
        { name: 'Cafe', monthlyLimit: '100' },
        { name: 'Delivery', monthlyLimit: null },
      ],
    });
    // Both steps' tokens are counted.
    expect(events.at(-1)!.data).toMatchObject({
      provider: 'ANTHROPIC',
      inputTokens: 2200,
      outputTokens: 120,
    });

    // The model got the space context: aggregates, country, members.
    const prompt = streamPromptText(firstModel);
    expect(prompt).toContain('\\"country\\":\\"UA\\"');
    expect(prompt).toContain('\\"members\\":1');
    expect(prompt).toContain('Answer in English.');
    expect(streamPromptText(firstModel, 1)).toContain(
      'Unknown category ref c99',
    );

    const saved = await agent.get(`${base}/${conversationId}`).expect(200);
    expect(saved.body).toMatchObject({
      id: conversationId,
      periodFrom: '2026-12-01',
      periodTo: '2026-12-31',
    });
    expect(saved.body.messages).toHaveLength(1);
    expect(saved.body.messages[0]).toMatchObject({
      role: 'ASSISTANT',
      content: '- Spending is fine.\n- Apply the buttons.',
    });
    expect(saved.body.messages[0].actions).toHaveLength(2);

    // Apply the new limit; a second click changes nothing.
    const limitAction = actions[0].id as string;
    const applied = await agent
      .post(`${base}/${conversationId}/actions/${limitAction}/apply`)
      .expect(200);
    expect(applied.body.status).toBe('APPLIED');
    const again = await agent
      .post(`${base}/${conversationId}/actions/${limitAction}/apply`)
      .expect(409);
    expect(again.body.code).toBe('AI_ACTION_ALREADY_APPLIED');
    const limited = await agent
      .get(`/api/spaces/${spaceId}/categories/${categories[0].id}`)
      .expect(200);
    expect(Number(limited.body.monthlyLimit)).toBe(450);

    // Apply the split: new categories, the old one stays.
    await agent
      .post(
        `${base}/${conversationId}/actions/${actions[1].id as string}/apply`,
      )
      .expect(200);
    const after = (
      await agent.get(`/api/spaces/${spaceId}/categories`).expect(200)
    ).body as { name: string; monthlyLimit: string | null }[];
    expect(after.map((c) => c.name)).toEqual(
      expect.arrayContaining([categories[1].name, 'Cafe', 'Delivery']),
    );
    expect(Number(after.find((c) => c.name === 'Cafe')!.monthlyLimit)).toBe(
      100,
    );

    // A follow-up sees the history, including what the user applied.
    nextModel = mockModelStreaming([{ text: ['Because of the average.'] }]);
    const followUp = await readEvents(
      agent
        .post(`${base}/${conversationId}/messages`)
        .send({ content: 'Why this limit?' }),
    );
    expect(followUp.at(-1)!.event).toBe('done');
    const followUpPrompt = streamPromptText(nextModel);
    expect(followUpPrompt).toContain('Why this limit?');
    expect(followUpPrompt).toContain('applied by the user');
    const chat = await agent.get(`${base}/${conversationId}`).expect(200);
    expect(
      (chat.body.messages as { role: string; content: string }[]).map((m) => [
        m.role,
        m.content,
      ]),
    ).toEqual([
      ['ASSISTANT', '- Spending is fine.\n- Apply the buttons.'],
      ['USER', 'Why this limit?'],
      ['ASSISTANT', 'Because of the average.'],
    ]);

    // A provider error ends the stream with an error event; nothing saved.
    nextModel = mockModelStreamFailing(401);
    const failed = await readEvents(
      agent.post(base).send({ from: '2026-12-01', to: '2026-12-31' }),
    );
    expect(failed.at(-1)).toMatchObject({
      event: 'error',
      data: { statusCode: 400, code: 'AI_INVALID_API_KEY' },
    });
    const list = await agent.get(base).expect(200);
    expect(list.body).toHaveLength(1);
    expect(list.body[0]).toMatchObject({
      id: conversationId,
      preview: '- Spending is fine.\n- Apply the buttons.',
    });

    // Every model call is in the usage log, without text.
    const requests = await prisma.aiRequest.findMany({
      where: { feature: 'advisor' },
      orderBy: { createdAt: 'asc' },
    });
    expect(requests.map((r) => r.status)).toEqual([
      'SUCCESS',
      'SUCCESS',
      'ERROR',
    ]);

    // Someone else's conversation is not found, even by its id.
    const other = await signUp('stranger@example.com');
    const otherSpace = await other.agent
      .post('/api/spaces')
      .send({ name: 'Mine' })
      .expect(201);
    await other.agent
      .get(
        `/api/spaces/${otherSpace.body.id as string}/ai/conversations/${conversationId}`,
      )
      .expect(404);
    await other.agent.get(`${base}/${conversationId}`).expect(403);

    await agent.delete(`${base}/${conversationId}`).expect(204);
    const gone = await agent.get(`${base}/${conversationId}`).expect(404);
    expect(gone.body.code).toBe('AI_CONVERSATION_NOT_FOUND');
    expect(await prisma.aiAction.count()).toBe(0);
  });
});
