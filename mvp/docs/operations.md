# Запуск и эксплуатация

## Локальный запуск

Требования: Node.js 22, npm, PostgreSQL 16. Для комплектного окружения — Docker Compose; для полного виджета — Chatwoot с PostgreSQL/pgvector и Redis.

Из корня репозитория:

```bash
npm ci
cp .env.example .env
```

Заполнить `.env` по таблице ниже. Для локального HTTP указать `APP_BASE_URL=http://127.0.0.1:3481`. В `DATABASE_URL` использовать пользователя `support`, БД `support`, порт `5481` и пароль из `POSTGRES_PASSWORD`; специальные символы пароля в URL кодировать.

```bash
docker compose --env-file .env up -d postgres
npm run check
npm test
npm run dev
```

Открыть `http://127.0.0.1:3481`. Приложение при старте создаёт и дополняет схему БД. Без Chatwoot работает резервный чат; интеграции требуют действительных ключей. `npm run dev` читает `.env`, а `npm start` ожидает уже переданные переменные окружения.

## Переменные окружения

Начальный шаблон — [`.env.example`](../../.env.example). Здесь перечислены настройки реализации; [проектный справочник](config-reference.md) содержит также параметры будущих этапов.

| Переменные | Назначение |
| --- | --- |
| `APP_BASE_URL`, `HOST`, `PORT` | Внешний origin, адрес и порт приложения; стандартный порт 3481 |
| `DATABASE_URL`, `POSTGRES_PASSWORD` | Подключение приложения и пароль БД в корневом Compose |
| `ADMIN_TOKEN` | Ключ технической панели |
| `SESSION_SECRET` | Подпись сессии и ключ поисковых HMAC; сохранять стабильным между релизами |
| `LLM_API_BASE`, `LLM_API_KEY` | OpenAI-совместимый endpoint Cloud.ru и ключ |
| `LLM_MODEL_AGENT1` | Модель; в шаблоне `GigaChat/GigaChat-3-Pro` |
| `LLM_INPUT_RUB_PER_MILLION`, `LLM_OUTPUT_RUB_PER_MILLION` | Тарифы, рубли за миллион токенов |
| `LLM_DAY_BUDGET_KOP` | Дневной бюджет в копейках |
| `ESSE_API_BASE`, `ESSE_API_TOKEN` | Admin API ESSE; в шаблоне стенд DEVY |
| `YOOKASSA_MCP_URL`, `YOOKASSA_MCP_TOKEN`, `YOOKASSA_SHOP_ID` | MCP endpoint, ключ и ожидаемый ID магазина |
| `ESSE_RESEND_ENABLED` | Разрешение внешней повторной отправки; по умолчанию `false` |
| `CHATWOOT_BASE_URL` | Внутренний адрес Chatwoot, обычно `http://127.0.0.1:3482` |
| `CHATWOOT_ACCOUNT_ID`, `CHATWOOT_INBOX_ID`, `CHATWOOT_BOT_ID` | Идентификаторы разрешённого канала и бота |
| `CHATWOOT_BOT_TOKEN`, `CHATWOOT_WEBHOOK_SECRET` | Ключ AgentBot и секрет подписи вебхука |
| `CHATWOOT_WEBSITE_TOKEN` | Публичный идентификатор Website inbox |

`DATABASE_URL`, `ADMIN_TOKEN`, `SESSION_SECRET` и `LLM_API_KEY` обязательны при старте и должны иметь длину не менее 16 символов. Секреты генерировать случайными и хранить вне Git.

## Chatwoot и виджет

[Compose](../deploy/chatwoot.compose.yml) запускает Rails на loopback 3482, Sidekiq, pgvector/PostgreSQL и Redis. Образ Chatwoot закреплён digest. Конфигурацию дополняют [bootstrap](../deploy/chatwoot-bootstrap.rb) и [initializer перехвата](../deploy/chatwoot-agent-guard.rb), который должен оставаться подключённым к Rails.

Для новой установки подготовить отдельный закрытый env-файл Chatwoot с `POSTGRES_PASSWORD`, `REDIS_PASSWORD`, `SECRET_KEY_BASE`, внешним `FRONTEND_URL`, `CW_ADMIN_PASSWORD` (минимум 12 символов), `CW_ADMIN_EMAIL` и `CHATWOOT_WEBHOOK_URL`. Необязательный `CHATWOOT_WEBHOOK_SECRET` должен содержать минимум 24 символа; при отсутствии bootstrap использует секрет бота. `CHATWOOT_ENV_FILE` задавать абсолютным путём: Compose использует его для Rails и Sidekiq. Порядок запуска: БД и Redis → `rails db:chatwoot_prepare` → bootstrap через `rails runner /app/chatwoot-bootstrap.rb` → Rails и Sidekiq. Команды подготовки указаны в начале Compose-файла.

