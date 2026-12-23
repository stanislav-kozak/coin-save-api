# Проєкт coin-save-api

Бекенд для **CoinSave** — сімейного трекера витрат. Повна специфікація лежить
локально в `docs/specs/` (не в git — див. `.gitignore`).

## Стек
- Backend: NestJS (TypeScript), Node.js
- ORM: Prisma
- БД: Postgres 17 у Docker на VPS поруч з API (сервіс `db` у `docker-compose.prod.yml`,
  нічні бекапи `db-backup` → volume + опційно S3/R2). З Neon переїхали в PR #52;
  згадки Neon у `.env.example`/спеці — історичні
- Auth: Passport (`google`, `local`, `jwt`), `@nestjs/jwt`, `argon2` (хешування паролів і refresh-токенів)
- Realtime: Socket.IO (invalidation events по кімнатах простору)
- Cron: `@nestjs/schedule` (генерація recurring-транзакцій, нагадування, оновлення курсів валют)
- Email: Resend (SMTP) через `@nestjs-modules/mailer`, шаблони MJML + Handlebars
- Курси валют: `api.frankfurter.dev`, кеш у таблиці `ExchangeRate`
- Логи: поки що вбудований Nest `Logger` (`pino` заплановано специфікацією, ще не підключено)
- Error tracking: Sentry — заплановано (`SENTRY_DSN_BACKEND` є в env), SDK ще не підключено
- Rate limiting: `@nestjs/throttler`
- API-контракт: OpenAPI (`@nestjs/swagger`), фронтенд генерує типізований клієнт
- Менеджер пакетів: npm
- Тести: vitest (unit, `src/**/*.spec.ts`), vitest + `@testcontainers/postgresql` + supertest
  (integration, `test/integration/*.e2e-spec.ts`, потрібен запущений Docker). Playwright у цьому репо немає.
- Деплой: Docker + GitHub Container Registry, Caddy reverse proxy на VPS, GitHub Actions CI/CD
  (деталі — `DEPLOYMENT.md`). `README.md` — дефолтний шаблон Nest, не актуальний.

## Команди
- Встановити залежності: `npm install`
- Підняти локальну БД (Postgres у Docker): `npm run docker:up` / зупинити: `npm run docker:down`
- Запустити дев-сервер: `npm run start:dev` (потребує запущеної БД, див. вище)
- Запустити тести: `npm run test` (unit), `npm run test:e2e` (integration/Playwright)
- Лінтер: `npm run lint`
- Білд: `npm run build`
- Prisma міграції (dev): `npx prisma migrate dev`
- Prisma міграції (deploy): `npx prisma migrate deploy`
- Seed БД: `npx prisma db seed`

## Конвенції
- Стиль коду: ESLint + Prettier (стандартна конфігурація NestJS).
- Іменування файлів: kebab-case за конвенцією Nest — `*.controller.ts`, `*.service.ts`,
  `*.module.ts`, `*.guard.ts`, `*.dto.ts`; unit-тести — `*.spec.ts`.
- Структура — модуль на фічу: `auth/`, `users/`, `spaces/`, `wallets/`, `categories/`,
  `expenses/`, `transfers/`, `recurring/`, `analytics/`, `currencies/`, `notifications/`, `events/`,
  `common/`, `prisma/`, `mail/`.
- Грошові суми — виключно `Decimal(19, 4)`, ніколи `Float`.
- Помилки API повертаються як `{ statusCode, code, message, details }` —
  код, а не локалізований текст (локалізація на фронтенді).
- Guards композиційно: `JwtAuthGuard` → `SpaceMemberGuard` → `SpaceOwnerGuard`.

### Тестування
- Мок-хелпери для інтеграційних/unit-тестів беруться з `test/helpers/` (`createCookieAgent`,
  `buildPrismaMock`), а не копіюються в кожен новий `*.e2e-spec.ts`/`*.service.spec.ts` —
  дублювання цього коду вже тричі призводило до одного й того ж бага (див. нижче).
- При частковому override мок-об'єкта Prisma в тестах (`buildService({ prisma: {...} })`)
  злиття має бути **глибоким по таблиці**: `{ category: { ...defaults.category, ...overrides.category } }`,
  інакше не перевизначені методи (`delete`, `findMany` тощо) зникають і тест падає з
  `TypeError: ... is not a function`. Використовуй `buildPrismaMock` з `test/helpers/prisma-mock.ts`
  замість написання цього злиття вручну.

