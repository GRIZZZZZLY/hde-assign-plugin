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
- **[backend/src/picker.js](backend/src/picker.js)** — `pickRoundRobin` / `pickLeastLoaded` / `pickFairDaily` / `filterByChannel`, чистые функции.
- **[backend/src/db.js](backend/src/db.js)** — схема SQLite и все запросы (settings, operators, tasks, assignments, queue, errors).
- **[backend/src/app.js](backend/src/app.js)** — Express endpoints и авторизация.
- **[backend/src/stats.js](backend/src/stats.js)** — счётчики входящих + HTML `/stats`.
- **[backend/src/server.js](backend/src/server.js)** — сборка зависимостей, точка входа, `engine.recover()`.

### Инварианты, которые нельзя нарушать

Эти правила — причина существования кода в текущем виде; при правках их надо сохранять.

- **Никогда не опрашивать HDE фоном.** HDE ранее блокировал систему за избыток запросов. Запросы уходят только в ответ на событие (вебхук) или при разборе непустой очереди. Все вызовы идут через `hde.js` с жёсткими бюджетами (дефолт 30/мин, 1000/сут; переопределяются env `HDE_BUDGET_PER_MIN` / `HDE_BUDGET_PER_DAY` в `server.js`; лимит HDE — 300/мин, ставить perMin выше 300 бессмысленно). Превышение → вызов НЕ уходит, бросается ошибка `e.code = "budget"`; вызывающий обязан положить тикет в очередь. После HTTP 429 — `cooldown` 300 сек. Кэш нагрузки: env `HDE_COUNT_CACHE_SEC` (сек, 0=выкл) переиспользует результат `countInWork` в окне TTL — при буре вебхуков (инцидент) каждый тикет иначе гонит полную пагинацию `/tickets/` и жжёт минутный бюджет. Кэш — не фон, только реакция на событие; ключ `departmentCsv`; успешные назначения отражаются оптимистично через `hde.bumpInWork` (иначе `least_loaded` сложит все тикеты окна одному — регресс справедливости Варианта 2). TTL держать << дедуп-окна (600 сек).
- **Обработка строго последовательная** (`chain` в `engine.js`). Вебхуки, разбор очереди и `recover()` идут через один и тот же промис-чейн, иначе параллельные `await hde.*` выбрали бы одного кандидата двум тикетам (гонка за кандидата).
- **Persist-first.** `submit` пишет задачу в SQLite синхронно и только потом ставит в цепочку; вебхук получает 200 после записи. Падение процесса не теряет тикет — `engine.recover()` при старте подхватывает `pending` задачи и очередь.
- **`hde.js` parse* — единственное место маппинга ответов HDE**, сверено с `docs/spike-results.md` (LIVE-проверка). Правки под изменения HDE API делать только здесь; сигнатуры методов не менять (от них зависит `engine.js`). Ключевые факты: `owner_id` плоский (`0` = нет исполнителя); `data` у `/tickets/` — ОБЪЕКТ (ключи = id), не массив; сотрудник онлайн ⇔ `user_status === "online"` (`on-hold` «В ожидании» и `offline` исключают из кандидатов — штатный способ сотрудника взять паузу, не выпадая из пула); `status_list` для `countInWork` строится из `GET /statuses/` минус `HDE_CLOSED_STATUSES`, env `HDE_IN_WORK_STATUSES` — fallback при ошибке справочника или пустом списке открытых статусов.
- **Ловушка «страница логина».** На несуществующий путь HDE отдаёт HTTP 200 + HTML (SPA), а не 404/JSON. `call()` валидирует, что тело — JSON, иначе бросает ошибку. Исключение — `lenientBody: true` для PUT назначения: 2xx уже означает, что мутация ушла (ретрай успешного PUT записал бы ложный `failed`).
- **Очередь с backoff.** Пусто/успех → интервал сбрасывается к 120 сек; проход без назначений → интервал удваивается до 15 мин. Выключатель `enabled=0` в панели гасит и назначение вебхуков, и разбор очереди (аварийный тормоз).
- **Env-списки — только посев.** `HDE_DEPARTMENT_ID` / `HDE_EXCLUDE_USERS` / `HDE_PILOT_USERS` переносятся в SQLite (`settings`) один раз, при первом старте с пустой БД; дальше источник истины — БД, правка env ничего не меняет. Пул департаментов (`department_ids`) задаёт И кандидатов, И департаменты подсчёта нагрузки, при этом **UI в панели не имеет** — смотреть/править только через `GET /panel/state` / `PATCH /panel/settings`. Симптом рассинхрона: «Обновить нагрузку» даёт 0 у всех кандидатов — счёт идёт по чужому департаменту (инцидент 2026-07-07: посев `2` = Вторая линия вместо `1` = Отдел поддержки). Входящие тикеты по департаменту бекенд НЕ фильтрует — это делает условие в правиле диспетчера HDE (должно совпадать с пулом).
- **Дедуп** (`handledRecently`) смотрит только на исходы `assigned`/`queued` за окно `dedupSec` (600 сек). Скипы (`skipped_has_owner` и т.п.) обработкой не считаются — повторный вебхук после них проходит заново. При выключенном распределении вебхуки пропускаются молча, без записи в журнал (старые `skipped_disabled` вычищаются в `openDb`).
- **Ретенция журнала (7 дней).** `assignments` и `errors` растут без ограничений — `pruneOld` (`db.js`) чистит записи старше `retentionSec` (604800 сек) из обеих таблиц. Триггер — `maybePrune` в `engine.js`: старт (`recover`) + верх `processTask`/`runQueue`, троттл `cleanupThrottleSec` (86400 сек, 1/сут) через метку `last_cleanup_ts` в settings (ставится ДО чистки, чтобы не долбить при активности). Только локальный SQLite DELETE — 0 вызовов HDE, без новых таймеров; всё тело `maybePrune` в `try/catch`, чтобы сбой чистки (напр. `SQLITE_FULL`) не ронял разбор очереди (`scheduleQueue`). Окно 7 дней >> дедуп `dedupSec` (600 сек) — чистка дедупу не мешает. Панель отдаёт до 500 последних (`recentResults`), пагинация клиентская.
- **Табель смен (`shifts` в SQLite)** — персональные графики: ячейка (user, date) = смена `start–end` (МСК; `end <= start` — ночная, конец на следующий день) или `vacation`. Кандидат = в смене И online; сотрудник с хоть одной ячейкой в текущем месяце — «строгий» (пустой день = выходной), без единой ячейки — «мягкий» (по online, как раньше; безопасный выкат). Рабочее окно распределения: пустой месяц → 24/7; иначе открыто, если хоть у кого-то смена сейчас ИЛИ есть известные операторы (`operators`) без графика. Всё — локальный SQLite, 0 вызовов HDE (`shiftContext`/`inWindow` в engine.js, `onShiftAt` в schedule.js). Вне окна вебхуки пропускаются молча, очередь переармируется без HDE. `enabled=0` главнее табеля. Мягкий разбор ячеек — schedule.js; строгая валидация — `normalizeShifts` (PUT в app.js). Ретенция смен — по границе месяца (`prevMonthStartStr`), НЕ 7-дневная: иначе сломался бы признак «есть график в месяце». UI — вкладка «График смен» в `panel/plugin.html` (таб-бар; отдельного плагина/«Раздела» нет; ленивый init — табель грузится при первом открытии вкладки, до этого 0 вызовов HDE; содержимое plugin.html обновляется в админке HDE вручную); API `GET/PUT/POST /panel/schedule` (bulk-замена месяца; панель шлёт POST, PUT для curl/интеграций). Старое глобальное окно `{days,start,end}` удалено; ключ `settings.schedule` вычищается в `openDb`.
- **Bootstrap панели не завязан на `HDE.on("ready")`.** В отображении «Раздел» событие ready может не прийти (подтверждено живьём: панель была мертва на «загрузка…»); живая проверка ready была только для типа «Глобально»/popper. `panel/plugin.html` подписывается на ready И параллельно опрашивает готовность `HDE.request` (fallback), а ошибки init выводит в бейдж. Fallback и `initError` не удалять. После правок `panel/plugin.html` содержимое плагина в админке HDE нужно обновить вручную.
- **Уведомления о назначении (SSE, `notify.js`)** — после успешного `assignTicket` движок публикует событие адресату через `notifier.publish` (вызов в `try/catch` в `engine.js`: сбой доставки не роняет конвейер назначения, ошибка уходит в `logError(db, "notify", ...)`). Доставка — SSE `GET /events?key=<NOTIFY_SECRET>&user=<userId>`; потребитель — плагин `panel/notify.html` (тип отображения в HDE — «Фоновый»: грузится у каждого агента на каждой странице в фоне): `EventSource` на бекенд, на событие — звук (WebAudio `OscillatorNode`, без внешних файлов) + анимированный тост, дедуп по `ticketId+ts` (localStorage, cap 50 — реконнект/догон/несколько вкладок = один звук). Плагин хостится HDE **same-origin** (`posiflora.../custom/<uuid>.html`), поэтому: id текущего агента достаётся регуляркой `"currentUser":{…"userId":N}` из инлайн-скрипта `window.top.document` (мост `HDE` id не отдаёт, API v2 из браузера — 401); iframe плагина **0×0**, поэтому весь UI (тост, кнопка активации звука, бейдж) инжектится в `window.top.document.body` идемпотентно по фиксированным id. Данные события выводятся только через `textContent` (не `innerHTML`). Живьём подтверждено спайком (`docs/spike-results.md`). Содержимое плагина в админке HDE обновляется вручную (как `plugin.html`). **0 вызовов HDE:** `title` берётся из уже полученного в `tryAssign` `ticket` (тот же объект, что участвовал в выборе кандидата, второго `getTicket` нет), догон при реконнекте без `Last-Event-ID` — из локального SQLite (`assignedForUserSince`, окно `NOTIFY_CATCHUP_SEC` = 600 сек в `app.js`, совпадает по порядку с дедуп-окном вебхуков `dedupSec`). `kind` едет тем же путём без единого нового обращения к HDE: в живом событии — `ctx.kind` из `tryAssign` (та же метка, что участвовала в канальном фильтре и кулдауне звонков), в догоне — из журнала (`assignedForUserSince` теперь отдаёт и `kind`, колонка была в `assignments` уже до этой правки). `notify.html` рисует по нему отдельный тост «📞 Звонок · тикет #N» вместо общего «Тикет #N назначен вам»; `kind === ""` (запись/вебхук без метки) — прежний текст, без регресса для старых данных. `NOTIFY_SECRET` — отдельный read-only секрет, НЕ равен `PLUGIN_SECRET`: он попадает в код клиентского плагина, который видят рядовые агенты, поэтому не должен давать доступ к панели/настройкам. Единственный новый таймер — heartbeat SSE в `notify.js` (`setInterval`, `unref()`-нут — не держит event loop/тесты живыми; на `SIGTERM`/`SIGINT` — `notifier.close()` в `server.js`). Кольцевой буфер последних событий и потолок числа подписчиков (`maxSubscribers`) — защита от утечки сокетов при множестве вкладок/реконнектах.
- **Третий алгоритм — `fair_daily`.** Кандидат выбирается по числу назначений за окно (`assignedCountsSince`, локальный SQLite-журнал `assignments`) — у кого меньше назначений, тот и получает тикет; при равенстве — тай-брейк по давности (`lastAssignedMap`, как в round_robin/least_loaded). Поверх — мягкий кулдаун `fair_cooldown_sec` (дефолт 120 сек, диапазон 0..86400): недавно получившего пропускаем, но если в кулдауне оказались все кандидаты — кулдаун игнорируется, поток не блокируется (анти-бурст на «догоняющего» после паузы). Окно счётчика — `fair_window_sec` (дефолт 0, диапазон 0..604800): `0` = календарный день по локальному времени сервера (на проде — MSK), иначе скользящее окно N сек. Жёсткий порог «в работе» — свой, `fair_max_in_work` (дефолт 10, диапазон 0..1000; отдельно от `max_in_work` Вариантов 1/2): `0` = выключен, и тогда `countInWork` не вызывается вовсе — 0 запросов к HDE. Дневной счётчик целиком локальный, HDE не трогает. Все три настройки — только через панель / `PATCH /panel/settings`; в отличие от `department_ids`, у Варианта 3 в панели UI ЕСТЬ (третья опция + блок из трёх полей). Варианты 1/2 не затронуты.
- **Метки канала и типа обращения (`channel`/`kind`).** Приезжают вебхуком — правила диспетчера HDE зашивают их константами в тело (см. `docs/spike-results.md`) — и хранятся в `tasks`/`queue`/`assignments` (миграция `migrateLabels` в `db.js`; дефолт `''` у обеих колонок = «метки нет» = прежнее поведение, старые строки и вебхуки без меток работают без особых случаев в коде). Все три таблицы обязательны: решение о фильтрации может состояться позже — после прохода очереди (`queue`) или после рестарта (`tasks`, `recover()`), когда тело исходного вебхука уже недоступно. Отдельной метки «тип триггера» нет — её роль играет наличие `kind`: проверка `getSetting(db, "trigger_mode", "not_ok_all")` в `engine.submit` стоит **до** `addTask` — если `kind` непусто, а режим не `tg_button`, вебхук отбрасывается молча и до записи в БД (тот же приём, что у `enabled=0` и «вне окна табеля»: отброшенный вебхук не должен засорять журнал). Счётчик отброшенных (`droppedButtonHooks`, замыкание в `createEngine`, в памяти — обнуляется рестартом, это осознанно: отброшенный вебхук по определению ничего не пишет в БД) виден в `/panel/state.problems.droppedButtonHooks`.
- **Канал — жёсткий фильтр кандидатов, а не четвёртый алгоритм.** `filterByChannel` (`picker.js`) сужает список кандидатов ДО выбора алгоритмом (Вариант 1/2/3) — в `tryAssign` стоит после табеля смен и до `countInWork`: локальный, 0 запросов HDE, поэтому если после фильтра никого не осталось, в HDE за нагрузкой не идём вовсе — тикет уходит в очередь с причиной «нет свободных на канал tg/other». Политика — `channel_tg_only`/`channel_other_only` (`channelPolicy()` в `engine.js`, по образцу `exclude_users`/`pilot_users`); сотрудник в обоих списках — противоречие, обрабатывается как «получает всё» плюс запись в `errors`. Автофоллбэка «своих на канал нет — отдать любому» нет и не планируется — решение сознательно оставлено администратору.
- **Кулдаун звонков — мягкий фильтр поверх канального, только для `kind === "call"`.** `filterCallCooldown` (`picker.js`) применяется в `tryAssign` сразу после `filterByChannel` и до `countInWork` — тоже локальный SELECT, 0 запросов HDE. История звонков — `lastCallMap` (`db.js`, `assignments` где `result='assigned' AND kind='call'`, под частичный индекс `idx_assign_call_ts_user`). Окно — `call_cooldown_sec` (`callCooldownSec()` в `engine.js`, дефолт 600 сек, `0` — выключено). Мягкость та же, что у `fair_cooldown_sec`: если в кулдауне оказались все кандидаты, фильтр их не убирает — раздача не блокируется. На чаты и прочие каналы (`kind !== "call"`) фильтр не применяется вовсе. Оба пути обработки покрыты: у вебхука — свежий `lastCallMap(db, now() - cd)` на каждый вызов; у батча очереди (`runQueue`) — один снимок `lastCalls` на весь проход (как `counts`/`fair`), который обновляется в памяти при каждом успешном звонке (`lastCalls[r.picked.id] = r.assignedTs`) — иначе второй звонок в том же проходе не увидел бы назначение первого секунду назад и ушёл бы тому же кандидату.
- **Опасная комбинация «кнопки в боте включены + `trigger_mode=not_ok_all`».** Гасит раздачу Telegram молча: бот перестаёт проставлять «Не ОК» для Telegram (новый повод — сообщение клиента), а плагин всё ещё ждёт именно отметку «Не ОК». Единственный сигнал — растущий `droppedButtonHooks` в «Проблемах» панели; по симптому («раздача встала, а ошибок нет») это то же семейство инцидентов, что 2026-07-07 с пулом департаментов (тихий 0 у всех) — при жалобе «Telegram не раздаётся» проверять этот счётчик первым делом.
- **Правило HDE №63 «Автораспределение заявок» должно оставаться выключенным.** Встроенное автораспределение HDE (действие «Изменить исполнителя по порядку») — предшественник плагина. Если его включить, два механизма начнут спорить за исполнителя: HDE назначит «по порядку» первым, плагин увидит уже проставленный `owner_id` и молча скипнет («уже есть исполнитель»), раздача превратится в случайную смесь двух алгоритмов. Правило №77 «Автораспределение заявок 2.0» (см. README, «Правила в диспетчере HDE») — наше, должно остаться активным.

