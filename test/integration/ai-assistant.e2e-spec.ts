import { execSync } from 'child_process';
import { randomBytes } from 'crypto';
import { INestApplication, ValidationPipe } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { ThrottlerStorage, ThrottlerStorageService } from '@nestjs/throttler';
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
import { AiModelFactory } from '../../src/ai/ai-model.factory';
import { toZonedDate } from '../../src/common/utils/time-zone';
import { createCookieAgent } from '../helpers/cookie-agent';
import { readEvents } from '../helpers/sse';
import { mockModelStreaming, streamPromptText } from '../helpers/ai-model-mock';

describe('AI assistant (integration)', () => {
  let container: StartedPostgreSqlContainer;
  let app: INestApplication;
  let prisma: PrismaService;
  const capturedEmails: { to: string; vars: Record<string, string> }[] = [];
  let nextModel: MockLanguageModelV4;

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
      .useValue({ create: () => nextModel })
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

  // Each test signs up its own user: keep earlier tests' signups from
  // tripping the per-IP auth rate limit (5/min).
  beforeEach(() => {
    app.get<ThrottlerStorageService>(ThrottlerStorage).storage.clear();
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
    return agent;
  }

  it('makes changes at once, proposes balance and income for confirmation', async () => {
    const agent = await signUp('assistant@example.com');
    const space = await agent
      .post('/api/spaces')
      .send({ name: 'Home', locale: 'en' })
      .expect(201);
    const spaceId = space.body.id as string;
    const currency = space.body.primaryCurrency as string;
    const wallet = await agent
      .post(`/api/spaces/${spaceId}/wallets`)
      .send({ name: 'Card', currency, initialBalance: 1000 })
      .expect(201);
    const walletId = wallet.body.id as string;
    const base = `/api/spaces/${spaceId}/ai/assistant/conversations`;

    // Only the local model available: it can't use tools.
    const local = await agent
      .post(base)
      .send({ content: 'Create a category' })
      .expect(400);
    expect(local.body.code).toBe('AI_PROVIDER_TOOLS_UNSUPPORTED');

    await agent
      .put('/api/ai/providers/OPENAI/key')
      .send({ apiKey: 'sk-test-key-WXYZ' })
      .expect(200);
    const empty = await agent.post(base).send({ content: '  ' }).expect(400);
    expect(empty.body.code).toBe('VALIDATION_ERROR');

    const yesterday = toZonedDate(
      new Date(Date.now() - 86_400_000),
      'Europe/Kyiv',
    );
    nextModel = mockModelStreaming([
      {
        toolCalls: [
          {
            name: 'create_category',
            input: { name: 'Coffee', monthlyLimit: 500.123456, icon: '☕' },
          },
          {
            name: 'create_recurring_payment',
            input: {
              walletId,
              type: 'EXPENSE',
              amount: 15,
              name: 'Netflix',
              dayOfMonth: 5,
            },
          },
          {
            name: 'create_wallet',
            input: { name: 'Cash', currency: 'UAH', initialBalance: 300 },
          },
          {
            name: 'set_wallet_balance',
            input: { walletId, balance: 900 },
          },
          {
            name: 'add_income',
            input: { walletId, amount: 250, date: yesterday, note: 'Gift' },
          },
          // Refused with an error the model reads, no change made.
          {
            name: 'set_category_limit',
            input: { categoryId: 'nope', monthlyLimit: 10 },
          },
          {
            name: 'add_income',
            input: { walletId, amount: 1, date: '2999-01-01' },
          },
        ],
      },
      { text: ['Done: Coffee, Netflix, Cash. ', 'Confirm the balance.'] },
    ]);
    const events = await readEvents(
      agent.post(base).send({ content: 'Set up my budget', tz: 'UTC' }),
    );
    const firstModel = nextModel;

    expect(events.map((e) => e.event)).toEqual([
      'start',
      'action',
      'action',
      'action',
      'action',
      'action',
      'text',
      'text',
      'done',
    ]);
    const conversationId = events[0].data.conversationId as string;
    const actions = events
      .filter((e) => e.event === 'action')
      .map((e) => e.data);
    const byType = Object.fromEntries(actions.map((a) => [a.type, a]));
    expect(byType.CREATE_CATEGORY).toMatchObject({
      status: 'APPLIED',
      name: 'Coffee',
      amount: '500.1235',
      currency,
    });
    expect(byType.CREATE_RECURRING).toMatchObject({
      status: 'APPLIED',
      name: 'Netflix',
      walletId,
      walletName: 'Card',
      amount: '15',
      dayOfMonth: 5,
      transactionType: 'EXPENSE',
      date: toZonedDate(new Date(), 'UTC'),
    });
    expect(byType.CREATE_WALLET).toMatchObject({
      status: 'APPLIED',
      name: 'Cash',
      amount: '300',
      currency: 'UAH',
    });
    expect(byType.SET_BALANCE).toMatchObject({
      status: 'PENDING',
      walletId,
      amount: '900',
      previousAmount: '1000',
      appliedAt: null,
    });
    expect(byType.ADD_INCOME).toMatchObject({
      status: 'PENDING',
      amount: '250',
      date: yesterday,
      transactionType: 'INCOME',
    });
    expect(events.at(-1)!.data.text).toBe(
      'Done: Coffee, Netflix, Cash. Confirm the balance.',
    );

    // The model saw the space and then the tool results, errors included.
    const firstPrompt = streamPromptText(firstModel, 0);
    expect(firstPrompt).toContain(walletId);
    expect(firstPrompt).toContain(
      "language of the user's latest message (if unclear, in English)",
    );
    const secondPrompt = streamPromptText(firstModel, 1);
    expect(secondPrompt).toContain('CATEGORY_NOT_FOUND');
    expect(secondPrompt).toContain('INVALID_OCCURRED_AT');
    expect(secondPrompt).toContain('not done until they do');

    // Made at once; the balance and the income wait.
    const coffee = await prisma.category.findFirstOrThrow({
      where: { spaceId, name: 'Coffee' },
    });
    expect(coffee.monthlyLimit?.toString()).toBe('500.1235');
    expect(coffee.icon).toBe('☕');
    expect(
      await prisma.recurringTransaction.count({ where: { spaceId } }),
    ).toBe(1);
    const wallets = await agent
      .get(`/api/spaces/${spaceId}/wallets`)
      .expect(200);
    expect(wallets.body).toHaveLength(2);
    const card = () =>
      agent.get(`/api/spaces/${spaceId}/wallets/${walletId}`).expect(200);
    expect(Number((await card()).body.balance)).toBe(1000);

    // Its own list, apart from the advisor's.
    const list = await agent.get(base).expect(200);
    expect(list.body).toHaveLength(1);
    expect(list.body[0]).toMatchObject({
      id: conversationId,
      preview: 'Set up my budget',
      timeZone: 'UTC',
    });
    const advisorList = await agent
      .get(`/api/spaces/${spaceId}/ai/conversations`)
      .expect(200);
    expect(advisorList.body).toHaveLength(0);
    await agent
      .get(`/api/spaces/${spaceId}/ai/conversations/${conversationId}`)
      .expect(404);

    const detail = await agent.get(`${base}/${conversationId}`).expect(200);
    const messages = detail.body.messages as { role: string }[];
    expect(messages.map((m) => m.role)).toEqual(['USER', 'ASSISTANT']);
    expect(detail.body.messages[1].actions).toHaveLength(5);

    // Confirming runs the change; twice is refused; done ones aren't confirmable.
    const apply = (actionId: unknown) =>
      agent.post(`${base}/${conversationId}/actions/${String(actionId)}/apply`);
    const balance = await apply(byType.SET_BALANCE.id).expect(200);
    expect(balance.body).toMatchObject({ status: 'APPLIED', amount: '900' });
    expect(balance.body.appliedAt).not.toBeNull();
    expect(Number((await card()).body.balance)).toBe(900);
    const again = await apply(byType.SET_BALANCE.id).expect(409);
    expect(again.body.code).toBe('AI_ACTION_ALREADY_APPLIED');
    await apply(byType.ADD_INCOME.id).expect(200);
    expect(Number((await card()).body.balance)).toBe(1150);
    const income = await prisma.expense.findFirstOrThrow({
      where: { spaceId, type: 'INCOME' },
    });
    expect(income.note).toBe('Gift');
    expect(toZonedDate(income.occurredAt, 'UTC')).toBe(yesterday);
    const done = await apply(byType.CREATE_CATEGORY.id).expect(404);
    expect(done.body.code).toBe('AI_ACTION_NOT_FOUND');

    // A follow-up sees what was done and confirmed.
    nextModel = mockModelStreaming([{ text: ['All set.'] }]);
    const followUp = await readEvents(
      agent
        .post(`${base}/${conversationId}/messages`)
        .send({ content: 'Anything else?' }),
    );
    expect(followUp.at(-1)!.event).toBe('done');
    const history = streamPromptText(nextModel, 0);
    expect(history).toContain('CREATE_CATEGORY (name: Coffee');
    expect(history).toContain('SET_BALANCE (wallet: Card');
    expect(history).toContain('confirmed by the user');
    expect(history).toContain('Anything else?');

    // Someone else's chat doesn't exist for them.
    const stranger = await signUp('stranger@example.com');
    const theirSpace = await stranger
      .post('/api/spaces')
      .send({ name: 'Theirs' })
      .expect(201);
    await stranger
      .get(
        `/api/spaces/${theirSpace.body.id as string}/ai/assistant/conversations/${conversationId}`,
      )
      .expect(404);

    await agent.delete(`${base}/${conversationId}`).expect(204);
    await agent.delete(`${base}/${conversationId}`).expect(404);
  });

  it('archives and restores at once, deletes a category only on confirm', async () => {
    const agent = await signUp('categories@example.com');
    const space = await agent
      .post('/api/spaces')
      .send({ name: 'Home', locale: 'en' })
      .expect(201);
    const spaceId = space.body.id as string;
    const currency = space.body.primaryCurrency as string;
    await agent
      .put('/api/ai/providers/OPENAI/key')
      .send({ apiKey: 'sk-test-key-WXYZ' })
      .expect(200);
    const wallet = await agent
      .post(`/api/spaces/${spaceId}/wallets`)
      .send({ name: 'Card', currency, initialBalance: 100 })
      .expect(201);
    const make = async (name: string) =>
      (
        await agent
          .post(`/api/spaces/${spaceId}/categories`)
          .send({ name })
          .expect(201)
      ).body.id as string;
    const oldId = await make('Old');
    const goneId = await make('Gone');
    await agent
      .post(`/api/spaces/${spaceId}/expenses`)
      .send({
        walletId: wallet.body.id as string,
        categoryId: goneId,
        type: 'EXPENSE',
        amount: 20,
        occurredAt: new Date().toISOString(),
      })
      .expect(201);
    const base = `/api/spaces/${spaceId}/ai/assistant/conversations`;

    nextModel = mockModelStreaming([
      {
        toolCalls: [
          { name: 'set_category_archived', input: { categoryId: oldId } },
          { name: 'delete_category', input: { categoryId: goneId } },
        ],
      },
      { text: ['Archived Old; confirm deleting Gone.'] },
    ]);
    const events = await readEvents(
      agent.post(base).send({ content: 'Archive Old and delete Gone' }),
    );
    const actions = events
      .filter((e) => e.event === 'action')
      .map((e) => e.data);
    const byType = Object.fromEntries(actions.map((a) => [a.type, a]));
    expect(byType.ARCHIVE_CATEGORY).toMatchObject({
      status: 'APPLIED',
      categoryId: oldId,
      categoryName: 'Old',
    });
    expect(byType.DELETE_CATEGORY).toMatchObject({
      status: 'PENDING',
      categoryId: goneId,
      categoryName: 'Gone',
      transactionCount: 1,
      recurringCount: 0,
    });
    expect(
      (await prisma.category.findUniqueOrThrow({ where: { id: oldId } }))
        .archived,
    ).toBe(true);
    // Proposed only: still there.
    expect(await prisma.category.count({ where: { id: goneId } })).toBe(1);

    const conversationId = events[0].data.conversationId as string;
    const applied = await agent
      .post(
        `${base}/${conversationId}/actions/${byType.DELETE_CATEGORY.id as string}/apply`,
      )
      .expect(200);
    expect(applied.body).toMatchObject({
      status: 'APPLIED',
      categoryId: null,
      categoryName: 'Gone',
      transactionCount: 1,
    });
    expect(await prisma.category.count({ where: { id: goneId } })).toBe(0);
    // The expense stays, uncategorized.
    expect(await prisma.expense.count({ where: { spaceId } })).toBe(1);

    // The archived one is listed apart, and can be restored.
    nextModel = mockModelStreaming([
      {
        toolCalls: [
          {
            name: 'set_category_archived',
            input: { categoryId: oldId, archived: false },
          },
        ],
      },
      { text: ['Restored Old.'] },
    ]);
    const restored = await readEvents(
      agent
        .post(`${base}/${conversationId}/messages`)
        .send({ content: 'Bring Old back' }),
    );
    const prompt = streamPromptText(nextModel, 0);
    expect(prompt).toMatch(/archivedCategories.{0,80}Old/);
    expect(restored.find((e) => e.event === 'action')!.data).toMatchObject({
      type: 'UNARCHIVE_CATEGORY',
      status: 'APPLIED',
    });
    expect(
      (await prisma.category.findUniqueOrThrow({ where: { id: oldId } }))
        .archived,
    ).toBe(false);
  });

  it('renames the space at once and changes its currency only on confirm', async () => {
    const agent = await signUp('space-settings@example.com');
    const space = await agent
      .post('/api/spaces')
      .send({ name: 'Home', locale: 'en' })
      .expect(201);
    const spaceId = space.body.id as string;
    const currency = space.body.primaryCurrency as string;
    const target = currency === 'PLN' ? 'CZK' : 'PLN';
    await agent
      .put('/api/ai/providers/OPENAI/key')
      .send({ apiKey: 'sk-test-key-WXYZ' })
      .expect(200);
    const base = `/api/spaces/${spaceId}/ai/assistant/conversations`;

    nextModel = mockModelStreaming([
      {
        toolCalls: [
          { name: 'rename_space', input: { name: 'Family' } },
          { name: 'set_space_currency', input: { currency: target } },
        ],
      },
      { text: ['Renamed; confirm the currency.'] },
    ]);
    const events = await readEvents(
      agent.post(base).send({ content: `Call it Family, switch to ${target}` }),
    );
    expect(streamPromptText(nextModel, 0)).toContain('yourRole');
    const actions = events
      .filter((e) => e.event === 'action')
      .map((e) => e.data);
    const byType = Object.fromEntries(actions.map((a) => [a.type, a]));
    expect(byType.RENAME_SPACE).toMatchObject({
      status: 'APPLIED',
      name: 'Family',
      previousValue: 'Home',
    });
    expect(byType.SET_SPACE_CURRENCY).toMatchObject({
      status: 'PENDING',
      currency: target,
      previousValue: currency,
      transactionCount: 0,
    });
    expect(
      (await prisma.space.findUniqueOrThrow({ where: { id: spaceId } }))
        .primaryCurrency,
    ).toBe(currency);

    await agent
      .post(
        `${base}/${events[0].data.conversationId as string}/actions/${byType.SET_SPACE_CURRENCY.id as string}/apply`,
      )
      .expect(200);
    expect(
      await prisma.space.findUniqueOrThrow({ where: { id: spaceId } }),
    ).toMatchObject({ name: 'Family', primaryCurrency: target });
  });

  it('records an expense at once in the category used for similar spending', async () => {
    const agent = await signUp('expense@example.com');
    const space = await agent
      .post('/api/spaces')
      .send({ name: 'Home', locale: 'en' })
      .expect(201);
    const spaceId = space.body.id as string;
    const currency = space.body.primaryCurrency as string;
    await agent
      .put('/api/ai/providers/OPENAI/key')
      .send({ apiKey: 'sk-test-key-WXYZ' })
      .expect(200);
    const walletId = (
      await agent
        .post(`/api/spaces/${spaceId}/wallets`)
        .send({ name: 'Card', currency, initialBalance: 500 })
        .expect(201)
    ).body.id as string;
    const groceries = await prisma.category.findFirstOrThrow({
      where: { spaceId, name: 'Groceries' },
    });
    const health = await prisma.category.findFirstOrThrow({
      where: { spaceId, name: 'Health' },
    });
    await agent
      .post(`/api/spaces/${spaceId}/expenses`)
      .send({
        walletId,
        categoryId: groceries.id,
        type: 'EXPENSE',
        amount: 30,
        occurredAt: new Date(Date.now() - 86_400_000).toISOString(),
        note: 'Silpo',
      })
      .expect(201);
    const base = `/api/spaces/${spaceId}/ai/assistant/conversations`;

    nextModel = mockModelStreaming([
      {
        text: ['Checking where Silpo went.'],
        toolCalls: [{ name: 'category_hints', input: { text: 'silpo' } }],
      },
      {
        toolCalls: [
          // A name that isn't there: the error lists the ones that are.
          {
            name: 'add_expense',
            input: { walletId, amount: 1, category: 'Food' },
          },
          // By name, as models get names right.
          {
            name: 'add_expense',
            input: {
              walletId,
              amount: 250,
              category: 'groceries',
              note: 'Silpo',
            },
          },
          // A mixed-up id is caught, not booked in an unrelated category.
          {
            name: 'add_expense',
            input: {
              walletId,
              amount: 99,
              category: 'Groceries',
              categoryId: health.id,
            },
          },
        ],
      },
      { text: ['Recorded 250 in Groceries.'] },
    ]);
    const events = await readEvents(
      agent.post(base).send({ content: 'I spent 250 at Silpo' }),
    );
    // The model saw where Silpo went before: counts, not transactions.
    const hinted = streamPromptText(nextModel, 1);
    expect(hinted).toMatch(/category.{0,6}Groceries.{0,40}count.{0,4}1/);
    expect(hinted).not.toContain('occurredAt');
    // The reply is written from what was recorded; the mix-up is an error.
    const afterAdd = streamPromptText(nextModel, 2);
    expect(afterAdd).toMatch(/recorded.{0,80}category.{0,6}Groceries/);
    expect(afterAdd).toContain('pass one of them');
    expect(afterAdd).toMatch(
      /No category named .{0,4}Food.{0,40}Use one of: Groceries/,
    );
    // Text after tool calls is a new paragraph, not glued to the earlier one.
    const done = events.find((e) => e.event === 'done')!.data;
    expect(done.text).toBe(
      'Checking where Silpo went.\n\nRecorded 250 in Groceries.',
    );
    expect(events.filter((e) => e.event === 'action')).toHaveLength(1);
    const action = events.find((e) => e.event === 'action')!.data;
    expect(action).toMatchObject({
      type: 'ADD_EXPENSE',
      status: 'APPLIED',
      walletId,
      categoryName: 'Groceries',
      amount: '250',
      transactionType: 'EXPENSE',
      note: 'Silpo',
    });
    // Linked to the expense, for "open" or "undo" in the card.
    const recorded = await prisma.expense.findFirstOrThrow({
      where: { spaceId, amount: 250 },
    });
    expect(action.expenseId).toBe(recorded.id);
    const card = await agent
      .get(`/api/spaces/${spaceId}/wallets/${walletId}`)
      .expect(200);
    expect(Number(card.body.balance)).toBe(220);
  });

  it('reads a receipt photo into expense cards per category, confirmed by the user', async () => {
    const agent = await signUp('receipt@example.com');
    const space = await agent
      .post('/api/spaces')
      .send({ name: 'Home', locale: 'en' })
      .expect(201);
    const spaceId = space.body.id as string;
    const currency = space.body.primaryCurrency as string;
    await agent
      .put('/api/ai/providers/OPENAI/key')
      .send({ apiKey: 'sk-test-key-WXYZ' })
      .expect(200);
    const walletId = (
      await agent
        .post(`/api/spaces/${spaceId}/wallets`)
        .send({ name: 'Card', currency, initialBalance: 1000 })
        .expect(201)
    ).body.id as string;
    const category = (name: string) =>
      prisma.category.findFirstOrThrow({ where: { spaceId, name } });
    const [groceries, health] = await Promise.all([
      category('Groceries'),
      category('Health'),
    ]);
    const base = `/api/spaces/${spaceId}/ai/assistant/conversations`;
    // A PNG header is enough: the bytes decide the type, not the name.
    const png = Buffer.from([
      0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0,
    ]);

    // Not an image: refused before the model is called.
    const notImage = await agent
      .post(base)
      .attach('images', Buffer.from('%PDF-1.7'), 'receipt.png')
      .expect(400);
    expect(notImage.body.code).toBe('AI_IMAGE_UNSUPPORTED');
    const nothing = await agent.post(base).field('content', ' ').expect(400);
    expect(nothing.body.code).toBe('VALIDATION_ERROR');

    nextModel = mockModelStreaming([
      {
        toolCalls: [
          {
            name: 'add_expense',
            input: {
              walletId,
              amount: 420,
              categoryId: groceries.id,
              note: 'Silpo: milk, bread',
            },
          },
          {
            name: 'add_expense',
            input: {
              walletId,
              amount: 180,
              categoryId: health.id,
              note: 'Silpo: vitamins',
            },
          },
        ],
      },
      { text: ['Two expenses from the receipt await confirmation.'] },
    ]);
    const events = await readEvents(
      agent.post(base).field('tz', 'UTC').attach('images', png, 'receipt.png'),
    );
    const prompt = streamPromptText(nextModel, 0);
    expect(prompt).toContain('image/png');
    expect(prompt).toContain('attached photos');
    // Tools of one step run concurrently: order by amount.
    const actions = events
      .filter((e) => e.event === 'action')
      .map((e) => e.data)
      .sort((x, y) => Number(y.amount) - Number(x.amount));
    expect(actions).toEqual([
      expect.objectContaining({
        type: 'ADD_EXPENSE',
        status: 'PENDING',
        categoryName: 'Groceries',
        amount: '420',
        note: 'Silpo: milk, bread',
      }),
      expect.objectContaining({
        type: 'ADD_EXPENSE',
        status: 'PENDING',
        categoryName: 'Health',
        amount: '180',
      }),
    ]);
    // Proposed only.
    expect(await prisma.expense.count({ where: { spaceId } })).toBe(0);

    // The model's reply sees what each card says.
    expect(streamPromptText(nextModel, 1)).toMatch(
      /card.{0,80}category.{0,6}Health/,
    );

    const conversationId = events[0].data.conversationId as string;
    const applied = await agent
      .post(
        `${base}/${conversationId}/actions/${actions[0].id as string}/apply`,
      )
      .expect(200);
    const rows = await prisma.expense.findMany({ where: { spaceId } });
    expect(rows).toHaveLength(1);
    expect(applied.body.expenseId).toBe(rows[0].id);
    expect(actions[1].expenseId).toBeNull();
    // Deleting the expense unlinks the card.
    await agent
      .delete(`/api/spaces/${spaceId}/expenses/${rows[0].id}`)
      .expect(204);
    const after = await agent.get(`${base}/${conversationId}`).expect(200);
    expect(
      (
        after.body.messages[1].actions as { id: string; expenseId: unknown }[]
      ).find((a) => a.id === actions[0].id)!.expenseId,
    ).toBeNull();
    expect(rows[0]).toMatchObject({
      type: 'EXPENSE',
      categoryId: groceries.id,
      note: 'Silpo: milk, bread',
    });

    // The photo is not kept: only how many there were.
    const detail = await agent.get(`${base}/${conversationId}`).expect(200);
    expect(detail.body.messages[0]).toMatchObject({
      role: 'USER',
      content: '',
      imageCount: 1,
    });
  });

  it('keeps the chat when the model fails after making a change', async () => {
    const agent = await signUp('failing@example.com');
    const space = await agent
      .post('/api/spaces')
      .send({ name: 'Home', locale: 'en' })
      .expect(201);
    const spaceId = space.body.id as string;
    await agent
      .put('/api/ai/providers/OPENAI/key')
      .send({ apiKey: 'sk-test-key-WXYZ' })
      .expect(200);
    const base = `/api/spaces/${spaceId}/ai/assistant/conversations`;

    nextModel = mockModelStreaming([
      { toolCalls: [{ name: 'create_category', input: { name: 'Pets' } }] },
      { failWith: 500 },
    ]);
    const events = await readEvents(
      agent.post(base).send({ content: 'Add a Pets category' }),
    );
    expect(events.map((e) => e.event)).toEqual(['start', 'action', 'error']);
    expect(events[2].data.code).toBe('AI_PROVIDER_ERROR');

    expect(
      await prisma.category.count({ where: { spaceId, name: 'Pets' } }),
    ).toBe(1);
    const detail = await agent
      .get(`${base}/${events[0].data.conversationId as string}`)
      .expect(200);
    expect(detail.body.messages[1].actions[0]).toMatchObject({
      type: 'CREATE_CATEGORY',
      status: 'APPLIED',
      name: 'Pets',
    });

    // Nothing made, nothing kept.
    nextModel = mockModelStreaming([{ failWith: 500 }]);
    const failed = await readEvents(
      agent.post(base).send({ content: 'Hello' }),
    );
    expect(failed.map((e) => e.event)).toEqual(['start', 'error']);
    expect((await agent.get(base).expect(200)).body).toHaveLength(1);
  });
});