## Стан проєкту (на 2026-10-11, PR #1–#55 змерджені)
Усі модулі зі специфікації реалізовані й задеплоєні на `https://app.coinsavekeeper.com`
(бренд у листах — CoinSaveKeeper). Подальша робота — точкові `feat`/`fix` за запитами фронтенду.
- Модулі: auth (Google + email/пароль, cookie-сесії + session-hint cookie, resend-verification,
  reset пароля відкликає всі сесії, email без урахування регістру), users (`PATCH /api/users/me`:
  ім'я, мова), spaces (+ invitations, default categories мовою UI через `locale` у `POST /api/spaces`),
  wallets (зміна валюти з конвертацією за сьогоднішнім курсом), categories (власна валюта бюджету,
  `monthlyLimit: null` знімає ліміт), expenses, transfers (переказ між гаманцями — рядок
  `Expense` з `type: TRANSFER` і `toWalletId`/`toAmount`; не витрата й не дохід, у totals не йде;
  так само `ADJUSTMENT` — коригування балансу `POST .../wallets/:id/adjust-balance`, сума зі знаком,
  без категорії, лише видаляється),
  recurring, analytics (+ CSV), currencies
  (`GET /api/currencies/rate`), notifications, events (Socket.IO, авторизація з httpOnly access-cookie),
  health (`GET /api/health`), mail (MJML-шаблони `en`/`uk`, plain-text частини).
- AI (`src/ai`, Vercel AI SDK `ai` v7 — лише ESM, працює через `require(esm)` Node 24):
  BYOK — ключі OpenAI/Anthropic/Google належать користувачу (`AiProviderKey`, AES-256-GCM,
  `AI_KEYS_ENCRYPTION_KEY`), без ключа — безкоштовна Ollama (`OLLAMA_BASE_URL`; на VPS опційна, compose-профіль `ai`,
  зараз вимкнена — замало RAM).
  Кожен виклик моделі — через `AiService.generate`, який пише рядок у `AiRequest`
  (модель, токени, `costUsd`, час; без тексту промпту/відповіді). Ціни моделей —
  `src/ai/ai-providers.ts`. У тестах `AiModelFactory` підміняється на `MockLanguageModelV4`
  (`test/helpers/ai-model-mock.ts`).
  AI-радник (`ai-advisor.*`, `/api/spaces/:id/ai/conversations`): чат по бюджету зі стрімінгом SSE
  (`AiService.stream`), модель бачить лише агрегати (`ai-advisor-context.ts`: учасники, країна
  `Space.country` або з валюти, доходи/витрати, середні за 3 місяці по категоріях, регулярні платежі) і
  пропонує зміни інструментами `suggest_limit`/`suggest_split` → `AiAction`, які користувач застосовує
  кнопкою (`.../actions/:id/apply`). Історія розмов (`AiConversation`/`AiMessage`) зберігає текст —
  на відміну від `AiRequest`. `POST .../ai/insights` — deprecated.
  AI-асистент (`ai-assistant.*`, `/api/spaces/:id/ai/assistant/conversations`, `AiConversation.kind = ASSISTANT`):
  чат на дашборді, що змінює простір інструментами з `src/space-tools/` (спільні з майбутнім MCP).
  Витрати (`add_expense`; категорію модель підбирає за `category_hints` — лише лічильники по категоріях, без нотаток, сум, дат і окремих транзакцій (обіцянка в privacy)), створення категорій/гаманців/регулярних платежів, ліміти, архівування категорій і назва простору — одразу (`AiAction` APPLIED);
  `set_wallet_balance`/`add_income`/`delete_category`/`set_space_currency` — лише пропозиція (PENDING → `.../actions/:id/apply`).
  Фото чеків: повідомлення асистента може бути `multipart/form-data` з до 3 зображень (`images`, JPEG/PNG/WebP/GIF за байтами,
  ≤5 МБ, у пам'яті) — фото йдуть лише в модель і не зберігаються (`AiMessage.imageCount`); на ходу з фото модель має
  `add_receipt` замість `add_expense`: один чек = одна витрата на надрукований підсумок, одна категорія, без цін
  (не більше викликів, ніж фото) — пропозиція (картка), а не одразу. Малі моделі ділять чек і рахують суми
  неправильно, хоч що пиши в промпті, тому це забезпечено кодом.
  `rename_space`/`set_space_currency` — лише для OWNER (перевірка в самому інструменті, як `SpaceOwnerGuard`; і в MCP теж).
  Інструмент валідує вхід DTO відповідного ендпоінту (`validateAs`) і йде через ті самі сервіси та
  realtime-події. Ollama для асистента не підтримується (`AI_PROVIDER_TOOLS_UNSUPPORTED`).
- OAuth 2.1 (`src/oauth`) — сервер авторизації для MCP-клієнтів: issuer = `FRONTEND_URL`, ресурс
  `${FRONTEND_URL}/api/mcp`, DCR (RFC 7591), лише PKCE S256, токени непрозорі (у БД — SHA-256), access 1 год,
  refresh 30 днів з ротацією (повторне використання refresh/коду відкликає grant). Згода — сторінка фронту
  `/oauth/consent?request=`, користувач обирає один простір; `OAuthGrant` = «підключений застосунок».
  Протокольні ендпоінти відповідають у форматі OAuth (`OAuthErrorFilter`) і виключені з OpenAPI;
  `/.well-known/oauth-*` Caddy переписує на `/api/.well-known/...`.
- MCP (`src/mcp`, `POST /api/mcp`, Streamable HTTP, `@modelcontextprotocol/server` v2): без сесій, свіжий
  `McpServer` на кожен запит, обслуговує і протокол 2026-07-28, і 2025-х років. Bearer-токен з OAuth вище
  (без нього — 401 з `WWW-Authenticate: Bearer resource_metadata=...`); інструменти ті самі, що в асистента
  (`src/space-tools/`), і в MCP усі виконуються одразу — підтвердження питає сам клієнт (`destructiveHint` на
  баланс/дохід). Ключ AI-провайдера не потрібен, `AiRequest` не пишеться.
- Глобально: префікс `/api`, `ValidationPipe({ whitelist, transform })`, `AppExceptionFilter`,
  `ThrottlerGuard` (100 запитів/хв на IP клієнта: `trust proxy` = 1 хоп, Caddy — `src/common/utils/trust-proxy.ts`). Коди помилок — `src/common/constants/error-codes.ts`.
- Валюти: frankfurter (ECB) + другий провайдер для `UAH`/`RUB` — whitelist у
  `src/common/constants/currencies.ts`. Зміна primary currency простору перераховує суми.
- Cron (Europe/Kyiv): 01:00 генерація recurring, 02:00 оновлення курсів, 09:00 нагадування.
- Часові пояси: звітні періоди рахуються в TZ користувача (`time-zone-query.decorator.ts`);
  `occurredAt` допускає 5 хв розбіжності годинника.
- Мови: `en` (дефолт для нових користувачів з 2026-10-08) і `uk`.
- OpenAPI: `/api/docs.json`; фронтенд генерує з нього клієнт, тому кожна властивість DTO має бути в
  схемі, а помилки описуються через `api-error-response.decorator.ts`.

## Інфраструктура
- VPS: `docker-compose.prod.yml` — `api`, `web` (фронтенд з окремого репо `coin-save-app`),
  `db`, `db-backup`, `caddy` (`/api/*`, `/socket.io/*` і `/.well-known/oauth-*` → api, решта → web; спільний origin
  потрібен для auth-cookie). Деплой сервісу: `./deploy.sh api|web <sha>`.
- Міграції застосовуються при старті контейнера (`docker-entrypoint.sh`).
- Продовий `.env` генерується CI з GitHub Environment `production` — на VPS вручну не редагується.
  Нова змінна → додати в `.env.example` **і** замапити в кроці «Render .env» у
  `.github/workflows/ci-cd.yml` (CI це перевіряє).

## Процес роботи
- Одна задача = одна гілка від `main` з префіксом `feat/`, `fix/`, `perf/`, `ci/`, `chore/` → PR у `main`.
  Коміти — Conventional Commits англійською (`feat: ...`, `fix: ...`), тіло пояснює «чому».
- CI (job `check` лише на PR): eslint `--max-warnings=0`, `prettier --check`, typecheck, unit,
  integration, build, `node scripts/ci/check-openapi-dtos.js`. Мерж у `main` → build образу → деплой
  лише останнього коміту. `main` захищена (обов'язковий зелений `check`).
- Плани реалізації попередніх модулів — `docs/superpowers/plans/` (локально, не в git).

## Правила для агента
- Перед завершенням задачі обов'язково прогнати `npm run build`, `npm run lint`,
  `npm run typecheck`, `npm run test`, `npm run test:e2e`. Зауваж: `npm run lint` запускається з `--fix`
  і може змінювати файли; CI додатково робить `prettier --check` і перевірку OpenAPI-DTO (після build).
- Не чіпати: `prisma/migrations` (згенеровані), `.env`-файли, секрети, `docker-compose`/CI-конфіги
  без явного запиту.
- У логи не потрапляють паролі, токени, персональні дані.
- Один PR = одна задача. Не робити побічних рефакторингів.
- Специфікація в `docs/specs/` — джерело істини щодо вимог, але не комітиться в git.
