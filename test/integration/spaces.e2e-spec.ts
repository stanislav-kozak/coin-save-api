import { execSync } from 'child_process';
import { INestApplication, ValidationPipe } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import cookieParser from 'cookie-parser';
import {
  PostgreSqlContainer,
  StartedPostgreSqlContainer,
} from '@testcontainers/postgresql';
import { AppModule } from '../../src/app.module';
import { AppExceptionFilter } from '../../src/common/filters/app-exception.filter';
import { MailService } from '../../src/mail/mail.service';
import { createCookieAgent } from '../helpers/cookie-agent';

describe('Spaces flow (integration)', () => {
  let container: StartedPostgreSqlContainer;
  let app: INestApplication;
  const capturedEmails: {
    to: string;
    template: string;
    vars: Record<string, string>;
  }[] = [];

  function tokenFor(to: string, template: string, urlKey: string): string {
    const email = [...capturedEmails]
      .reverse()
      .find((e) => e.to === to && e.template === template);
    if (!email) {
      throw new Error(`No ${template} email captured for ${to}`);
    }
    return new URL(email.vars[urlKey]).searchParams.get('token')!;
  }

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
          template: string,
          vars: Record<string, string>,
        ): Promise<void> => {
          capturedEmails.push({ to, template, vars });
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
  }, 60_000);

  afterAll(async () => {
    await app.close();
    await container.stop();
  });

  it('runs the full space lifecycle: create, invite, accept, promote, leave', async () => {
    const ownerAgent = createCookieAgent(app);
    const inviteeAgent = createCookieAgent(app);

    const ownerEmail = 'owner@example.com';
    const inviteeEmail = 'invitee@example.com';
    const password = 'super-secret-1';

    await ownerAgent
      .post('/api/auth/signup')
      .send({ email: ownerEmail, password })
      .expect(201);
    await ownerAgent
      .post('/api/auth/verify-email')
      .send({ token: tokenFor(ownerEmail, 'verify-email', 'verifyUrl') })
      .expect(200);
    await ownerAgent
      .post('/api/auth/login')
      .send({ email: ownerEmail, password })
      .expect(200);

    const createRes = await ownerAgent
      .post('/api/spaces')
      .send({ name: 'Family' })
      .expect(201);
    const spaceId = createRes.body.id as string;
    expect(createRes.body.name).toBe('Family');

    await ownerAgent
      .post(`/api/spaces/${spaceId}/invitations`)
      .send({ email: inviteeEmail })
      .expect(201);

    await inviteeAgent
      .post('/api/auth/signup')
      .send({ email: inviteeEmail, password })
      .expect(201);
    await inviteeAgent
      .post('/api/auth/verify-email')
      .send({ token: tokenFor(inviteeEmail, 'verify-email', 'verifyUrl') })
      .expect(200);
    await inviteeAgent
      .post('/api/auth/login')
      .send({ email: inviteeEmail, password })
      .expect(200);

    const invitationToken = tokenFor(inviteeEmail, 'invitation', 'acceptUrl');
    await inviteeAgent
      .post('/api/invitations/accept')
      .send({ token: invitationToken })
      .expect(200);

    const membersRes = await ownerAgent
      .get(`/api/spaces/${spaceId}/members`)
      .expect(200);
    expect(membersRes.body).toHaveLength(2);
    const members = membersRes.body as {
      email: string;
      role: string;
      membershipId: string;
    }[];
    const inviteeMembership = members.find((m) => m.email === inviteeEmail)!;
    expect(inviteeMembership.role).toBe('MEMBER');

    await ownerAgent
      .patch(`/api/spaces/${spaceId}/members/${inviteeMembership.membershipId}`)
      .send({ role: 'OWNER' })
      .expect(200);

    await ownerAgent.post(`/api/spaces/${spaceId}/leave`).expect(200);

    const membersAfterLeave = await inviteeAgent
      .get(`/api/spaces/${spaceId}/members`)
      .expect(200);
    expect(membersAfterLeave.body).toHaveLength(1);
    expect(membersAfterLeave.body[0].email).toBe(inviteeEmail);

    const res = await inviteeAgent
      .post(`/api/spaces/${spaceId}/leave`)
      .expect(403);
    expect(res.body.code).toBe('CANNOT_REMOVE_LAST_OWNER');
  });

  it('creates default categories in the UI language sent with the request', async () => {
    const agent = createCookieAgent(app);
    const email = 'categories-lang@example.com';
    const password = 'super-secret-1';
    // The account is Ukrainian, the UI the space is created in is English.
    await agent
      .post('/api/auth/signup')
      .send({ email, password, locale: 'uk' })
      .expect(201);
    const verifyToken = new URL(
      capturedEmails.find((e) => e.to === email)!.vars.verifyUrl,
    ).searchParams.get('token');
    await agent
      .post('/api/auth/verify-email')
      .send({ token: verifyToken })
      .expect(200);
    await agent.post('/api/auth/login').send({ email, password }).expect(200);

    const categoryNames = async (spaceId: string) =>
      (
        (await agent.get(`/api/spaces/${spaceId}/categories`).expect(200))
          .body as { name: string }[]
      ).map((c) => c.name);

    const english = await agent
      .post('/api/spaces')
      .send({ name: 'Home', locale: 'en' })
      .expect(201);
    expect(await categoryNames(english.body.id as string)).toContain(
      'Groceries',
    );

    // Without a language, the account's (Ukrainian here) is used.
    const fallback = await agent
      .post('/api/spaces')
      .send({ name: 'Дім' })
      .expect(201);
    expect(await categoryNames(fallback.body.id as string)).toContain(
      'Продукти',
    );

    await agent
      .post('/api/spaces')
      .send({ name: 'X', locale: 'de' })
      .expect(400);
  });

  it('stores the country of a space and lets the owner clear it', async () => {
    const agent = createCookieAgent(app);
    const email = 'country@example.com';
    const password = 'super-secret-1';
    await agent.post('/api/auth/signup').send({ email, password }).expect(201);
    await agent
      .post('/api/auth/verify-email')
      .send({ token: tokenFor(email, 'verify-email', 'verifyUrl') })
      .expect(200);
    await agent.post('/api/auth/login').send({ email, password }).expect(200);

    const created = await agent
      .post('/api/spaces')
      .send({ name: 'Home' })
      .expect(201);
    const spaceId = created.body.id as string;
    expect(created.body.country).toBeNull();

    const updated = await agent
      .patch(`/api/spaces/${spaceId}`)
      .send({ country: 'pl' })
      .expect(200);
    expect(updated.body.country).toBe('PL');
    const list = await agent.get('/api/spaces').expect(200);
    expect(
      (list.body as { id: string; country: string | null }[]).find(
        (s) => s.id === spaceId,
      )?.country,
    ).toBe('PL');

    const bad = await agent
      .patch(`/api/spaces/${spaceId}`)
      .send({ country: 'XX' })
      .expect(400);
    expect(bad.body.code).toBe('VALIDATION_ERROR');

    const cleared = await agent
      .patch(`/api/spaces/${spaceId}`)
      .send({ country: null })
      .expect(200);
    expect(cleared.body.country).toBeNull();
  });
});
