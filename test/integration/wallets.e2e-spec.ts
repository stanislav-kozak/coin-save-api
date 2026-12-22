import { execSync } from 'child_process';
import { INestApplication, ValidationPipe } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import cookieParser from 'cookie-parser';
import { TransactionType } from '@prisma/client';
import {
  PostgreSqlContainer,
  StartedPostgreSqlContainer,
} from '@testcontainers/postgresql';
import { AppModule } from '../../src/app.module';
import { AppExceptionFilter } from '../../src/common/filters/app-exception.filter';
import { MailService } from '../../src/mail/mail.service';
import { PrismaService } from '../../src/prisma/prisma.service';
import { createCookieAgent } from '../helpers/cookie-agent';

describe('Wallets flow (integration)', () => {
  let container: StartedPostgreSqlContainer;
  let app: INestApplication;
  let prisma: PrismaService;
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
    process.env.FRONTEND_URL = 'http://localhost:3001';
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

    prisma = app.get(PrismaService);
  }, 60_000);

  afterAll(async () => {
    await app.close();
    await container.stop();
  });

  it('runs the full wallet lifecycle: create, balance from seeded expenses, archive/unarchive, 404', async () => {
    const agent = createCookieAgent(app);
    const email = 'owner@example.com';
    const password = 'super-secret-1';

    await agent.post('/api/auth/signup').send({ email, password }).expect(201);
    const verifyEmail = capturedEmails.find((e) => e.to === email);
    const verifyToken = new URL(verifyEmail!.vars.verifyUrl).searchParams.get(
      'token',
    );
    await agent
      .post('/api/auth/verify-email')
      .send({ token: verifyToken })
      .expect(200);
    const loginRes = await agent
      .post('/api/auth/login')
      .send({ email, password })
      .expect(200);
    const userId = loginRes.body.user.id as string;

    const spaceRes = await agent
      .post('/api/spaces')
      .send({ name: 'Family' })
      .expect(201);
    const spaceId = spaceRes.body.id as string;

    const createRes = await agent
      .post(`/api/spaces/${spaceId}/wallets`)
      .send({ name: 'Cash', currency: 'PLN', initialBalance: 1000 })
      .expect(201);
    const walletId = createRes.body.id as string;
    expect(Number(createRes.body.balance)).toBe(1000);
    expect(createRes.body.archived).toBe(false);

    await prisma.expense.create({
      data: {
        spaceId,
        walletId,
        type: TransactionType.INCOME,
        amount: 200,
        walletCurrency: 'PLN',
        amountInPrimary: 200,
        fxRate: 1,
        occurredAt: new Date(),
        createdById: userId,
      },
    });
    await prisma.expense.create({
      data: {
        spaceId,
        walletId,
        type: TransactionType.EXPENSE,
        amount: 150,
        walletCurrency: 'PLN',
        amountInPrimary: 150,
        fxRate: 1,
        occurredAt: new Date(),
        createdById: userId,
      },
    });

    const afterExpensesRes = await agent
      .get(`/api/spaces/${spaceId}/wallets/${walletId}`)
      .expect(200);
    expect(Number(afterExpensesRes.body.balance)).toBe(1050);

    const updateRes = await agent
      .patch(`/api/spaces/${spaceId}/wallets/${walletId}`)
      .send({ name: 'Renamed', initialBalance: -50 })
      .expect(200);
    expect(updateRes.body.name).toBe('Renamed');
    expect(Number(updateRes.body.balance)).toBe(0);

    // Icon and color: set, then reset to the default with null.
    const styled = await agent
      .patch(`/api/spaces/${spaceId}/wallets/${walletId}`)
      .send({ icon: '💳', color: '#F97350' })
      .expect(200);
    expect(styled.body).toMatchObject({
      icon: '💳',
      color: '#F97350',
    });
    const reset = await agent
      .patch(`/api/spaces/${spaceId}/wallets/${walletId}`)
      .send({ icon: null, color: null })
      .expect(200);
    expect(reset.body).toMatchObject({ icon: null, color: null });
    expect(reset.body.name).toBe('Renamed');
    for (const invalid of [{ icon: 'x'.repeat(51) }, { color: 'red' }]) {
      const res = await agent
        .patch(`/api/spaces/${spaceId}/wallets/${walletId}`)
        .send(invalid)
        .expect(400);
      expect(res.body.code).toBe('VALIDATION_ERROR');
    }
    await agent
      .post(`/api/spaces/${spaceId}/wallets`)
      .send({
        name: 'Long icon',
        currency: 'PLN',
        initialBalance: 0,
        icon: 'x'.repeat(51),
      })
      .expect(400);

    await agent
      .patch(`/api/spaces/${spaceId}/wallets/${walletId}/archive`)
      .expect(200);

    const listDefault = await agent
      .get(`/api/spaces/${spaceId}/wallets`)
      .expect(200);
    expect(listDefault.body).toHaveLength(0);

    const listWithArchived = await agent
      .get(`/api/spaces/${spaceId}/wallets?includeArchived=true`)
      .expect(200);
    expect(listWithArchived.body).toHaveLength(1);
    expect(listWithArchived.body[0].archived).toBe(true);

    const unarchiveRes = await agent
      .patch(`/api/spaces/${spaceId}/wallets/${walletId}/unarchive`)
      .expect(200);
    expect(unarchiveRes.body.archived).toBe(false);

    const res = await agent
      .get(`/api/spaces/${spaceId}/wallets/does-not-exist`)
      .expect(404);
    expect(res.body.code).toBe('WALLET_NOT_FOUND');
  });
  it('sets the balance with an adjustment that stays out of income and expenses', async () => {
    const agent = createCookieAgent(app);
    const email = 'adjuster@example.com';
    const password = 'super-secret-1';

    await agent.post('/api/auth/signup').send({ email, password }).expect(201);
    const verifyEmail = capturedEmails.find((e) => e.to === email);
    const verifyToken = new URL(verifyEmail!.vars.verifyUrl).searchParams.get(
      'token',
    );
    await agent
      .post('/api/auth/verify-email')
      .send({ token: verifyToken })
      .expect(200);
    await agent.post('/api/auth/login').send({ email, password }).expect(200);

    const space = await agent
      .post('/api/spaces')
      .send({ name: 'Home' })
      .expect(201);
    const spaceId = space.body.id as string;
    const currency = space.body.primaryCurrency as string;
    const wallet = await agent
      .post(`/api/spaces/${spaceId}/wallets`)
      .send({ name: 'Card', currency, initialBalance: 1000 })
      .expect(201);
    const walletId = wallet.body.id as string;
    const base = `/api/spaces/${spaceId}`;

    await agent
      .post(`${base}/expenses`)
      .send({
        walletId,
        type: 'EXPENSE',
        amount: 150,
        occurredAt: new Date().toISOString(),
      })
      .expect(201);

    const up = await agent
      .post(`${base}/wallets/${walletId}/adjust-balance`)
      .send({ targetBalance: 900, note: 'Bank sync' })
      .expect(200);
    expect(Number(up.body.balance)).toBe(900);
    const down = await agent
      .post(`${base}/wallets/${walletId}/adjust-balance`)
      .send({ targetBalance: 700 })
      .expect(200);
    expect(Number(down.body.balance)).toBe(700);
    // Already there: no third row.
    await agent
      .post(`${base}/wallets/${walletId}/adjust-balance`)
      .send({ targetBalance: 700 })
      .expect(200);

    const adjustments = await agent
      .get(`${base}/expenses?type=ADJUSTMENT`)
      .expect(200);
    expect(
      (adjustments.body as { amount: string; note: string | null }[])
        .map((e) => [Number(e.amount), e.note])
        .sort(),
    ).toEqual([
      [-200, null],
      [50, 'Bank sync'],
    ]);
    const lowered = (
      adjustments.body as { id: string; amount: string; categoryId: null }[]
    ).find((e) => Number(e.amount) < 0)!;
    expect(lowered.categoryId).toBeNull();

    const today = new Date().toISOString().slice(0, 10);
    const analytics = await agent
      .get(`${base}/analytics?from=${today}&to=${today}&tz=UTC`)
      .expect(200);
    expect(Number(analytics.body.totalExpense)).toBe(150);
    expect(Number(analytics.body.totalIncome)).toBe(0);
    const csv = await agent
      .get(`${base}/expenses.csv?from=${today}&to=${today}&tz=UTC`)
      .expect(200);
    expect(csv.text).toContain('ADJUSTMENT,Card,,-200');

    const edit = await agent
      .patch(`${base}/expenses/${lowered.id}`)
      .send({ note: 'x' })
      .expect(409);
    expect(edit.body.code).toBe('EXPENSE_IS_ADJUSTMENT');
    await agent.delete(`${base}/expenses/${lowered.id}`).expect(204);
    const restored = await agent.get(`${base}/wallets/${walletId}`).expect(200);
    expect(Number(restored.body.balance)).toBe(900);

    for (const invalid of [
      {},
      { targetBalance: 'abc' },
      { targetBalance: 1.23456 },
      { targetBalance: 1, note: 'x'.repeat(501) },
    ]) {
      const res = await agent
        .post(`${base}/wallets/${walletId}/adjust-balance`)
        .send(invalid)
        .expect(400);
      expect(res.body.code).toBe('VALIDATION_ERROR');
    }

    await agent.patch(`${base}/wallets/${walletId}/archive`).expect(200);
    const archived = await agent
      .post(`${base}/wallets/${walletId}/adjust-balance`)
      .send({ targetBalance: 1 })
      .expect(409);
    expect(archived.body.code).toBe('WALLET_ARCHIVED');
    const missing = await agent
      .post(`${base}/wallets/nope/adjust-balance`)
      .send({ targetBalance: 1 })
      .expect(404);
    expect(missing.body.code).toBe('WALLET_NOT_FOUND');
  });
});
