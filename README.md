# Timer Bar — Электронная книга отзывов

Веб-страница «Книга отзывов и предложений» для гостей **Timer Bar**
(Анапа, ул. Промышленная, 3). Гость сканирует QR → оставляет обращение →
оно сохраняется в базу D1 (`timerbar-db`, таблица `feedback`) и, если
настроен канал, мгновенно уходит владельцу (Telegram / MAX / Email / Webhook).

**Состояние.** Готово всё: сервер (`/api/feedback`, проверки, антиспам, D1,
каналы) и страница книги отзывов по макету TABLO (26.12): белый фон, шрифт
Manrope локально, оранжевая кнопка #FF9257, состояния формы, окно «Спасибо!».
Страница отправляет обращения на `/api/feedback` — без демо-режима и без
mailto-фолбэка.

## Структура проекта

```
timerbar-feedback/
├── index.html                    ← страница «Отзывы и предложения» (по макету TABLO)
├── style.css                     ← стили по макету TABLO (светлая тема, Manrope)
├── script.js                     ← клиентская логика формы (отправка на /api/feedback)
├── config.example.json           ← шаблон клиентской настройки (только endpoint)
├── wrangler.toml                 ← настройки Cloudflare Pages + привязка D1
├── migrations/
│   └── 0001_feedback.sql         ← таблица feedback и индексы
├── functions/
│   └── api/
│       ├── feedback.js           ← Pages Function: POST /api/feedback
│       └── [[path]].js           ← любой другой путь под /api/ → 404 JSON
├── assets/
│   ├── logo.png                  ← логотип Timer Bar (favicon)
│   └── fonts/                    ← Manrope локально (кириллица + латиница, woff2)
├── qr/                           ← QR-коды и макеты для печати (A5/A6)
└── README.md
```

## API `POST /api/feedback`

Принимает JSON (UTF-8), максимум **10 КБ**. Только с того же адреса, что и
страница: если заголовок `Origin` есть и не совпадает с хостом запроса —
ответ `403 forbidden_origin` (заголовка `Access-Control-Allow-Origin: *` нет).
Другие методы — `405 method_not_allowed`, `OPTIONS` с того же адреса — `204`.

### Поля запроса

| Поле | Обязательное | Правила |
| --- | --- | --- |
| `name` | да | 2–100 символов |
| `phone` | да | российский или международный номер; цифры нормализуются (10–15 цифр), в базу пишется `+7…` / `+…` |
| `type` | да | `complaint` (жалоба), `suggestion` (предложение), `gratitude` (благодарность), `review` (отзыв) |
| `typeLabel` | нет | подпись типа; если не передана — подставляется русская |
| `message` | да | 10–5000 символов |
| `consent` | да | согласие на обработку данных, строго `true` |
| `createdAt` | нет | время на клиенте (ISO), совместимость со старой формой; в базу пишется серверное время |
| `source` | нет | объект `{url, referrer, ua, lang}`, сохраняется в `feedback.source` как JSON |
| `website` | нет | ловушка-приманка: если заполнена — спам |
| `formStartedAt` | нет | метка времени открытия формы (мс); если число и прошло меньше 3 секунд — спам |
| `turnstileToken` | нет | токен Cloudflare Turnstile (проверяется только если задан `TURNSTILE_SECRET`) |

### Ответы

| Код | Тело | Когда |
| --- | --- | --- |
| `200` | `{ "ok": true, "status": "accepted", "message": "Спасибо! Обращение принято." }` | обращение сохранено (даже если канал не настроен или ответил ошибкой) |
| `400` | `{ "ok": false, "error": "validation", "details": { "name": "…", "consent": "…" } }` | поля не прошли проверку; `details` — понятные сообщения по полям |
| `400` | `{ "ok": false, "error": "spam_detected", … }` | сработала ловушка-поле или ловушка времени; запись сохраняется со статусом `spam` |
| `400` | `{ "ok": false, "error": "turnstile_failed", … }` | не пройдена проверка Turnstile |
| `400` | `{ "ok": false, "error": "invalid_json", … }` | тело не JSON или не объект |
| `403` | `{ "ok": false, "error": "forbidden_origin", … }` | чужой `Origin` |
| `405` | `{ "ok": false, "error": "method_not_allowed", … }` | не POST и не OPTIONS |
| `404` | `{ "ok": false, "error": "not_found", … }` | такого пути под `/api/` нет |
| `413` | `{ "ok": false, "error": "payload_too_large", … }` | тело больше 10 КБ |
| `429` | `{ "ok": false, "error": "rate_limited", … }` | больше 10 обращений за 10 минут с одного IP |
| `500` | `{ "ok": false, "error": "server_error", … }` | база недоступна или запись не удалась (подробности — только в логах) |

