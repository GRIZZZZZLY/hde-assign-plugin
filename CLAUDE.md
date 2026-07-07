# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Что это

HDE Assign Plugin — событийный бекенд, который автоназначает эскалированные тикеты HelpDeskEddy (HDE) свободным сотрудникам первой линии. Диспетчер HDE шлёт вебхук при отметке «ИИ = Не ОК» → плагин выбирает онлайн-исполнителя и проставляет его через HDE API. Есть мини-панель для админки HDE (`panel/plugin.html`, vanilla JS через `HDE.request`).

Полная функциональная спецификация, топология деплоя и настройка правила диспетчера — в [README.md](README.md). Живые факты об HDE API (пути, форматы ответов, ловушки) — в [docs/spike-results.md](docs/spike-results.md).

## Команды

Всё выполняется из `backend/`. **Требуется Node.js ≥ 22.5** — используется встроенный `node:sqlite`, поэтому запуск обязателен с флагом `--experimental-sqlite` (он уже зашит в npm-скрипты).

```bash
npm install
npm start                                      # node --experimental-sqlite src/server.js
npm test                                       # node --experimental-sqlite --test (весь backend/test/)
node --experimental-sqlite --test test/engine.test.js          # один файл тестов
node --experimental-sqlite --test --test-name-pattern="round_robin"   # тесты по имени
```

Локальный запуск требует заполненного `.env` (`cp .env.example .env`). Обязательные переменные проверяются в [backend/src/server.js](backend/src/server.js) — при отсутствии процесс падает с `FATAL`.

## Архитектура

Поток: вебхук → `app.js` → `engine.submit` → (последовательная цепочка) → `engine.tryAssign` → `hde.*` → `picker.*` → запись в SQLite. Модули (`create*`-фабрики с инъекцией зависимостей — для тестов):

- **[backend/src/engine.js](backend/src/engine.js)** — конвейер назначения. Ядро логики.
- **[backend/src/hde.js](backend/src/hde.js)** — единственная точка исходящих вызовов HDE API.
- **[backend/src/picker.js](backend/src/picker.js)** — `pickRoundRobin` / `pickLeastLoaded`, чистые функции.
- **[backend/src/db.js](backend/src/db.js)** — схема SQLite и все запросы (settings, operators, tasks, assignments, queue, errors).
- **[backend/src/app.js](backend/src/app.js)** — Express endpoints и авторизация.
- **[backend/src/stats.js](backend/src/stats.js)** — счётчики входящих + HTML `/stats`.
- **[backend/src/server.js](backend/src/server.js)** — сборка зависимостей, точка входа, `engine.recover()`.

### Инварианты, которые нельзя нарушать

Эти правила — причина существования кода в текущем виде; при правках их надо сохранять.

