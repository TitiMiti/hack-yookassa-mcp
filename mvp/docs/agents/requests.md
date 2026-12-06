# Заявки: типы, поля, результаты

[Агенты](README.md) · [Инструменты](tools.md)

Уточняет предварительный список из [архитектуры](../spec/02-architecture.md#дело-и-заявка). Колонка «Кто» показывает, кто закрывает заявку в штатном случае: код без модели или агент 2.

## Общая структура

```json
{
  "request_id": "req_…",
  "case_id": "case_…",
  "version": 1,
  "type": "find_order",
  "params": { },
  "client_claims": "Клиент говорит, что оплатил вчера вечером",
  "created_by": "agent1 | staff | system",
  "created_at": "2026-12-06T11:05:00Z",
  "idempotency_key": "case_…:find_order:<hash(params)>"
}
```

Результат:

```json
{
  "request_id": "req_…",
  "status": "needs_information | needs_verification | ready | pending | completed | human_review | failed",
  "facts_for_agent1": { },
  "next_question": null,
  "quote": null,
  "client_template": null,
  "handoff_reason": null,
  "staff_note": null,
  "uncertainties": [],
  "updated_at": "…"
}
```

`facts_for_agent1` содержит только поля из колонки «Агенту 1» ниже. Сервис отбрасывает всё остальное, даже если агент 2 вернул больше.

## Типы

| Тип | Этап | Обязательные params | Кто | Агенту 1 (facts) |
| --- | --- | --- | --- | --- |
| `find_order` | 1 | `contact` (email/телефон), `event_hint` (название или дата) | код, при ambiguous — агент 2 | `match`: `single`/`ambiguous`/`none_or_hidden`; `access` |
| `verify_order` | 1 | — (заказ из дела) | код | при verified: `payment_status`, `ticket_state`, `event_title`, `event_starts_msk`, `seats_count`, `amount_rub`; при none: только `access` |
| `deliver_tickets` | 1 | `target`: `order_email`/`chat` | код | `delivered_to`: `order_email`/`chat` |
| `create_repay_invoice` | 1 | — | агент 2 + код | `outcome`: `link_sent_chat`/`link_sent_email`/`already_paid`/`pending`/`seats_taken`/`limit`; при `seats_taken` — `alternative` (категория, цена) |
| `check_alternative_eligibility` | 2 | `tickets` | код | `allowed`, `branch`, `already_offered` |
| `list_alternatives` | 2 | `seats`, опционально `city`, `date_from`, `date_to`, `taste` | код | `events[]`: `event_id`, `title`, `starts_msk`, `city`, `price_from_rub`, `free_seats` (карточки код шлёт сам) |
| `quote_transfer` | 2 | `event_id`, `seats`, опционально `price_group` | код | `quote_id`, `new_total_rub`, `use_rub`, `topup_rub`, `restaurant_rub`, `expires_at` |
| `create_deposit` | 2 | `quote_id` | код | `deposit_balance_rub` |
| `get_deposit` | 2 | — | код | `deposits[]`: `balance_rub`, `source_event_title` |
| `use_deposit` / `execute_transfer` | 2 | `quote_id` | код | `outcome`, при доплате — `invoice_sent` |
| `quote_refund` | 3 | `tickets`, `reason_text` | агент 2 (классификация) + код | `quote_id`, `amount_rub`, `pct`, `paid_rub`, `days_before`, `auto_allowed` |
| `execute_refund` | 3 | `quote_id` | код | `refund_status`: `succeeded`/`pending`/`canceled` |
| `refund_deposit_quote` | 3 | — | код | всегда `human_review` |
| `human_review` | все | `reason`, опционально `has_documents` | сотрудник | — |
| `reconcile` | все | `operation_id` | код (создаёт система после тайм-аута или неизвестного статуса), при неясности — сотрудник | `outcome`: `confirmed`/`not_happened`/`unknown` |

## Статусы и что делает агент 1

| status | Значение | Агент 1 |
| --- | --- | --- |
| `needs_information` | Не хватает данных | Задаёт `next_question` своими словами |
| `needs_verification` | Нужна проверка доступа | Код уже показал способ, агент поясняет одной фразой |
| `ready` | Есть котировка или предложение | Называет цифры, спрашивает согласие |
| `pending` | Операция идёт | «В обработке», не обещает итог |
| `completed` | Готово | Код отправил итог шаблоном или агент сообщает факт |
| `human_review` | У сотрудника | Код отправил T-HANDOFF или специальный шаблон |
| `failed` | Ошибка | Сообщает, что не получилось, и следующий шаг |

## Переходы дела

```
new → collecting → verifying → processing → awaiting_consent → executing → done
                     │              │                │              │
                     └──────────────┴────────────────┴──────────────┴──→ human_review → (staff) → done | back_to_bot
```

- `first_appeal_at` фиксируется при первом сообщении с требованием (возврат, перенос, «не смогу прийти») и не меняется.
- Режим `human` останавливает агента 1. Операции в `executing` не отменяются, их сверка продолжается.
- Дело закрывается кодом через 72 часа без сообщений, если нет незавершённых операций и требований. Требование возврата не закрывается молчанием.