Bootstrap создаёт аккаунт, Website inbox, администратора и AgentBot без отправки писем. Результат с токенами сохраняется в `/app/storage/bootstrap.json`; значения переносятся в закрытое окружение приложения. Файл результата не публиковать. Вебхук бота ведёт на `https://<домен>/hooks/chatwoot` с согласованным секретом подписи.

Перед первым запуском Compose выполнить `python3 prepare-chatwoot-branding.py` из папки с файлами развёртывания: скрипт создаёт шаблоны `chatwoot-vueapp.html.erb` и `chatwoot-widget.html.erb` из закреплённого образа, необходимые для bind mount. Образ должен быть заранее загружен. Стили и шрифты `/brand/*` должны быть доступны через Caddy. Порядок обновления и откат описаны в [оформлении ЭССЕ](../deploy/branding.md).

Для API Chatwoot через внешний HTTPS используется заголовок `api-access-token`: внешний прокси отбрасывает заголовки с подчёркиванием. Подключение виджета описано [отдельно](../deploy/website-widget.md).

## Текущая установка

| Компонент | Расположение |
| --- | --- |
| Релизы приложения | `~/stands/esse-ai-support/releases/` |
| Текущий релиз | `~/stands/esse-ai-support/current` — символическая ссылка |
| Окружение приложения | `~/stands/esse-ai-support/app.env` |
| Ключ панели | `~/stands/esse-ai-support/staff.env` |
| Пользовательский юнит | `esse-ai-support.service`, порт 3481 |
| PostgreSQL приложения | Compose-проект `esse-ai-support`, loopback 5481 |
| Конфигурация Chatwoot | `~/stands/esse-ai-support/chatwoot-config/` |
| Chatwoot | Compose-проект `esse-support-chatwoot`, loopback 3482 |
| Маршрутизация | `/etc/caddy/sites/ai-support.caddy` |

Caddy направляет страницу поддержки, статику приложения, его API и webhook на 3481, остальные маршруты — на Chatwoot. Шаблоны [Caddy](../deploy/ai-support.caddy) и [systemd](../deploy/esse-ai-support.service) находятся в репозитории. Данные приложения, Chatwoot и Redis хранятся в отдельных Docker volumes.

## Обновление и откат

1. Выполнить `npm ci`, `npm run check` и `npm test` для нового коммита.
2. Подготовить отдельную папку релиза с исходниками и зависимостями, не копируя `.context`, `.git` и локальные секреты. Сохранить путь к внешнему env-файлу.
3. Перед изменениями схемы сделать резервную копию БД. При старте выполняется `migrate()` из `db.ts`; отдельного инструмента отката миграций нет.
4. Переключить `current` на новый релиз и перезапустить только `esse-ai-support`. На существующем стенде перезапуск и изменения конфигурации согласовываются с владельцем.
5. Проверить `/healthz`, вход сотрудника, очередь и тестовый диалог. При откате вернуть ссылку на предыдущий релиз и перезапустить приложение, предварительно проверив совместимость схемы.

Слияние Git само по себе не обновляет развёрнутый релиз. Не удалять Docker volumes при обновлении. Резервное копирование должно охватывать обе базы PostgreSQL, хранилище вложений Chatwoot, закрытые env-файлы и конфигурацию; автоматическое резервное копирование этим репозиторием не настраивается.

## Диагностика

```bash
curl --fail https://ai-support.essedon.ru/healthz
systemctl --user status esse-ai-support --no-pager
journalctl --user -u esse-ai-support -n 100 --no-pager
```

`/healthz` проверяет приложение и его БД; доступность GigaChat, ESSE и MCP смотреть в `/staff`. Там же видны очередь, расход и аудит конкретного дела.

| Симптом | Что проверить |
| --- | --- |
| Процесс не запускается | Обязательные env-переменные, длину ключей, подключение PostgreSQL |
| Поиск недоступен | Статус ESSE, время обновления индекса, адрес и токен Admin API |
| Заказ уходит сотруднику | Причину заявки: `shop_unverified`, несовпадение платежа, состояние билета или отключённую отправку |
| Бот не отвечает | Режим `human`, остаток бюджета, очередь, Rails/Sidekiq, подпись и account/inbox вебхука |
| После таймаута осталась операция | Сверить внешний результат вручную; не повторять POST вслепую |

Внешние проверки с отправкой писем выполнять на заранее согласованном адресе. Для обычной проверки разработки достаточно TypeScript и автоматических тестов с подменёнными транспортами. Подробный предыдущий прогон — в [отчёте](checks/orders-chatwoot.md).