### Защита от спама

- **Ловушка-поле `website`**: непустая → `400 spam_detected`, строка в базе со статусом `spam`.
- **Ловушка времени `formStartedAt`**: передано число и с открытия формы прошло меньше 3000 мс → `400 spam_detected`, строка `spam`.
- **Частота**: не больше 10 принятых обращений за 10 минут с одного IP. IP хранится только как SHA-256-хэш с солью (`IP_HASH_SALT`, иначе `SESSION_SECRET`), сам IP не сохраняется и не логируется. Спам-строки в лимит не входят. Превышение → `429 rate_limited`.
- **Cloudflare Turnstile** (по желанию): если задан `TURNSTILE_SECRET`, обязателен токен `turnstileToken`; если секрет не задан — проверка пропускается.

## База данных: таблица `feedback`

База D1 `timerbar-db` (создана в Cloudflare, привязка в `wrangler.toml`:
`binding = "DB"`, `database_id = "ec41c1b7-3d7b-400c-a4cf-233eb0642da8"`).
Это та же база, что у нового сайта; таблица книги отзывов — `feedback`.

| Колонка | Тип | Что |
| --- | --- | --- |
| `id` | INTEGER, авто | номер обращения |
| `created_at` | TEXT | когда принято (ISO, UTC) |
| `type` | TEXT | `complaint` / `suggestion` / `gratitude` / `review` |
| `name`, `phone`, `message` | TEXT | обращение |
| `consent` | INTEGER | 1 — согласие получено |
| `source` | TEXT | JSON `{url, referrer, ua, lang}` |
| `status` | TEXT | `pending` — ждёт отправки, `sent` — отправлено, `failed` — канал ответил ошибкой, `spam` — спам |
| `channel` | TEXT | `none` / `email` / `max` / `telegram` / `webhook` |
| `sent_at` | TEXT | когда отправлено (ISO) |
| `error` | TEXT | короткая причина: `channel_not_configured`, `webhook_http_500` и т. п. |
| `ip_hash` | TEXT | SHA-256-хэш IP с солью (для лимита частоты) |

Индексы: `idx_feedback_ip_created (ip_hash, created_at)` — для лимита частоты,
`idx_feedback_created (created_at)` — для просмотра в админке.

### Миграция

```bash
# Локально (для wrangler pages dev; база в отдельной папке, чтобы не попала в репозиторий)
wrangler d1 execute timerbar-db --local --file=migrations/0001_feedback.sql --persist-to .wrangler/state

# Удалённо (перед первой выкладкой с сохранением в базу)
wrangler d1 execute timerbar-db --file=migrations/0001_feedback.sql --remote
```

## Каналы уведомлений и переменные окружения

Все настройки — в Cloudflare Dashboard → Workers & Pages → `timerbar-feedback`
→ Settings → Variables and Secrets (или `wrangler pages secret put ИМЯ`).
В репозитории секретов нет.

| Переменная | Секрет | Обязательна | Что |
| --- | --- | --- | --- |
| `CHANNEL` | нет | нет | `none` (по умолчанию) / `email` / `max` / `telegram` / `webhook` |
| `DB` | — | привязка | привязка D1 из `wrangler.toml` |
| `RESEND_API_KEY` | да | для `email` | ключ Resend |
| `EMAIL_TO` | нет | для `email` | кому слать (можно несколько через запятую) |
| `EMAIL_FROM` | нет | нет | отправитель; по умолчанию `onboarding@resend.dev` |
| `MAX_BOT_TOKEN` | да | для `max` | токен бота MAX |
| `MAX_CHAT_ID` | нет | для `max` | чат получателя в MAX |
| `TELEGRAM_BOT_TOKEN` | да | для `telegram` | токен бота Telegram (@BotFather) |
| `TELEGRAM_CHAT_ID` | нет | для `telegram` | чат получателя в Telegram |
| `WEBHOOK_URL` | да | для `webhook` | адрес, куда POST JSON |
| `TURNSTILE_SECRET` | да | нет | ключ Cloudflare Turnstile; без него проверка не делается |
| `IP_HASH_SALT` | да | нет | соль для хэша IP; если не задана — берётся `SESSION_SECRET`, иначе постоянная строка |
| `SESSION_SECRET` | да | нет | запасная соль для хэша IP |