- **Никогда не опрашивать HDE фоном.** HDE ранее блокировал систему за избыток запросов. Запросы уходят только в ответ на событие (вебхук) или при разборе непустой очереди. Все вызовы идут через `hde.js` с жёсткими бюджетами (30/мин, 1000/сут; лимит HDE — 300/мин). Превышение → вызов НЕ уходит, бросается ошибка `e.code = "budget"`; вызывающий обязан положить тикет в очередь. После HTTP 429 — `cooldown` 300 сек.
- **Обработка строго последовательная** (`chain` в `engine.js`). Вебхуки, разбор очереди и `recover()` идут через один и тот же промис-чейн, иначе параллельные `await hde.*` выбрали бы одного кандидата двум тикетам (гонка за кандидата).
- **Persist-first.** `submit` пишет задачу в SQLite синхронно и только потом ставит в цепочку; вебхук получает 200 после записи. Падение процесса не теряет тикет — `engine.recover()` при старте подхватывает `pending` задачи и очередь.
- **`hde.js` parse* — единственное место маппинга ответов HDE**, сверено с `docs/spike-results.md` (LIVE-проверка). Правки под изменения HDE API делать только здесь; сигнатуры методов не менять (от них зависит `engine.js`). Ключевые факты: `owner_id` плоский (`0` = нет исполнителя); `data` у `/tickets/` — ОБЪЕКТ (ключи = id), не массив; сотрудник онлайн ⇔ `user_status === "online"` (`on-hold` «В ожидании» и `offline` исключают из кандидатов — штатный способ сотрудника взять паузу, не выпадая из пула); `status_list` для `countInWork` строится из `GET /statuses/` минус `HDE_CLOSED_STATUSES`, env `HDE_IN_WORK_STATUSES` — fallback при ошибке справочника или пустом списке открытых статусов.
- **Ловушка «страница логина».** На несуществующий путь HDE отдаёт HTTP 200 + HTML (SPA), а не 404/JSON. `call()` валидирует, что тело — JSON, иначе бросает ошибку. Исключение — `lenientBody: true` для PUT назначения: 2xx уже означает, что мутация ушла (ретрай успешного PUT записал бы ложный `failed`).
- **Очередь с backoff.** Пусто/успех → интервал сбрасывается к 120 сек; проход без назначений → интервал удваивается до 15 мин. Выключатель `enabled=0` в панели гасит и назначение вебхуков, и разбор очереди (аварийный тормоз).
- **Env-списки — только посев.** `HDE_DEPARTMENT_ID` / `HDE_EXCLUDE_USERS` / `HDE_PILOT_USERS` переносятся в SQLite (`settings`) один раз, при первом старте с пустой БД; дальше источник истины — БД, правка env ничего не меняет. Пул департаментов (`department_ids`) задаёт И кандидатов, И департаменты подсчёта нагрузки, при этом **UI в панели не имеет** — смотреть/править только через `GET /panel/state` / `PATCH /panel/settings`. Симптом рассинхрона: «Обновить нагрузку» даёт 0 у всех кандидатов — счёт идёт по чужому департаменту (инцидент 2026-07-07: посев `2` = Вторая линия вместо `1` = Отдел поддержки). Входящие тикеты по департаменту бекенд НЕ фильтрует — это делает условие в правиле диспетчера HDE (должно совпадать с пулом).
- **Дедуп** (`handledRecently`) смотрит только на исходы `assigned`/`queued` за окно `dedupSec` (600 сек). Скипы (`skipped_has_owner` и т.п.) обработкой не считаются — повторный вебхук после них проходит заново. При выключенном распределении вебхуки пропускаются молча, без записи в журнал (старые `skipped_disabled` вычищаются в `openDb`).
- **Bootstrap панели не завязан на `HDE.on("ready")`.** В отображении «Раздел» событие ready может не прийти (подтверждено живьём: панель была мертва на «загрузка…»); живая проверка ready была только для типа «Глобально»/popper. `panel/plugin.html` подписывается на ready И параллельно опрашивает готовность `HDE.request` (fallback), а ошибки init выводит в бейдж. Fallback и `initError` не удалять. После правок `panel/plugin.html` содержимое плагина в админке HDE нужно обновить вручную.

### Endpoints и авторизация

nginx на проде срезает префикс `/assign/` → внутренние пути в Express идут без него. `/webhook` авторизуется секретом в `?key=`/теле (вебхук HDE свой заголовок не шлёт), панель — заголовком `X-Plugin-Secret`, `/health` — без авторизации. Секрет один — `PLUGIN_SECRET`. Сервер слушает только `127.0.0.1` (наружу смотрит nginx).

## Тесты

`node:test` + `node:assert/strict`. БД — `openDb(":memory:")`. HDE мокается объектом с теми же сигнатурами (`getTicket`/`listSupportStaff`/`countInWork`/`assignTicket`/`snapshot`). Детерминизм — инъекцией `now`, `setTimeoutImpl`, `clearTimeoutImpl` в `createEngine`. `app.test.js` использует `supertest`. Один тест на модуль: `backend/test/<модуль>.test.js`.
