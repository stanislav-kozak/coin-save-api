# Деплой coin-save-api

Як бекенд потрапляє на VPS, де лежать налаштування і що робити, коли щось
пішло не так.

На VPS працюють три сервіси з `docker-compose.prod.yml` цього репо:
`api` (бекенд), `web` (фронтенд, образ з репо coin-save-app) і `caddy`
(HTTPS, `/api` і `/socket.io` → api, решта → web).

- мерж у `main` **бекенду** оновлює лише `api`: `./deploy.sh api <sha>`;
- мерж у `main` **фронтенду** оновлює лише `web`: CI coin-save-app заходить
  у цю ж папку на VPS і виконує `./deploy.sh web <sha>`.

Деплої не заважають один одному: кожен перезапускає тільки свій сервіс
(`--no-deps`), а одночасні запуски стають у чергу (`flock`). Зміни
`caddy/Caddyfile` застосовуються при будь-якому деплої (`caddy reload`).

## Як це працює

Workflow `.github/workflows/ci-cd.yml` працює так: тести один раз на PR,
а після мержу в `main` образ і деплой.

1. **check** (лише на PR у `main`): lint, prettier, typecheck, unit-тести,
   інтеграційні тести (Postgres піднімається в CI через testcontainers),
   `npm run build`. Новий пуш у PR скасовує попередню перевірку.
   Мерж можливий лише із зеленим `check` (див. «Захист гілки main»).
2. **docker** (після мержу в `main`): збирає образ і пушить у GHCR як
   `ghcr.io/stanislav-kozak/coin-save-api:main` і `:<sha коміту>`.
3. **deploy**:
   - збирає `.env` з налаштувань GitHub (див. нижче);
   - заходить на VPS по SSH і робить `git pull`;
   - кладе туди новий `.env`, а попередній зберігає як `.env.bak`;
   - запускає `./deploy.sh api <sha>`.

   `deploy.sh` завантажує образ, перезапускає сервіс і до 60 секунд чекає,
   поки сервіс відповість зсередини контейнера (`/api/health` для api,
   `/` для web). Якщо не дочекався, виводить логи, і деплой стає червоним.

Кілька мержів поспіль: новий мерж скасовує збирання образу попереднього,
а деплой, який дочекався черги вже після нового мержу, пропускає себе
(«Skip if a newer commit is on main»). Тож деплоїться лише останній коміт.
Деплой, що вже виконується, ніколи не переривається.

Міграції БД (`prisma migrate deploy`) запускаються автоматично при старті
контейнера (`docker-entrypoint.sh`).

## Налаштування (.env) — тільки через GitHub

**`.env` на VPS вручну не редагуємо**: кожен деплой перезаписує його.
Усі значення живуть у GitHub → **Settings → Environments → `production`**:

- **Secrets**: паролі, ключі, рядки підключення. Після збереження значення
  не видно, його можна лише перезаписати. Тримайте копію в менеджері паролів.
- **Variables**: звичайні налаштування, їх видно й можна редагувати.

Деплой шукає кожне значення спершу серед Variables, потім серед Secrets,
тож помилка «не туди поклав» не страшна. Але облікові дані (паролі, ключі,
`DATABASE_URL`) тримайте в Secrets: значення Variables видно всім, хто має
доступ до налаштувань репозиторію. Значення з оточення `production` мають
пріоритет над однойменними на рівні репозиторію (Settings → Secrets and
variables → Actions); рекомендуємо тримати все в `production`.

