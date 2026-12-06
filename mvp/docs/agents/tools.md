# Инструменты агентов

[Агенты](README.md) · [Заявки](requests.md)

Поле `description` каждого инструмента — текст, который видит модель. Схемы в формате JSON Schema (function calling, OpenAI-совместимый). Белые списки по этапам — в конце. Агент 1 не видит инструментов агента 2.

## Инструменты агента 1

```json
[
  {
    "name": "create_request",
    "description": "Создать заявку второму контуру. Используй, когда собраны обязательные поля для типа заявки. Возвращает request_id. Результат приходит позже через get_request_result. Повторный вызов с теми же параметрами вернёт ту же заявку.",
    "parameters": {
      "type": "object",
      "required": ["type", "params"],
      "properties": {
        "type": {
          "type": "string",
          "enum": ["find_order", "verify_order", "deliver_tickets", "create_repay_invoice",
                   "check_alternative_eligibility", "list_alternatives", "quote_transfer",
                   "create_deposit", "get_deposit", "use_deposit", "execute_transfer",
                   "quote_refund", "execute_refund", "refund_deposit_quote", "human_review"]
        },
        "params": { "type": "object", "description": "Поля по типу заявки, см. описание типов. Слова клиента пиши в client_claims, не выдавай их за факты." },
        "client_claims": { "type": "string", "description": "Кратко, что утверждает клиент своими словами (до 300 символов). Без медицинских подробностей." }
      }
    }
  },
  {
    "name": "get_request_result",
    "description": "Получить текущий результат заявки. Если status = pending или processing, не придумывай результат — скажи клиенту, что проверка идёт.",
    "parameters": { "type": "object", "required": ["request_id"], "properties": { "request_id": { "type": "string" } } }
  },
  {
    "name": "record_consent",
    "description": "Зафиксировать явное согласие клиента на конкретное предложение с суммой (котировку). Вызывай только после однозначного «да» на сообщение, где была названа сумма. Без этого операции с деньгами не исполняются.",
    "parameters": {
      "type": "object",
      "required": ["quote_id", "client_text"],
      "properties": {
        "quote_id": { "type": "string" },
        "client_text": { "type": "string", "description": "Дословный ответ клиента, например «Да, оформляйте»" }
      }
    }
  },
  {
    "name": "handoff",
    "description": "Передать дело сотруднику. Код сам отправит клиенту сообщение о передаче. После вызова не обещай сроков и не продолжай решать вопрос сам.",
    "parameters": {
      "type": "object",
      "required": ["reason"],
      "properties": {
        "reason": { "type": "string", "enum": ["client_request", "no_progress", "contacts_unavailable", "contact_change_needs_staff", "ambiguous_order", "paid_but_not_issued", "refund_needs_staff", "special_circumstances", "complaint", "info_request", "abuse_suspected"] },
        "summary": { "type": "string", "description": "1–3 предложения для сотрудника: что хочет клиент и что уже выяснено." }
      }
    }
  }
]
```

Карточки афиши, поле ввода кода, ссылки на оплату и файлы билетов отправляет код по результатам заявок, отдельных инструментов у агента 1 для этого нет.

## Инструменты агента 2

Чтение. Все ответы уже санитизированы шлюзом: суммы в копейках, без `token`, без ссылок на бронь.