### Endpoints и авторизация

nginx на проде срезает префикс `/assign/` → внутренние пути в Express идут без него. `/webhook` авторизуется секретом в `?key=`/теле (вебхук HDE свой заголовок не шлёт), панель — заголовком `X-Plugin-Secret`, `/health` — без авторизации. `/events` (SSE-уведомления) авторизуется отдельным секретом `NOTIFY_SECRET` в `?key=` — по той же причине, что и `/webhook`: `EventSource` браузера не умеет слать кастомные заголовки, поэтому и этот роут зарегистрирован в `app.js` до общего middleware `X-Plugin-Secret`. Секретов два — административный `PLUGIN_SECRET` (панель, вебхук) и read-only `NOTIFY_SECRET` (только `/events`, ничего не меняет). Сервер слушает только `127.0.0.1` (наружу смотрит nginx).

## Тесты

`node:test` + `node:assert/strict`. БД — `openDb(":memory:")`. HDE мокается объектом с теми же сигнатурами (`getTicket`/`listSupportStaff`/`countInWork`/`assignTicket`/`snapshot`). Детерминизм — инъекцией `now`, `setTimeoutImpl`, `clearTimeoutImpl` в `createEngine`. `app.test.js` использует `supertest`. Один тест на модуль: `backend/test/<модуль>.test.js`.