| Тип | Назва | Обов'язково | Що це / приклад |
|---|---|---|---|
| Secret | `DATABASE_URL` | так | База на VPS: `postgresql://coinsave:<POSTGRES_PASSWORD>@db:5432/coinsave` (до переїзду — рядок Neon) |
| Secret | `POSTGRES_PASSWORD` | так | Пароль бази на VPS, лише `openssl rand -hex 24` (hex безпечний для URL) |
| Secret | `BACKUP_S3_SECRET_ACCESS_KEY` | ні* | Ключ сховища для бекапів (див. «База даних») |
| Variable | `BACKUP_S3_BUCKET` | ні* | Назва бакета, напр. `coinsave-backups` |
| Variable | `BACKUP_S3_ENDPOINT` | ні* | R2: `https://<account-id>.r2.cloudflarestorage.com` |
| Variable | `BACKUP_S3_ACCESS_KEY_ID` | ні* | Access Key ID токена сховища |
| Variable | `BACKUP_S3_PROVIDER` | ні | rclone-провайдер, за замовчуванням `Cloudflare` |
| Secret | `JWT_ACCESS_SECRET` | так | Довгий випадковий рядок: `openssl rand -hex 32` |
| Secret | `JWT_REFRESH_SECRET` | так | Інший довгий випадковий рядок: `openssl rand -hex 32` |
| Secret | `GOOGLE_CLIENT_SECRET` | так | Google Cloud Console → Credentials → OAuth client |
| Secret | `RESEND_API_KEY` | так | Resend → API Keys, починається з `re_` |
| Secret | `SENTRY_DSN_BACKEND` | ні | DSN проєкту в Sentry |
| Variable | `GOOGLE_CLIENT_ID` | так | Google Cloud Console → Credentials → OAuth client |
| Variable | `FRONTEND_URL` | так | Адреса застосунку: `https://app.coinsavekeeper.com`. З неї будуються посилання в листах |
| Variable | `MAIL_FROM` | ні | `CoinSave <noreply@coinsavekeeper.com>`. Домен має бути підтверджений у Resend. Без цієї змінної пошта йде з `onboarding@resend.dev` і доходить лише власнику акаунта Resend |
| Variable | `CORS_ORIGIN` | ні | `https://app.coinsavekeeper.com` |
| Variable | `NODE_ENV` | ні | В образі вже стоїть `production`, задавати не треба |
| Secret | `AI_KEYS_ENCRYPTION_KEY` | ні** | Шифрує AI-ключі користувачів: `openssl rand -base64 32`. **Не змінювати**: збережені ключі стануть нечитабельними |
| Variable | `OLLAMA_BASE_URL` | ні | `http://ollama:11434` вмикає безкоштовну локальну модель (сервіс `ollama`); без неї сервіс не запускається. Потрібно ≥ 8 ГБ RAM на VPS |
| Variable | `OLLAMA_MODEL` | ні | Модель Ollama, за замовчуванням `gemma3:1b` |

\*\* Без нього збереження AI-ключа і виклики з ним повертають 500; решта застосунку працює.

Якщо бракує обов'язкового значення, деплой зупиняється **до** будь-яких
змін на VPS. Помилка в Actions назве лише змінні, яких бракує (значення
ніколи не виводяться).

Обмеження: значення не можуть містити одинарну лапку `'` і переносів рядка.

### Як додати або змінити налаштування

1. GitHub → Settings → Environments → `production` → змініть Secret або Variable.
2. Застосуйте: GitHub → **Actions → CI/CD → Run workflow** → гілка `main`
   → **Run workflow**. Поточна версія передеплоїться з новими налаштуваннями,
   новий коміт не потрібен.

### Як додати нову змінну в код

1. Додайте ключ у `.env.example` з коментарем.
2. Пропишіть його в `.github/workflows/ci-cd.yml`, у кроці
   «Render .env from GitHub settings»:
   `NAME: ${{ secrets.NAME }}` або `NAME: ${{ vars.NAME }}`.
3. Якщо змінна обов'язкова, додайте її в `REQUIRED` у `scripts/ci/render-env.sh`.
4. Задайте значення в GitHub (див. вище) **до** мержу.

Якщо забути крок 2, CI впаде на кроці «Deploy maps every .env.example key».

## Одноразове налаштування

### 1. SSH-ключ для деплою

Локально:

```bash
ssh-keygen -t ed25519 -f coinsave-deploy -N "" -C "github-actions-deploy"
```

- вміст `coinsave-deploy.pub` додати на VPS у `~/.ssh/authorized_keys`
  користувача, від імені якого йде деплой;
- вміст `coinsave-deploy` (приватний ключ) додати в GitHub як Secret
  `VPS_SSH_KEY` (див. далі). Після цього локальні файли ключа можна видалити.

