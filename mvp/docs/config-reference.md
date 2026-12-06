# Справочник настроек

[Этапы MVP](stages/README.md)

Все числа и переключатели из ТЗ в одном месте. Это единственный источник значений: в других документах они приводятся для пояснения. Хранятся в версионируемой конфигурации в БД (`config_versions`), изменение пишется в журнал. Колонка «Статус»: **решено** — задано пользователем, **предложение** — значение ТЗ, которое нужно подтвердить.

## Деньги и возвраты

| Ключ | Значение | Статус | Описание |
| --- | --- | --- | --- |
| `refund.auto.order_limit_kop` | 180000 | решено | Лимит автовозврата на заказ, 1800 ₽ |
| `refund.auto.day_limit_kop` | 550000 | решено | Лимит автовозвратов в день, 5500 ₽ |
| `refund.auto.grounds` | `voluntary_refusal`, `organizer_change` | решено | Только случаи закона о возвратах на концерты |
| `refund.law.tiers` | ≥10 дн. → 100; 5–9 → 50; 3–4 → 30; <3 → 0 | решено (закон) | Проценты ст. 52.1 |
| `refund.auto.whole_order_only` | true | предложение | До выборочной отмены в ESSE |
| `refund.auto.promo_orders` | false | предложение | Заказы с промокодом — человек |
| `refund.consent_ttl_min` | 30 | предложение | Срок согласия клиента с расчётом |
| `refund.day_boundary_tz` | Europe/Moscow | предложение | Граница суток для дневного лимита и счёта дней |
| `deposit.scope` | organization | решено | Депозит на все площадки и юрлица |
| `deposit.refund.mode` | staff_review | решено | Возврат с депозита — через человека |
| `deposit.rest_to_restaurant` | true | решено ранее | Остаток после покупки — ресторану и бару |

## Перенос и заполненность

| Ключ | Значение | Статус | Описание |
| --- | --- | --- | --- |
| `transfer.late_window_min` | 120 | решено | Последние два часа |
| `transfer.late_boundary_inclusive` | false | предложение | Ровно 120 минут — обычная ветка |
| `occupancy.threshold_pct` | 90, строго больше | решено | Исключение для поздней ветки |
| `occupancy.count_holds` | false | предложение | Холды не считаются проданными |
| `transfer.offer_once` | true | решено ранее | Альтернатива предлагается один раз |
| `transfer.quote_ttl_min` | 15 | предложение | Срок котировки переноса |
| `catalog.max_cards` | 5 | предложение | Карточек концертов за раз |
| `venues.timezone` | msk: Europe/Moscow, rnd: Europe/Moscow | предложение | У площадок стенда `timezone = null` |
| `venues.legal_entity` | задаётся вручную | нужно заполнить | Площадка → юрлицо для отчёта взаимозачёта |

## Оплата

| Ключ | Значение | Статус | Описание |
| --- | --- | --- | --- |
| `repay.hold_min` | 30 | предложение | Холд мест под повторную оплату |
| `repay.invoice_margin_min` | 5 | предложение | Счёт истекает раньше холда |
| `repay.max_invoices_per_booking_day` | 3 | предложение | |
| `repay.pending_recheck_min` | 5 | предложение | Повторная проверка платежа `pending` |
| `invoice.poll_schedule_sec` | 15, 30, 60, 120, далее 120 | предложение | Опрос `get_invoice`, если нет вебхука |

## Доступ и доставка

| Ключ | Значение | Статус | Описание |
| --- | --- | --- | --- |
| `identity.email_otp` | false | предложение | Код на email заказа для выдачи в чат |
| `identity.otp_ttl_min` / `otp_attempts` / `otp_per_hour` | 10 / 5 / 3 | предложение | |
| `identity.proof_ttl_hours` | 24 | предложение | Сколько действует подтверждение доступа в деле |
| `delivery.resend_per_booking_day` | 3 | предложение | Повторы письма |
| `search.max_contacts_per_case` | 3 | предложение | Дальше — `abuse_suspected` |

## Диалог и модель

| Ключ | Значение | Статус | Описание |
| --- | --- | --- | --- |
| `chat.max_message_chars` | 2000 | предложение | |
| `chat.max_messages_per_min` | 10 | предложение | |
| `chat.history_messages` | 12 | предложение | Последних сообщений в контексте агента 1 |
| `chat.off_topic_handoff_after` | 3 | предложение | |
| `case.auto_close_hours` | 72 | предложение | Без открытых операций и требований |
| `llm.max_calls_per_case` / `max_cost_per_case_kop` | 30 / 1500 | предложение | |
| `llm.day_budget_kop` | 30000 (разработка) | предложение | 300 ₽ в сутки |
| `llm.total_budget_kop` | 400000 | решено | Бонус 4000 ₽ |
| `mcp.max_calls_per_case` | 20 | предложение | |
| `esse.index_refresh_min` | 5 | предложение | Обновление индекса броней |
| `facts.fresh_ttl_min` | 5 | предложение | Свежесть фактов для ответа (перед операцией — всегда заново) |

## Секреты (только окружение, не конфигурация)

`YOOKASSA_MCP_URL`, `YOOKASSA_MCP_TOKEN`, `ESSE_API_BASE`, `ESSE_API_TOKEN`, `LLM_API_BASE`, `LLM_API_KEY`, `CHATWOOT_URL`, `CHATWOOT_BOT_TOKEN`, `CHATWOOT_WEBHOOK_SECRET`, `DATABASE_URL`, `APP_BASE_URL`.