Поведение:

- `CHANNEL=none` — обращения только копятся в D1 со статусом `pending`, гость получает `200 accepted`.
- Канал выбран, но его переменные не заданы — обращение сохранено, `status = pending`, `error = channel_not_configured`, гость получает `200 accepted`.
- Канал ответил ошибкой (или не ответил за 8 секунд) — `status = failed`, `error` с короткой причиной (`telegram_http_500`, `email_http_403`, `webhook_timeout`…), гость всё равно получает `200 accepted`.
- Успешная отправка — `status = sent`, `sent_at` заполнено, `error` пусто.

Текст уведомления: тип (русская подпись), имя, телефон, сообщение, дата и время
по Москве, ссылка-источник и откуда пришёл гость. Webhook получает JSON
`{ event: "feedback.created", text, feedback: { id, created_at, type, typeLabel, name, phone, message, consent, source } }`.

Логи приложения не содержат персональных данных: только `id`, статус, канал и
первые 12 символов хэша IP.

## Проверить локально

Нужен `wrangler` (Node.js). Из папки `timerbar-feedback`:

```bash
# 1. Применить миграцию в локальную базу
wrangler d1 execute timerbar-db --local --file=migrations/0001_feedback.sql --persist-to .scratch/d1

# 2. Поднять страницу с функцией и локальной базой
wrangler pages dev . --d1 DB --persist-to .scratch/d1 --port 8788

# 3. Проверить запрос (должен вернуть 200 accepted)
curl -i -X POST http://localhost:8788/api/feedback \
  -H "Content-Type: application/json" \
  -H "Origin: http://localhost:8788" \
  -d '{"name":"Иван","phone":"+7 918 499-01-01","type":"review","message":"Всё очень понравилось, спасибо!","consent":true,"source":{"url":"http://localhost:8788/"}}'

# 4. Посмотреть, что легло в базу
wrangler d1 execute timerbar-db --local --persist-to .scratch/d1 \
  --command "SELECT id, created_at, type, name, status, channel, error, substr(ip_hash,1,12) AS ip FROM feedback ORDER BY id DESC"
```

Для проверки канала можно подставить `CHANNEL=webhook` и `WEBHOOK_URL` на
локальный приёмник (например, `http://127.0.0.1:8789/hook`) в `.dev.vars`
(файл в `.gitignore`, в git не коммитить).

## Выложить

Проект Cloudflare Pages `timerbar-feedback` уже создан, адрес
`timerbar-feedback.pages.dev` пока не работает — его открывает выкладка.

```bash
# 1. Миграция в удалённой базе (один раз, перед первой выкладкой)
wrangler d1 execute timerbar-db --file=migrations/0001_feedback.sql --remote

# 2. Секреты и переменные (пример для Telegram; значения — настоящие)
wrangler pages secret put TELEGRAM_BOT_TOKEN --project-name timerbar-feedback
wrangler pages secret put TELEGRAM_CHAT_ID --project-name timerbar-feedback
wrangler pages secret put IP_HASH_SALT --project-name timerbar-feedback
# CHANNEL=telegram — обычная переменная в Dashboard (или через Dashboard → Variables)

# 3. Выкладка
wrangler pages deploy . --project-name timerbar-feedback --branch main
```

Пока `CHANNEL` не задан (или `none`), обращения просто копятся в D1 — сайт
можно выкладывать и до подключения каналов.

## Как подключить каналы

### Telegram

1. `@BotFather` → `/newbot` → токен `TELEGRAM_BOT_TOKEN`.
2. Напишите боту сообщение, откройте `https://api.telegram.org/bot<TOKEN>/getUpdates` и возьмите `chat.id` — это `TELEGRAM_CHAT_ID`.
3. `CHANNEL=telegram`, `TELEGRAM_BOT_TOKEN`, `TELEGRAM_CHAT_ID`.