### 2. Доступ до VPS у GitHub (Environment `production` → Secrets)

| Назва | Значення |
|---|---|
| `VPS_HOST` | IP або домен VPS, напр. `176.117.78.135` |
| `VPS_USER` | Користувач на VPS |
| `VPS_SSH_KEY` | Приватний ключ з кроку 1 |
| `VPS_APP_DIR` | Повний шлях до репозиторію на VPS, напр. `/home/<user>/coin-save-api` |
| `VPS_PORT` | Лише якщо SSH не на 22-му порту |

За бажанням: Environment `production` → **Required reviewers**. Тоді кожен
деплой чекатиме вашого підтвердження.

### 3. Захист гілки main (обов'язково)

Після мержу тести вдруге не запускаються, тож у `main` має потрапляти
лише перевірений код. GitHub → **Settings → Branches → Add branch ruleset**
(або **Add rule**) для `main`:

- **Require a pull request before merging**, тобто без прямих пушів у `main`;
- **Require status checks to pass** → додати `check`;
- **Require branches to be up to date before merging**: PR перевіряється
  разом з актуальним `main`, тож змерджиться рівно те, що пройшло тести.

### 4. VPS

- встановлені Docker з compose-плагіном і `git`;
- відкриті порти 80 і 443 (TCP, а 443 ще й UDP для HTTP/3);
- користувач у групі `docker`, тобто `docker ps` працює без `sudo`;
- репозиторій склонований у `VPS_APP_DIR`, на гілці `main`;
  `git pull` працює без пароля (deploy key або SSH-ключ на GitHub);
- образ у GHCR приватний: CI логіниться в реєстр сам на час деплою, на VPS
  нічого зберігати не треба.

## База даних (Postgres на VPS)

Сервіс `db` (Postgres 17) у `docker-compose.prod.yml`: поруч з API, тож
запит до бази коштує <1 мс замість ~100 мс до Neon, і бази, що «засинає»,
більше немає. Порт назовні не відкритий, дані лежать у томі `pg-data`.

\* **Бекапи.** Сервіс `db-backup` робить `pg_dump` щоночі о 01:00 UTC і
одразу при старті. Локально в томі `db-backups` зберігаються 7 останніх
дампів. Якщо задано `BACKUP_S3_*`, кожен дамп копіюється в S3-сумісне
сховище; копії, старші за 30 днів, видаляються. Без цього бекапи лежать
**тільки на самому VPS**: загине VPS — загинуть і вони. Тому зовнішнє
сховище наполегливо рекомендоване. Як налаштувати Cloudflare R2
(безкоштовно до 10 ГБ):

1. Cloudflare → R2 → Create bucket `coinsave-backups`.
2. R2 → Manage API tokens → Create token з правом **Object Read & Write**
   на цей бакет. Звідти взяти Access Key ID, Secret Access Key і endpoint.
3. Задати `BACKUP_S3_*` у GitHub (таблиця вище) і запустити Run workflow.
4. Перевірити:
   `docker compose -f docker-compose.prod.yml logs db-backup | grep backup:`
   має бути `backup: copied to offsite:coinsave-backups`.

**Відновлення з бекапу** (API на час відновлення зупиняється):

```bash
cd <VPS_APP_DIR>
./scripts/db/restore.sh                                  # список дампів
./scripts/db/restore.sh coinsave-2026-10-08T010000Z.dump # відновити
```

Щоб відновити з копії в R2, спершу покладіть файл у том
(`docker compose -f docker-compose.prod.yml cp <file> db-backup:/backups/`).

### Переїзд з Neon (одноразово)

1. GitHub: задати `POSTGRES_PASSWORD`, а за бажанням і `BACKUP_S3_*`.
   `DATABASE_URL` поки **не міняти**: API ще працює з Neon.
2. Змерджити PR із базою. Деплой підніме порожню `db` і `db-backup`.
3. На VPS у тихий час (усе, що запишуть у Neon після дампу, не переїде):
   ```bash
   cd <VPS_APP_DIR>
   ./scripts/db/import-from-neon.sh '<рядок підключення Neon>'
   ```
   Скрипт порівнює кількість рядків у Neon і на VPS; вони мають збігтися.