## Project memory

This repository has a persistent memory that survives across machines and sessions.
It lives in an Obsidian vault reached through the `om` MCP server.

**Do not start substantive work in this repository without consulting it first.**
The last session left its reasoning there, and re-deriving it wastes the time this
layer exists to save.

At the start of a task:

1. Call `recall` вЂ” durable lessons scoped to this repo, most specific first. Call it
   with no query to see everything in scope; that is usually what you want first.
2. Read `projects/<this-repo>/README.md` through `search` or the `vault://` resource.
   It is the single source of this project's current status and next step.
3. If `recall` and `search` return the notes but not the answer вЂ” several notes bear
   on the question and they disagree, or the judgement spans them вЂ” use `reason`.

At a meaningful stopping point, before the context is lost:

4. Call `record_work`. Fill `changes`, `decisions`, `learned`, `verification` and
   `open`. A future session cannot reconstruct these from the diff, and a sparse
   record is near-worthless six weeks later, which is when it gets read.
5. If something you learned would still be true in a **different** repository, call
   `remember`. That is the test. A log of what you did today is `record_work`, not a
   memory вЂ” a memory store filling with status updates is worse than an empty one.
6. Say so if the status note is now out of date. It is the file that answers "where
   did we stop", and it is only worth reading if it is current.

If something you expect to be in the vault cannot be found, call `health` before
concluding it is not there. Every failure in this layer вЂ” a missing index, a
misconfigured root, an unresolved caller identity вЂ” presents identically as "no
results", and `health` is what distinguishes them.

Never write vault paths, vault contents, or session URLs into commits, PR
descriptions, or code comments in this repository.