### MAX

1. Токен бота и ID чата — `MAX_BOT_TOKEN` и `MAX_CHAT_ID`.
2. `CHANNEL=max`. Запрос идёт на `https://botapi.max.ru/messages` (как на новом сайте); на живом токене ещё не проверялось.

### Email (Resend)

1. Ключ на [resend.com](https://resend.com) — `RESEND_API_KEY`.
2. `EMAIL_TO` — кому слать, `EMAIL_FROM` — отправитель (по умолчанию `onboarding@resend.dev`; свой домен — после его подтверждения в Resend).
3. `CHANNEL=email`.

### Webhook

```bash
CHANNEL=webhook
WEBHOOK_URL=https://your-n8n.com/webhook/...
```

Function отправляет POST JSON на указанный адрес.

## Страница книги отзывов

Сделана по макету TABLO (`content/export/reviews` в проекте): белый фон,
шрифт **Manrope** локально (файлы `assets/fonts/manrope-cyrillic.woff2` и
`manrope-latin.woff2`, подключены через `@font-face` в `style.css`, внешних
загрузок шрифтов нет), оранжевая кнопка #FF9257, скругления 5.

- Шапка: «Timer Bar» слева, «← Вернуться на сайт» справа. Адрес ссылки —
  константа `SITE_URL` в `script.js` (пока `https://timerbar-site.pages.dev/`).
- Форма: Имя, Телефон, Тип обращения, Опишите ситуацию (счётчик `0 / 2000`,
  у предела красный), чекбокс согласия со ссылкой «политикой конфиденциальности»
  (В-12: страницы пока нет — по клику уведомление «Страница политики
  конфиденциальности скоро появится.»).
- Отправка: `POST /api/feedback` (константа `ENDPOINT` в `script.js`).
  Поля запроса: `name`, `phone`, `type` (`complaint`/`suggestion`/`gratitude`/`review`),
  `typeLabel`, `message`, `consent: true`, `website` (скрытая ловушка, пустая),
  `formStartedAt` (`Date.now()` при загрузке страницы), `createdAt`,
  `source: {url, referrer, ua, lang}`.
- Состояния: ошибки полей (красные рамки и подписи), «Нужно согласие на
  обработку данных» под чекбоксом, отправка (кнопка неактивна #E6E1DC,
  «Отправляем…», поля заполнены), ошибка отправки (красная строка под кнопкой
  с телефоном), ошибка 400 с `details` — тексты под полями, 429 — сообщение
  сервера. Успех — окно «Спасибо!» (затемнение #100C09, окно 480); форма
  очищается при закрытии. Без ответа сервера успех не показывается.
- Контакты под формой: +7 (86133) 3-99-99, Пн–Чт 12:00–00:00 · Пт–Сб 12:00–02:00 ·
  Вс 12:00–00:00, г. Анапа, ул. Промышленная, 3.
- **Логотип**: `assets/logo.png` (квадрат ≥ 300×300).
- **QR-коды и макеты для печати**: папка `qr/` (A5, A6, PNG/SVG).
  Текущий адрес в QR: `https://timerbar-feedback.pages.dev` — после выкладки
  его стоит проверить и при смене адреса перегенерировать QR.

## Чек-лист запуска

- [x] Серверная часть: `/api/feedback`, проверки, антиспам, D1, каналы
- [x] Миграция `migrations/0001_feedback.sql`
- [x] `wrangler.toml` с привязкой D1
- [ ] Применить миграцию в удалённой базе (`--remote`)
- [ ] Выложить проект `timerbar-feedback` в Cloudflare Pages
- [ ] Выбрать канал и задать его переменные/секреты
- [x] Страница и форма по макету Дизайнера (TABLO, Manrope локально)
- [ ] Проверить отправку с телефона по QR и распечатать наклейки A5/A6
- [x] Ссылка на книгу отзывов в новом сайте и раздел «Отзывы» в админке
- [ ] Выложить обновлённую страницу книги отзывов в Cloudflare Pages

## Лицензия

Проект сделан для Timer Bar (Анапа). Свободное использование при
сохранении атрибуции.