```json
[
  {
    "name": "esse_find_booking",
    "description": "Найти брони в билетной системе по контакту и/или признакам концерта через индекс. Возвращает до 5 кандидатов с внутренними ссылками order_ref, без контактов. Используй, если поиск через ЮKassa недоступен или не дал результата.",
    "parameters": { "type": "object", "properties": {
      "email": { "type": "string" }, "phone": { "type": "string" },
      "event_date": { "type": "string", "description": "YYYY-MM-DD по Москве" },
      "event_title_hint": { "type": "string" } } }
  },
  {
    "name": "esse_get_booking",
    "description": "Свежее состояние брони: status (paid|hold|refunded|transferred|...), билеты и места, сумма, payment_id, событие, связанный депозит, прошлые возвраты. Всегда вызывай перед операцией.",
    "parameters": { "type": "object", "required": ["order_ref"], "properties": { "order_ref": { "type": "string" } } }
  },
  {
    "name": "esse_get_event",
    "description": "Событие: название, площадка, город, начало (Москва), статус, цены по категориям, наличие мест.",
    "parameters": { "type": "object", "required": ["event_id"], "properties": { "event_id": { "type": "integer" } } }
  },
  {
    "name": "esse_get_deposit",
    "description": "Депозит: остаток в копейках, история движений, исходный платёж. Только для депозитов, к которым у дела подтверждён доступ.",
    "parameters": { "type": "object", "required": ["deposit_ref"], "properties": { "deposit_ref": { "type": "string" } } }
  },
  {
    "name": "mcp_get_payment",
    "description": "ЮKassa: фактический статус платежа (pending|waiting_for_capture|succeeded|canceled), сумма, валюта, магазин, booking_code из metadata, дата.",
    "parameters": { "type": "object", "required": ["payment_id"], "properties": { "payment_id": { "type": "string" } } }
  },
  {
    "name": "mcp_find_payments",
    "description": "ЮKassa: найти платежи по booking_code или за период. Возвращает до 10 платежей кратко. Поиск по контакту — только если подтверждён проверкой этапа 0.",
    "parameters": { "type": "object", "properties": {
      "booking_code": { "type": "string" }, "created_from": { "type": "string" }, "created_to": { "type": "string" },
      "status": { "type": "string" } } }
  },
  {
    "name": "mcp_get_invoice",
    "description": "ЮKassa: статус счёта и связанного платежа.",
    "parameters": { "type": "object", "required": ["invoice_id"], "properties": { "invoice_id": { "type": "string" } } }
  },
  {
    "name": "mcp_get_refunds",
    "description": "ЮKassa: все возвраты по платежу со статусами и суммами, и возвратный остаток платежа.",
    "parameters": { "type": "object", "required": ["payment_id"], "properties": { "payment_id": { "type": "string" } } }
  },
  {
    "name": "policy_check_alternative",
    "description": "Допустим ли перенос/депозит для брони с учётом времени первого обращения и заполненности. Возвращает allowed, branch (normal|late|started), минуты до начала, снимки заполненности.",
    "parameters": { "type": "object", "required": ["order_ref"], "properties": { "order_ref": { "type": "string" } } }
  },
  {
    "name": "policy_list_events",
    "description": "Подобрать концерты в продаже без sold out с нужным числом мест. Возвращает до 5 событий с ценами.",
    "parameters": { "type": "object", "required": ["seats"], "properties": {
      "seats": { "type": "integer", "minimum": 1, "maximum": 10 },
      "city": { "type": "string", "enum": ["msk", "rnd"] },
      "date_from": { "type": "string" }, "date_to": { "type": "string" },
      "taste": { "type": "string", "description": "Свободное описание вкуса, используется только для сортировки" },
      "exclude_event_id": { "type": "integer" } } }
  },
  {
    "name": "policy_quote_transfer",
    "description": "Котировка переноса или использования депозита: стоимость новых билетов, сколько списать с депозита, доплата, остаток ресторану и бару. Возвращает quote_id и срок действия.",
    "parameters": { "type": "object", "required": ["source", "event_id", "seats"], "properties": {
      "source": { "type": "object", "description": "{order_ref} или {deposit_ref}" },
      "event_id": { "type": "integer" }, "seats": { "type": "integer" }, "price_group": { "type": "string" } } }
  },
  {
    "name": "policy_quote_refund",
    "description": "Расчёт возврата по refund_policy: дни до концерта от первого обращения, процент, сумма в копейках, проверка лимитов 1800 ₽/заказ и 5500 ₽/день, auto_allowed и причина, если нельзя автоматически. Возвращает quote_id.",
    "parameters": { "type": "object", "required": ["order_ref", "ground", "tickets"], "properties": {
      "order_ref": { "type": "string" },
      "ground": { "type": "string", "enum": ["voluntary_refusal", "organizer_change", "special_circumstances", "service_complaint", "unclear"] },
      "tickets": { "description": "\"all\" или список seat_key", "oneOf": [ { "type": "string", "enum": ["all"] }, { "type": "array", "items": { "type": "string" } } ] } } }
  },
  {
    "name": "propose_action",
    "description": "Предложить операцию. Сервис проверит доступ, согласие клиента, лимиты и актуальность и исполнит или отклонит её. Не означает, что операция выполнена.",
    "parameters": { "type": "object", "required": ["action", "params"], "properties": {
      "action": { "type": "string", "enum": ["resend_email", "deliver_to_chat", "send_otp", "repay_invoice", "create_deposit", "use_deposit", "execute_transfer", "topup_invoice", "execute_refund"] },
      "params": { "type": "object" } } }
  }
]
```

## Белые списки по этапам

| Этап | Агент 2 | `propose_action` |
| --- | --- | --- |
| 0 | `esse_find_booking`, `esse_get_booking`, `mcp_get_payment`, `mcp_find_payments` | — |
| 1 | + `esse_get_event`, `mcp_get_invoice` | `resend_email`, `deliver_to_chat`, `send_otp`, `repay_invoice` |
| 2 | + `esse_get_deposit`, `policy_check_alternative`, `policy_list_events`, `policy_quote_transfer` | + `create_deposit`, `use_deposit`, `execute_transfer`, `topup_invoice` |
| 3 | + `mcp_get_refunds`, `policy_quote_refund` | + `execute_refund` |

Создающие вызовы MCP (`create_invoice`, `create_refund`) модели не доступны. Их делает код при исполнении `propose_action` после проверок.

## Что проверяет код при `propose_action`

| action | Проверки перед исполнением |
| --- | --- |
| `resend_email` | Бронь paid и билеты valid, адресат = email брони, лимит 3/сутки на бронь |
| `deliver_to_chat` | access verified для этой брони, канал поддерживает файлы, свежий `verify_order` |
| `send_otp` | Контакт = контакт брони, лимит 3 кода/час, флаг `identity.email_otp` |
| `repay_invoice` | Нет succeeded/pending, сумма = сумма брони, 1 активный счёт, ≤ 3 в сутки |
| `create_deposit`, `execute_transfer`, `use_deposit`, `topup_invoice` | access verified, consent по quote_id не старше 15 мин, котировка актуальна, резерв остатка депозита |
| `execute_refund` | access verified, consent по quote_id не старше 30 мин, auto_allowed пересчитан заново, атомарный резерв полномочий |