4. GitHub: `DATABASE_URL` =
   `postgresql://coinsave:<POSTGRES_PASSWORD>@db:5432/coinsave`
   → Actions → CI/CD → Run workflow.
5. Перевірити застосунок. Neon не видаляти 1–2 тижні: це запасний варіант
   (повернення: старий `DATABASE_URL` → Run workflow).

## AI: локальна модель (Ollama) — опційна

Вимкнена за замовчуванням. Сервіс `ollama` у `docker-compose.prod.yml` має
профіль `ai`, і `deploy.sh` запускає його лише тоді, коли в `.env` задано
`OLLAMA_BASE_URL`. Без неї AI працює тільки з ключами користувачів (BYOK),
а запит без ключа повертає `AI_PROVIDER_NOT_CONFIGURED`.

Увімкнути (VPS з ≥ 8 ГБ RAM: модель займає до ~1.5 ГБ під час відповіді):
Variable `OLLAMA_BASE_URL` = `http://ollama:11434` → Actions → CI/CD → Run
workflow. При першому старті завантажується образ і `OLLAMA_MODEL` (~1 ГБ
для `gemma3:1b`) у volume `ollama-models`; доти виклики через неї повертають
`AI_PROVIDER_ERROR`. Ліміти: `mem_limit: 2g`, `cpus: 2`.

Вимкнути: видалити `OLLAMA_BASE_URL` → Run workflow; наступний деплой API
зупинить і видалить контейнер (модель лишиться у volume).

Перевірка на VPS (лише коли увімкнено):

```sh
docker compose -f docker-compose.prod.yml --profile ai logs --tail 20 ollama
docker compose -f docker-compose.prod.yml --profile ai exec ollama ollama list
```

## Фронтенд (репо coin-save-app)

Його CI збирає `ghcr.io/stanislav-kozak/coin-save-app:{main,<sha>}` і
деплоїть через SSH у **цю** папку (`VPS_APP_DIR` бекенду). Клон фронтового
репо на VPS не потрібен. У репо coin-save-app потрібні власні Secrets
`VPS_HOST`, `VPS_PORT`, `VPS_USER`, `VPS_APP_DIR` (той самий шлях, що й
тут) і `VPS_SSH_KEY` (бажано окремий ключ, доданий у той самий
`authorized_keys`). `.env` фронтовий деплой не чіпає: секрети бекенду
фронту не потрібні.

## Домен і пошта (coinsavekeeper.com)

DNS у Cloudflare:

| Тип | Ім'я | Значення | Proxy |
|---|---|---|---|
| A | `app` | `176.117.78.135` | DNS only (сіра хмарка) |
| A | `dev` | `176.117.78.135` | DNS only (коли з'явиться dev-оточення) |
| A | `@` | `176.117.78.135` | DNS only (Caddy редіректить на `app`) |
| A | `www` | `176.117.78.135` | DNS only (Caddy редіректить на `app`) |

«DNS only» потрібне, щоб Caddy сам отримав сертифікат Let's Encrypt.
Якщо пізніше ввімкнути проксі Cloudflare (помаранчева хмарка), обов'язково
поставте **SSL/TLS → Full (strict)**. З режимом «Flexible» сайт піде в
нескінченний редирект.

HTTPS обслуговує Caddy (`caddy/Caddyfile`): `/api/*` і `/socket.io/*` йдуть
на бекенд, решта — на фронтенд (`web`). Доступ по голому IP
перенаправляється на HTTPS і не працює, використовуйте домен.

`coinsavekeeper.com` і `www.coinsavekeeper.com` лише постійно (301)
редіректять на `app.coinsavekeeper.com`: корінь на `/en`, інші шляхи зберігаються.
Сертифікати для них Caddy отримає, щойно їхні A-записи вкажуть на VPS; до того
в логах Caddy будуть помилки видачі для цих імен, на `app` це не впливає.

Пошта, Resend:

1. Resend → **Domains → Add domain** → `coinsavekeeper.com`.
2. Записи, які покаже Resend (DKIM `resend._domainkey`, MX і SPF на `send`),
   додати в Cloudflare з **DNS only**.
3. Натиснути **Verify** і дочекатися статусу «Verified».
4. У GitHub задати Variable
   `MAIL_FROM` = `CoinSave <noreply@coinsavekeeper.com>` і запустити
   **Run workflow**.

Увага: усі auth-cookie мають прапорець `Secure`. Тому логін у браузері
працює лише через HTTPS на домені, а не через `http://<IP>`.

## Відкат і аварійні ситуації

**Повернути попередню версію коду.** На VPS:

```bash
cd <VPS_APP_DIR>
docker login ghcr.io -u <github-user>   # пароль: GitHub token з правом read:packages
./deploy.sh api <sha-попереднього-коміту>   # sha видно в історії main або в Actions
# фронтенд так само: ./deploy.sh web <sha коміту coin-save-app>
docker logout ghcr.io
```

Або зробіть revert-коміт у `main`: він задеплоїться сам.

**Повернути попередній .env:**

```bash
cd <VPS_APP_DIR>
cp .env.bak .env && docker compose -f docker-compose.prod.yml up -d
```

Потім виправте значення в GitHub, інакше наступний деплой знову його перезапише.

**Деплой червоний.** Відкрийте Actions → запуск, що впав → крок, що впав:

- «Render .env…»: бракує налаштування в GitHub (назва буде в помилці);
- «ssh-action»: перевірте `VPS_*` secrets, SSH-ключ у `authorized_keys`
  і що на VPS працює `git pull`;
- «API did not become healthy»: нижче будуть перші й останні логи контейнера
  (справжня помилка — у перших). Часті причини: неправильний `DATABASE_URL`,
  обов'язкова змінна з порожнім чи неправильним значенням, закінчився диск;
- «Only … MB free on the Docker disk»: на VPS менше 2 ГБ вільного місця.
  Деплой зупинився, нічого не змінивши (див. «Місце на диску»).

**Міграція впала (`P3009` у логах API).** Prisma не застосовує нові міграції,
поки в базі записана невдала. Текст помилки:

```bash
docker compose -f docker-compose.prod.yml exec -T db psql -U coinsave -d coinsave \
  -c "select migration_name, logs from _prisma_migrations where finished_at is null and rolled_back_at is null;"
```

Усуньте причину. Якщо міграція нічого не встигла створити (Postgres виконує її
однією транзакцією), позначте її відкоченою і перезапустіть API — вона
застосується знову:

```bash
docker compose -f docker-compose.prod.yml run --rm --no-deps -T --entrypoint "" api \
  npx prisma migrate resolve --rolled-back <назва_міграції>
docker compose -f docker-compose.prod.yml restart api
```

**Місце на диску.** Повний диск ламає Postgres (так впав деплой 2026-12-21).
`deploy.sh` перед деплоєм вимагає ≥ 2 ГБ вільного місця (за потреби спершу
чистить кеш збірки Docker), а після успішного деплою лишає 3 останні образи
застосунку (поточний і два для відкату). Що займає місце і як звільнити:

```bash
df -h /
docker system df
docker builder prune -f                 # кеш збірок, безпечно
journalctl --disk-usage && journalctl --vacuum-size=200M
```

Розмір системного журналу обмежений один раз на сервері:

```bash
mkdir -p /etc/systemd/journald.conf.d
printf '[Journal]\nSystemMaxUse=500M\n' > /etc/systemd/journald.conf.d/size.conf
systemctl restart systemd-journald
```

**Подивитися стан на VPS:**

```bash
docker compose -f docker-compose.prod.yml ps
docker compose -f docker-compose.prod.yml logs --tail=100 api   # 5xx-помилки логуються тут
docker compose -f docker-compose.prod.yml logs db-backup | grep backup:   # останні бекапи
docker compose -f docker-compose.prod.yml exec -T api wget -qO- http://localhost:3000/api/health  # напряму в API
curl -s https://app.coinsavekeeper.com/api/health                                             # через Caddy і HTTPS
docker compose -f docker-compose.prod.yml logs --tail=50 caddy   # проблеми з сертифікатом видно тут
```
