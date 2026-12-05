# 19. Источники и следы обсуждения

[Введение и содержание](../system-concept.md) · [Предыдущий раздел](18-open-questions-and-handoff.md)

Внутри репозитория:

- [Уточнения пользователя](../sources/user/support-details.md): числа, сценарии и последующие поправки.
- [Проверка Chatwoot](../chatwoot-check.md): ссылки на тарифы, лицензию и открытый код.
- [Проверка ролей ЮKassa](../yookassa-roles.md): официальная справка и исправленный аргумент.
- [MCP](../mcp.md), [оригинальная документация](../sources/yookassa/documentation.html), [текстовая копия](../sources/yookassa/mcp-documentation.txt).
- [Карточка ранней идеи](../../ideas/01-esse-support.md): история проработки; последующие уточнения собраны в этом документе.
- [Форма заявки](../../submission/precheck.md), [первоначальные вопросы](../../submission/questions.md), [Pre-check](../precheck.md), [правила хакатона](../hackathon.md).
- [Стенд](../environment.md): согласованы `https://temp3.ivan.titimiti.su/` и `/yookassa/webhook`; фактическая готовность не проверялась. Эти адреса не подтверждают размещение production в РФ.

Прежняя подробная проработка прочитана на этом VPS в `/var/lib/happy-agent/happy/Tasks/task_19/Юка-возвраты/`: `01-Воронка-и-решения.md`, `02-Обработка-персональных-данных.md`, `03-Концепция-продукта-и-архитектура.md`. Её существенные положения перенесены сюда, чтобы продолжение не зависело от наличия этой внешней папки. Правовые выводы из неё в этой задаче заново юридически не подтверждались.

Основные внешние ссылки:

- [Официальные правила хакатона](https://yoomoney.ru/document/xakaton-agentizaciya-platejeie-s-mcp-yookassa).
- [Тарифы self-hosted Chatwoot](https://www.chatwoot.com/pricing/self-hosted-plans/), [лицензия](https://github.com/chatwoot/chatwoot/blob/develop/LICENSE), [API](https://developers.chatwoot.com/api-reference/introduction), [матрица каналов](https://developers.chatwoot.com/self-hosted/supported-features.md).
- [Instagram self-hosted](https://developers.chatwoot.com/self-hosted/configuration/features/integrations/instagram-via-instagram-business-login.md).
- [Роли ЮKassa](https://yookassa.ru/docs/support/merchant/settings/users).
- [Юздеск](https://usedesk.ru/), [Webim](https://webim.ru/).
- [152-ФЗ](https://www.consultant.ru/document/cons_doc_LAW_61801/), [статья 16](https://www.consultant.ru/document/cons_doc_LAW_61801/22e884a41450dcb5cb62d956583ad32abe2bbbe9/).
- [Условия Yandex Foundation Models](https://yandex.ru/legal/cloud_terms_yandex_foundation_models/), [поручение обработки данных](https://yandex.ru/legal/cloud_dpa/), [GigaChat для юрлиц](https://developers.sber.ru/docs/ru/gigachat/quickstart/legal-using-api).

Проверки тарифов/кода Chatwoot и ролей ЮKassa относятся к 05.12.2026. Ссылки на ветку develop изменяемы; перед реализацией зафиксировать релиз и перепроверить поведение. Концепция специально отделяет подтверждённые источниками возможности от предполагаемой реализации и требуемых проверок.
