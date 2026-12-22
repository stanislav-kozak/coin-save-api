import { execSync } from 'child_process';
import { ValidationPipe } from '@nestjs/common';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { Test } from '@nestjs/testing';
import cookieParser from 'cookie-parser';
import request from 'supertest';
import {
  PostgreSqlContainer,
  StartedPostgreSqlContainer,
} from '@testcontainers/postgresql';
import { AppModule } from '../../src/app.module';
import { AppExceptionFilter } from '../../src/common/filters/app-exception.filter';
import { trustProxy } from '../../src/common/utils/trust-proxy';
import { MailService } from '../../src/mail/mail.service';

describe('Rate limiting behind the proxy (integration)', () => {
  let container: StartedPostgreSqlContainer;
  let app: NestExpressApplication;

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
      .useValue({ send: (): Promise<void> => Promise.resolve() })
      .compile();

    app = moduleRef.createNestApplication<NestExpressApplication>();
    trustProxy(app);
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

  // Caddy appends the address it saw to whatever the client sent.
  const from = (client: string, spoofed?: string) =>
    request(app.getHttpServer())
      .get('/api/health')
      .set('X-Forwarded-For', spoofed ? `${spoofed}, ${client}` : client);

  it('counts each client behind the proxy separately', async () => {
    for (let i = 0; i < 100; i++) await from('203.0.113.1').expect(200);
    await from('203.0.113.1').expect(429);
    // A spoofed left-hand entry does not buy a fresh budget.
    await from('203.0.113.1', '198.51.100.7').expect(429);
    // Another user is not affected.
    await from('203.0.113.2').expect(200);
  });
});
