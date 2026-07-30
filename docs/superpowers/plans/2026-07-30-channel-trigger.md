# Триггер по каналу связи и типу обращения — план реализации

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Раздавать Telegram-заявки по любому сообщению клиента (с типом «чат»/«звонок»), прочие каналы — по-прежнему по «ИИ = Не ОК», при этом разводить сотрудников по каналам и не отдавать звонки одному человеку подряд.

**Architecture:** Канал и тип приезжают метками в теле вебхука (`channel`, `kind`), сохраняются рядом с тикетом в `tasks`/`queue`/`assignments` (решение принимается позже — после очереди или рестарта) и работают как два **фильтра кандидатов** перед существующим выбором алгоритмом. Ни одного нового запроса к HDE, ни одного нового таймера. Что считать поводом к раздаче, решает настройка `trigger_mode` в панели; дефолт равен сегодняшнему поведению, поэтому выкат ничего не меняет до явного переключения.

**Tech Stack:** Node.js ≥ 22.5 (встроенный `node:sqlite`, запуск с `--experimental-sqlite`), Express, `node:test` + `node:assert/strict`, `supertest`, vanilla JS в `panel/*.html`.

**Спека:** [docs/superpowers/specs/2026-07-30-channel-trigger-design.md](../specs/2026-07-30-channel-trigger-design.md) — читать перед началом, там обоснования и живые факты об HDE.

## Global Constraints

- **Никогда не опрашивать HDE фоном.** Ни одна задача этого плана не добавляет вызовов HDE и не создаёт таймеров. Метки приезжают вебхуком, каналы и история звонков — локальный SQLite.
- **Обработка строго последовательная** — весь конвейер идёт через один промис-чейн `chain` в `engine.js`. Не заводить параллельных путей.
- **Persist-first** — задача пишется в SQLite синхронно до постановки в цепочку; вебхук получает 200 после записи.
- **Все запуски с флагом:** `npm test` / `npm start` из `backend/` (флаг `--experimental-sqlite` уже в npm-скриптах). Одиночный файл: `node --experimental-sqlite --test test/<файл>.test.js`.
- **Значения меток:** `channel` ∈ {`tg`, `other`}, формат `^[a-z0-9_-]{1,16}$`; `kind` ∈ {`chat`, `call`}. Наличие `kind` = признак нового (кнопочного) триггера.
- **Настройки и дефолты:** `trigger_mode` = `not_ok_all` (альтернатива `tg_button`), `call_cooldown_sec` = `600` (диапазон 0..86400, 0 = выкл), списки `channel_tg_only` и `channel_other_only` — формат `[{id, name}]`, как `exclude_users`.
- **Кривая метка не должна стоить заявки:** невалидный формат `channel` → метка игнорируется + запись в `errors`; `kind` не из списка → `chat` + запись в `errors`; незнакомый канал → фильтр не применяется. Никогда не 4xx и не потеря тикета.
- **Мягкие фильтры:** если после фильтра кулдауна не осталось никого — кулдаун игнорируется (поток не блокируется). Канальный фильтр, наоборот, жёсткий: пусто → тикет в очередь с причиной.
- **Тесты детерминированы** инъекцией `now`, `setTimeoutImpl`, `clearTimeoutImpl` в `createEngine`; БД в тестах — `openDb(":memory:")`.
- **Каждая задача заканчивается коммитом.** Ветка уже создана: `feat/channel-trigger`.

## File Structure

| Файл | Ответственность | Что меняется |
|---|---|---|
| `backend/src/db.js` | схема и все запросы | миграция колонок `channel`/`kind` в 3 таблицах, частичный индекс под звонки, `lastCallMap`, метки в `addTask`/`queuePush`/`logResult` |
| `backend/src/picker.js` | чистые функции выбора и отбора | новые `filterByChannel`, `filterCallCooldown` |
| `backend/src/engine.js` | конвейер назначения | метки через `submit`→`processTask`→`tryAssign`→очередь, режим триггера, счётчик отброшенных, применение двух фильтров |
| `backend/src/app.js` | endpoints и валидация | разбор меток в `/webhook`, новые настройки в `settingsPayload`/`PATCH`, счётчик в `/panel/state` |
| `backend/src/notify.js` | SSE-доставка | `kind` в публикуемом событии |
| `panel/plugin.html` | админ-панель | переключатель режима, поле паузы, карточка «Каналы сотрудников», бейдж типа в журнале, колонка «звонков» |
| `panel/notify.html` | тост агенту | «📞 Звонок» вместо обычного текста |
| `backend/test/*.test.js` | тесты | по файлу на модуль, как в проекте |
| `README.md`, `CLAUDE.md`, `docs/spike-results.md` | документация | правила диспетчера, настройки, инварианты, живые факты об HDE |

**Границы этапов.** Задачи 1–7 — этап 1 (метки, режим, канальный фильтр): после задачи 7 система деплоится и включается. Задачи 8–13 — этап 2 (тип обращения): кулдаун звонков, UI, уведомление.

---

### Task 1: Миграция колонок и запись меток в БД

**Files:**
- Modify: `backend/src/db.js:3-70` (openDb), `backend/src/db.js:102-104` (addTask), `backend/src/db.js:124-127` (logResult), `backend/src/db.js:214-216` (queuePush)
- Test: `backend/test/db.test.js`

**Interfaces:**
- Consumes: ничего (первая задача).
- Produces: `addTask(db, ticketId, ts, meta = {})`, `queuePush(db, ticketId, ts, meta = {})`, `logResult(db, {ticketId, userId, userName, algorithm, result, reason, channel, kind}, ts)`. Строки из `pendingTasks(db)` и `queueList(db)` получают поля `channel` и `kind` (пустая строка = метки нет).

- [ ] **Step 1: Написать падающий тест миграции и записи меток**

Дописать в `backend/test/db.test.js`:

```js
test("миграция добавляет channel/kind в базу, созданную прежней схемой", () => {
  const db = openDb(":memory:");
  // Имитируем прежнюю схему: удаляем колонки, пересоздав таблицу без них.
  db.exec(`DROP TABLE tasks;
    CREATE TABLE tasks (id INTEGER PRIMARY KEY AUTOINCREMENT, ticket_id TEXT NOT NULL,
      received_ts INTEGER NOT NULL, state TEXT NOT NULL DEFAULT 'pending');`);
  db.prepare("INSERT INTO tasks(ticket_id, received_ts) VALUES('1', 100)").run();
  migrateLabels(db); // идемпотентно: второй вызов ничего не делает
  migrateLabels(db);
  const row = db.prepare("SELECT * FROM tasks WHERE ticket_id = '1'").get();
  assert.equal(row.channel, "");
  assert.equal(row.kind, "");
});

test("addTask и queuePush сохраняют метки, pendingTasks и queueList их отдают", () => {
  const db = openDb(":memory:");
  addTask(db, "10", 100, { channel: "tg", kind: "call" });
  addTask(db, "11", 100);
  queuePush(db, "10", 100, { channel: "tg", kind: "call" });
  const tasks = pendingTasks(db);
  assert.deepEqual(tasks.map((t) => [t.ticket_id, t.channel, t.kind]),
    [["10", "tg", "call"], ["11", "", ""]]);
  const q = queueList(db);
  assert.deepEqual([q[0].channel, q[0].kind], ["tg", "call"]);
});

test("logResult пишет метки в журнал", () => {
  const db = openDb(":memory:");
  logResult(db, { ticketId: "10", userId: "5", result: "assigned", channel: "tg", kind: "call" }, 100);
  const r = recentResults(db, 1)[0];
  assert.equal(r.channel, "tg");
  assert.equal(r.kind, "call");
});
```

Импорты в шапке файла дополнить: `migrateLabels`, `addTask`, `pendingTasks`, `queuePush`, `queueList`, `logResult`, `recentResults` (часть уже импортирована — не дублировать).

- [ ] **Step 2: Запустить тест, убедиться что падает**

Run: `cd backend && node --experimental-sqlite --test test/db.test.js`
Expected: FAIL — `migrateLabels is not exported` / `row.channel` undefined.

- [ ] **Step 3: Реализовать миграцию и запись меток**

В `backend/src/db.js` добавить перед `openDb`:

```js
// Метки вебхука (канал, тип обращения) хранятся рядом с тикетом: решение может
// приниматься позже — после очереди или рестарта. Колонки добавляются миграцией,
// а не в CREATE TABLE: на проде базы уже существуют. Дефолт '' = «метки нет» =
// прежнее поведение, поэтому старые строки не требуют особых случаев в коде.
export function migrateLabels(db) {
  for (const table of ["tasks", "queue", "assignments"]) {
    const cols = db.prepare(`PRAGMA table_info(${table})`).all().map((c) => c.name);
    for (const col of ["channel", "kind"]) {
      if (!cols.includes(col)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${col} TEXT NOT NULL DEFAULT ''`);
    }
  }
}
```

В `openDb`, сразу после большого `db.exec(...)` со схемой и **до** `DELETE FROM assignments`:

```js
  migrateLabels(db);
```

Заменить три функции:

```js
export function addTask(db, ticketId, ts, meta = {}) {
  return db.prepare("INSERT INTO tasks(ticket_id, received_ts, channel, kind) VALUES(?, ?, ?, ?)")
    .run(ticketId, ts, meta.channel || "", meta.kind || "").lastInsertRowid;
}
```

```js
export function logResult(db, { ticketId, userId = "", userName = "", algorithm = "", result, reason = "", channel = "", kind = "" }, ts) {
  db.prepare("INSERT INTO assignments(ticket_id, user_id, user_name, algorithm, result, reason, ts, channel, kind) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?)")
    .run(String(ticketId), String(userId), userName, algorithm, result, reason, ts, channel, kind);
}
```

```js
export function queuePush(db, ticketId, ts, meta = {}) {
  db.prepare("INSERT OR IGNORE INTO queue(ticket_id, enqueued_ts, channel, kind) VALUES(?, ?, ?, ?)")
    .run(String(ticketId), ts, meta.channel || "", meta.kind || "");
}
```

- [ ] **Step 4: Запустить тесты, убедиться что проходят**

Run: `cd backend && npm test`
Expected: PASS во всех файлах. Существующие тесты не должны сломаться — новые параметры опциональны.

- [ ] **Step 5: Коммит**

```bash
git add backend/src/db.js backend/test/db.test.js
git commit -m "feat(db): колонки channel/kind в tasks/queue/assignments + миграция"
```

---

### Task 2: Чистая функция канального фильтра

**Files:**
- Modify: `backend/src/picker.js` (добавить в конец)
- Test: `backend/test/picker.test.js`

**Interfaces:**
- Consumes: ничего.
- Produces: `filterByChannel(candidates, policy, ticketChannel)` → массив кандидатов. `policy = { tgOnly: Set<string>, otherOnly: Set<string> }`, `ticketChannel` — `"tg"` | `"other"` | `""`. Кандидат — объект с полем `id` (строка).

- [ ] **Step 1: Написать падающий тест**

Дописать в `backend/test/picker.test.js`:

```js
const C = [{ id: "1" }, { id: "2" }, { id: "3" }];
const policy = { tgOnly: new Set(["1"]), otherOnly: new Set(["2"]) };

test("filterByChannel: tg-заявку не получает «только прочие»", () => {
  assert.deepEqual(filterByChannel(C, policy, "tg").map((c) => c.id), ["1", "3"]);
});

test("filterByChannel: other-заявку не получает «только telegram»", () => {
  assert.deepEqual(filterByChannel(C, policy, "other").map((c) => c.id), ["2", "3"]);
});

test("filterByChannel: без метки и с незнакомым каналом фильтр не применяется", () => {
  assert.deepEqual(filterByChannel(C, policy, "").length, 3);
  assert.deepEqual(filterByChannel(C, policy, "max").length, 3);
});

test("filterByChannel: пустая политика пропускает всех", () => {
  assert.deepEqual(filterByChannel(C, {}, "tg").length, 3);
  assert.deepEqual(filterByChannel(C, null, "tg").length, 3);
});
```

Импорт в шапке дополнить `filterByChannel`.

- [ ] **Step 2: Запустить тест, убедиться что падает**

Run: `cd backend && node --experimental-sqlite --test test/picker.test.js`
Expected: FAIL — `filterByChannel is not a function`.

- [ ] **Step 3: Реализовать функцию**

В конец `backend/src/picker.js`:

```js
// Канальный фильтр: сотрудник из channel_tg_only не получает заявки прочих каналов,
// из channel_other_only — не получает Telegram. Кто не в списках — получает всё
// (безопасный выкат: пока админ никого не настроил, поведение не меняется).
// Незнакомый или отсутствующий канал → фильтр не применяем: потерять заявку хуже,
// чем раздать её не тому (см. спеку §4).
export function filterByChannel(candidates, policy, ticketChannel) {
  if (ticketChannel !== "tg" && ticketChannel !== "other") return candidates;
  const tgOnly = (policy && policy.tgOnly) || new Set();
  const otherOnly = (policy && policy.otherOnly) || new Set();
  const banned = ticketChannel === "tg" ? otherOnly : tgOnly;
  return candidates.filter((c) => !banned.has(String(c.id)));
}
```

- [ ] **Step 4: Запустить тесты, убедиться что проходят**

Run: `cd backend && node --experimental-sqlite --test test/picker.test.js`
Expected: PASS.

- [ ] **Step 5: Коммит**

```bash
git add backend/src/picker.js backend/test/picker.test.js
git commit -m "feat(picker): filterByChannel — чистый канальный фильтр кандидатов"
```

---

### Task 3: Разбор меток на входе вебхука

**Files:**
- Modify: `backend/src/app.js:3-6` (импорты), `backend/src/app.js:101-109` (обработчик `/webhook`)
- Test: `backend/test/app.test.js`

**Interfaces:**
- Consumes: `logError` из `db.js` (уже существует).
- Produces: `/webhook` вызывает `engine.submit(ticketId, { channel, kind })`. `channel` — валидная метка или `""`; `kind` — `"chat"` | `"call"` | `""`. Ответ всегда `200 {ok: true}` при валидном `ticket_id`, метки на код ответа не влияют.

- [ ] **Step 1: Написать падающий тест**

Дописать в `backend/test/app.test.js`. Хелперы файла: `makeApp(db, engine = stubEngine(), hde = stubHde())` — **позиционные** аргументы, `stubEngine()` возвращает `{ submitted, submit, queueIntervalMs, inWindow, distributionSummary }`, секрет лежит в константе `SECRET`. Тесты подменяют только `submit`:

```js
function engineCapturing(calls) {
  return { ...stubEngine(), submit: (t, meta) => { calls.push([t, meta]); return 1; } };
}

test("вебхук передаёт метки в engine.submit", async () => {
  const db = openDb(":memory:");
  const calls = [];
  await request(makeApp(db, engineCapturing(calls))).post(`/webhook?key=${SECRET}`)
    .send({ ticket_id: "10", channel: "tg", kind: "call" }).expect(200);
  assert.deepEqual(calls, [["10", { channel: "tg", kind: "call" }]]);
});

test("вебхук нормализует кривые метки, а не отбивает заявку", async () => {
  const db = openDb(":memory:");
  const calls = [];
  await request(makeApp(db, engineCapturing(calls))).post(`/webhook?key=${SECRET}`)
    .send({ ticket_id: "10", channel: "ЖУТЬ!!", kind: "voice" }).expect(200);
  assert.deepEqual(calls, [["10", { channel: "", kind: "chat" }]]);
  assert.equal(recentErrors(db, 10).length, 2); // обе кривые метки попали в «Проблемы»
});

test("вебхук без меток работает как раньше", async () => {
  const db = openDb(":memory:");
  const calls = [];
  await request(makeApp(db, engineCapturing(calls))).post(`/webhook?key=${SECRET}`)
    .send({ ticket_id: "10" }).expect(200);
  assert.deepEqual(calls, [["10", { channel: "", kind: "" }]]);
  assert.equal(recentErrors(db, 10).length, 0);
});
```

Импорт в шапке файла дополнить `recentErrors`.

- [ ] **Step 2: Запустить тест, убедиться что падает**

Run: `cd backend && node --experimental-sqlite --test test/app.test.js`
Expected: FAIL — `submit` получает один аргумент, метки не разбираются.

- [ ] **Step 3: Реализовать разбор**

В `backend/src/app.js` в импорт из `./db.js` добавить `logError`.

Перед `export function createApp` добавить:

```js
// Метки вебхука. Кривая метка не должна стоить заявки (спека §4): невалидный
// формат канала → метки нет, неизвестный тип → считаем чат. Оба случая пишем
// в errors, чтобы опечатка в правиле диспетчера была видна в «Проблемах».
const CHANNEL_RE = /^[a-z0-9_-]{1,16}$/;
function normalizeLabels(db, body, ts) {
  const rawChannel = String(body.channel ?? "").trim();
  const rawKind = String(body.kind ?? "").trim();
  let channel = "";
  if (rawChannel) {
    if (CHANNEL_RE.test(rawChannel)) channel = rawChannel;
    else logError(db, "webhook", `невалидная метка channel: ${rawChannel.slice(0, 40)}`, ts);
  }
  let kind = "";
  if (rawKind) {
    if (rawKind === "chat" || rawKind === "call") kind = rawKind;
    else { kind = "chat"; logError(db, "webhook", `неизвестная метка kind: ${rawKind.slice(0, 40)}`, ts); }
  }
  return { channel, kind };
}
```

В обработчике `/webhook` заменить строку `engine.submit(ticketId);` на:

```js
    engine.submit(ticketId, normalizeLabels(db, b, now()));
```

- [ ] **Step 4: Запустить тесты, убедиться что проходят**

Run: `cd backend && npm test`
Expected: PASS.

- [ ] **Step 5: Коммит**

```bash
git add backend/src/app.js backend/test/app.test.js
git commit -m "feat(webhook): разбор меток channel/kind с мягкой нормализацией"
```

---

### Task 4: Метки через конвейер и канальный фильтр в движке

**Files:**
- Modify: `backend/src/engine.js:1-8` (импорты), `:152-181` (submit/processTask), `:185-256` (tryAssign), `:286-333` (runQueue), `:335-341` (recover)
- Test: `backend/test/engine.test.js`

**Interfaces:**
- Consumes: `addTask`/`queuePush`/`logResult` с `meta` (Task 1), `filterByChannel` (Task 2), `engine.submit(ticketId, meta)` (Task 3).
- Produces: `engine.submit(ticketId, meta = {})`; метки доходят до выбора кандидата по обоим путям (вебхук и очередь) и переживают рестарт. Новый результат в журнале не появляется — при отсутствии кандидатов по каналу пишется существующий `queued` с причиной `нет свободных на канал <tg|other>`.

- [ ] **Step 1: Написать падающие тесты**

Дописать в `backend/test/engine.test.js`. Хелперы файла: `mockHde({ staff, counts, ... })` (вызовы копятся в `hde.calls.assignTicket` как `[[ticketId, userId], ...]`), `makeEngine(db, hde, extra)` (внутри `now: () => 1000`, `setTimeoutImpl: () => 0` — таймеры не срабатывают сами, очередь разбирается только через `runQueueNow()`), константа `ONLINE` = два онлайн-сотрудника `1`/`2`. `mockHde` замыкается на переданный массив `staff`, поэтому «появление» сотрудников делается `push` в тот же массив, а не переприсваиванием.

Обратить внимание: сотрудник в `channel_other_only` — **`1`**, а не `2`. Иначе тест прошёл бы и без фильтра: `round_robin` при равных метках времени выбирает меньший id.

```js
test("канальный фильтр: tg-заявка не уходит сотруднику «только прочие»", async () => {
  const db = openDb(":memory:");
  setSetting(db, "channel_other_only", JSON.stringify([{ id: "1", name: "" }]));
  const hde = mockHde({ staff: ONLINE });
  const e = makeEngine(db, hde);
  e.submit("10", { channel: "tg", kind: "chat" });
  await e.idle();
  assert.deepEqual(hde.calls.assignTicket, [["10", "2"]]);
});

test("канальный фильтр: нет своих по каналу — тикет в очередь с причиной", async () => {
  const db = openDb(":memory:");
  setSetting(db, "channel_other_only", JSON.stringify([{ id: "1", name: "" }]));
  const hde = mockHde({ staff: [{ id: "1", name: "Анна", online: true }] });
  const e = makeEngine(db, hde);
  e.submit("10", { channel: "tg", kind: "chat" });
  await e.idle();
  assert.equal(hde.calls.assignTicket.length, 0);
  const r = recentResults(db, 1)[0];
  assert.equal(r.result, "queued");
  assert.match(r.reason, /канал tg/);
});

test("очередь помнит метки: после появления кандидатов раздача учитывает канал", async () => {
  const db = openDb(":memory:");
  setSetting(db, "channel_other_only", JSON.stringify([{ id: "1", name: "" }]));
  const staff = [];
  const hde = mockHde({ staff });
  const e = makeEngine(db, hde);
  e.submit("10", { channel: "tg", kind: "chat" });
  await e.idle();
  assert.equal(queueList(db)[0].channel, "tg");
  staff.push({ id: "1", name: "Анна", online: true }, { id: "2", name: "Борис", online: true });
  await e.runQueueNow();
  assert.deepEqual(hde.calls.assignTicket, [["10", "2"]]);
});

test("recover сохраняет метки после рестарта", async () => {
  const db = openDb(":memory:");
  setSetting(db, "channel_other_only", JSON.stringify([{ id: "1", name: "" }]));
  addTask(db, "10", 900, { channel: "tg", kind: "chat" });
  const hde = mockHde({ staff: ONLINE });
  const e = makeEngine(db, hde);
  e.recover();
  await e.idle();
  assert.deepEqual(hde.calls.assignTicket, [["10", "2"]]);
});

test("журнал назначения содержит метки", async () => {
  const db = openDb(":memory:");
  const hde = mockHde({ staff: ONLINE });
  const e = makeEngine(db, hde);
  e.submit("10", { channel: "tg", kind: "call" });
  await e.idle();
  const r = recentResults(db, 1)[0];
  assert.deepEqual([r.channel, r.kind], ["tg", "call"]);
});

test("сотрудник в обоих списках каналов получает всё, противоречие видно в «Проблемах»", async () => {
  const db = openDb(":memory:");
  setSetting(db, "channel_tg_only", JSON.stringify([{ id: "1", name: "" }]));
  setSetting(db, "channel_other_only", JSON.stringify([{ id: "1", name: "" }]));
  const hde = mockHde({ staff: [{ id: "1", name: "Анна", online: true }] });
  const e = makeEngine(db, hde);
  e.submit("10", { channel: "other", kind: "chat" });
  await e.idle();
  assert.deepEqual(hde.calls.assignTicket, [["10", "1"]]);
  assert.match(recentErrors(db, 1)[0].message, /в обоих списках/);
});
```

Импорты в шапке уже содержат `setSetting`, `addTask`, `queueList`, `recentResults`, `recentErrors` — дополнять не нужно.

- [ ] **Step 2: Запустить тесты, убедиться что падают**

Run: `cd backend && node --experimental-sqlite --test test/engine.test.js`
Expected: FAIL — метки не доходят до фильтра, канальный фильтр отсутствует.

- [ ] **Step 3: Реализовать проброс меток и фильтр**

В `backend/src/engine.js` в импорт из `./picker.js` добавить `filterByChannel`. Импорты из `./db.js` дополнять не нужно: `getListSetting`, `logError`, `queuePush`, `logResult`, `addTask`, `pendingTasks` там уже есть.

Добавить рядом с `effectiveLimit` (после него):

```js
  // Политика каналов из настроек панели. Попадание сотрудника в оба списка —
  // противоречие: считаем «получает всё» и пишем в «Проблемы», чтобы опечатка
  // была видна. Только локальный SQLite.
  function channelPolicy() {
    const tgOnly = new Set(getListSetting(db, "channel_tg_only").map((u) => String(u.id)));
    const otherOnly = new Set(getListSetting(db, "channel_other_only").map((u) => String(u.id)));
    const both = [...tgOnly].filter((id) => otherOnly.has(id));
    for (const id of both) {
      tgOnly.delete(id); otherOnly.delete(id);
      logError(db, "settings", `сотрудник ${id} в обоих списках каналов — считаем «все каналы»`, now());
    }
    return { tgOnly, otherOnly };
  }
```

`submit` заменить на:

```js
  function submit(ticketId, meta = {}) {
    const channel = meta.channel || "", kind = meta.kind || "";
    const taskId = addTask(db, ticketId, now(), { channel, kind });
    chain = chain.then(() => processTask(taskId, ticketId, { channel, kind })).catch(() => {});
    return taskId;
  }
```

В `processTask` изменить сигнатуру и передачу меток:

```js
  async function processTask(taskId, ticketId, meta = {}) {
```

и вызов `tryAssign`:

```js
        await tryAssign(ticketId, { fromQueue: false, channel: meta.channel || "", kind: meta.kind || "" });
```

В `tryAssign` после блока фильтра по табелю (`if (!inShift.length) {...}`) вставить:

```js
    // Канальный фильтр: жёсткий, в отличие от кулдауна звонков. Локальный —
    // стоит до дорогого countInWork (если своих нет, в HDE не идём вовсе).
    const channel = ctx.channel || "";
    const byChannel = filterByChannel(inShift, ctx.channels || channelPolicy(), channel);
    if (!byChannel.length) {
      if (!ctx.fromQueue) {
        queuePush(db, ticketId, now(), { channel, kind: ctx.kind || "" });
        logResult(db, { ticketId, result: "queued", reason: `нет свободных на канал ${channel}`, channel, kind: ctx.kind || "" }, now());
        scheduleQueue();
      }
      return { status: "no_candidates" };
    }
```

Далее в этой же функции заменить базу для лимита: строку `let candidates = inShift;` на `let candidates = byChannel;` и внутри блока лимита `candidates = inShift.filter(...)` на `candidates = byChannel.filter(...)`.

Во всех остальных `queuePush(db, ticketId, now())` и `logResult(db, {... result: "queued" ...})` внутри `tryAssign` и `processTask` добавить метки — иначе тикет в очереди их потеряет:

```js
        queuePush(db, ticketId, now(), { channel: ctx.channel || "", kind: ctx.kind || "" });
```

и в соответствующих `logResult` дописать `channel: ctx.channel || "", kind: ctx.kind || ""`. В `processTask` (блок `catch`) — `meta.channel`/`meta.kind` вместо `ctx.*`.

В `logResult` успешного назначения дописать метки:

```js
    logResult(db, { ticketId, userId: picked.id, userName: picked.name, algorithm, result: "assigned", channel, kind: ctx.kind || "" }, assignedTs);
```

В `runQueue` снимок политики каналов брать один раз на проход и передавать в `tryAssign`, а метки — из строки очереди:

```js
        const channels = channelPolicy();
```

(рядом с `const shifts = shiftContext();`) и в вызове:

```js
            const r = await tryAssign(item.ticket_id, { fromQueue: true, staff, counts, shifts, channels, dayCounts: fair ? fair.counts : null, channel: item.channel || "", kind: item.kind || "" });
```

В `recover` передавать метки из строки задачи:

```js
    for (const t of pendingTasks(db)) {
      chain = chain.then(() => processTask(t.id, t.ticket_id, { channel: t.channel, kind: t.kind })).catch(() => {});
    }
```

- [ ] **Step 4: Запустить тесты, убедиться что проходят**

Run: `cd backend && npm test`
Expected: PASS во всех файлах.

- [ ] **Step 5: Коммит**

```bash
git add backend/src/engine.js backend/test/engine.test.js
git commit -m "feat(engine): метки channel/kind через конвейер + канальный фильтр кандидатов"
```

---

### Task 5: Режим триггера и счётчик отброшенных кнопочных вебхуков

**Files:**
- Modify: `backend/src/engine.js` (submit, возвращаемый объект), `backend/src/app.js:149-161` (settingsPayload), `:186-204` (`/panel/state`), `:258-305` (PATCH)
- Test: `backend/test/engine.test.js`, `backend/test/app.test.js`

**Interfaces:**
- Consumes: `submit(ticketId, meta)` (Task 4).
- Produces: `engine.droppedButtonHooks()` → число отброшенных с момента старта процесса. `settingsPayload()` отдаёт `trigger_mode` и `call_cooldown_sec`, `channel_tg_only`, `channel_other_only`. `PATCH /panel/settings` принимает те же ключи. `GET /panel/state` → `problems.droppedButtonHooks`.

- [ ] **Step 1: Написать падающие тесты**

В `backend/test/engine.test.js`:

```js
test("режим not_ok_all глушит кнопочные вебхуки, ничего не записывая", async () => {
  const db = openDb(":memory:");
  const hde = mockHde({ staff: ONLINE });
  const e = makeEngine(db, hde);
  const taskId = e.submit("10", { channel: "tg", kind: "chat" });
  await e.idle();
  assert.equal(taskId, null);
  assert.equal(pendingTasks(db).length, 0);
  assert.equal(recentResults(db, 10).length, 0);
  assert.equal(hde.calls.assignTicket.length, 0);
  assert.equal(e.droppedButtonHooks(), 1);
});

test("режим not_ok_all пропускает вебхуки без kind", async () => {
  const db = openDb(":memory:");
  const hde = mockHde({ staff: ONLINE });
  const e = makeEngine(db, hde);
  e.submit("10", { channel: "tg" });
  await e.idle();
  assert.deepEqual(hde.calls.assignTicket, [["10", "1"]]);
  assert.equal(e.droppedButtonHooks(), 0);
});

test("режим tg_button принимает оба повода", async () => {
  const db = openDb(":memory:");
  setSetting(db, "trigger_mode", "tg_button");
  const hde = mockHde({ staff: ONLINE });
  const e = makeEngine(db, hde);
  e.submit("10", { channel: "tg", kind: "chat" });
  await e.idle();
  e.submit("11", { channel: "other" });
  await e.idle();
  assert.equal(hde.calls.assignTicket.length, 2);
  assert.equal(e.droppedButtonHooks(), 0);
});
```

В `backend/test/app.test.js` (секрет — константа `SECRET`, приложение — `makeApp(db)`):

```js
test("PATCH принимает trigger_mode и отбивает мусор", async () => {
  const db = openDb(":memory:");
  const app = makeApp(db);
  const res = await request(app).patch("/panel/settings").set("X-Plugin-Secret", SECRET)
    .send({ trigger_mode: "tg_button" }).expect(200);
  assert.equal(res.body.settings.trigger_mode, "tg_button");
  await request(app).patch("/panel/settings").set("X-Plugin-Secret", SECRET)
    .send({ trigger_mode: "нечто" }).expect(400);
  assert.equal(getSetting(db, "trigger_mode", "not_ok_all"), "tg_button"); // мусор не перезаписал
});

test("PATCH принимает списки каналов и call_cooldown_sec", async () => {
  const db = openDb(":memory:");
  const app = makeApp(db);
  const res = await request(app).patch("/panel/settings").set("X-Plugin-Secret", SECRET)
    .send({ channel_tg_only: [{ id: "5", name: "Анна" }], call_cooldown_sec: 900 }).expect(200);
  assert.deepEqual(res.body.settings.channel_tg_only, [{ id: "5", name: "Анна" }]);
  assert.equal(res.body.settings.call_cooldown_sec, 900);
  await request(app).patch("/panel/settings").set("X-Plugin-Secret", SECRET)
    .send({ call_cooldown_sec: 99999 }).expect(400);
  // Прокси HDE доставляет списки строкой — очистка должна доезжать (как у существующих списков).
  const res2 = await request(app).patch("/panel/settings").set("X-Plugin-Secret", SECRET)
    .send({ channel_tg_only: "[]" }).expect(200);
  assert.deepEqual(res2.body.settings.channel_tg_only, []);
});

test("panel/state отдаёт счётчик отброшенных кнопочных вебхуков", async () => {
  const db = openDb(":memory:");
  const engine = { ...stubEngine(), droppedButtonHooks: () => 7 };
  const res = await request(makeApp(db, engine)).get("/panel/state").set("X-Plugin-Secret", SECRET).expect(200);
  assert.equal(res.body.problems.droppedButtonHooks, 7);
});
```

**Важно:** в `stubEngine()` (`backend/test/app.test.js:20`) добавить `droppedButtonHooks: () => 0`, иначе все существующие тесты `/panel/state` упадут на вызове несуществующего метода.

- [ ] **Step 2: Запустить тесты, убедиться что падают**

Run: `cd backend && npm test`
Expected: FAIL — `engine.droppedButtonHooks is not a function`, PATCH принимает мусор.

- [ ] **Step 3: Реализовать режим, счётчик и настройки**

В `backend/src/engine.js` рядом с `let intervalMs = baseIntervalMs;` добавить:

```js
  // Счётчик кнопочных вебхуков, отброшенных режимом. В памяти (рестарт обнуляет) —
  // отброшенный вебхук по определению не должен ничего писать в БД. Панель
  // показывает его в «Проблемах»: ненулевой счётчик в режиме not_ok_all означает,
  // что кнопки в боте уже включены, а плагин не переключён (опасная комбинация).
  let droppedButtonHooks = 0;
```

`submit` дополнить проверкой режима **до** `addTask`:

```js
  function submit(ticketId, meta = {}) {
    const channel = meta.channel || "", kind = meta.kind || "";
    // Наличие kind = кнопочный триггер. В режиме not_ok_all он не наш повод:
    // отбрасываем молча и до записи в БД (как enabled=0 и «вне окна табеля»).
    if (kind && getSetting(db, "trigger_mode", "not_ok_all") !== "tg_button") {
      droppedButtonHooks++;
      return null;
    }
    const taskId = addTask(db, ticketId, now(), { channel, kind });
    chain = chain.then(() => processTask(taskId, ticketId, { channel, kind })).catch(() => {});
    return taskId;
  }
```

В возвращаемый объект `createEngine` добавить:

```js
    droppedButtonHooks: () => droppedButtonHooks,
```

В `backend/src/app.js` в `settingsPayload()` добавить:

```js
      trigger_mode: getSetting(db, "trigger_mode", "not_ok_all"),
      call_cooldown_sec: Number(getSetting(db, "call_cooldown_sec", "600")),
      channel_tg_only: getListSetting(db, "channel_tg_only"),
      channel_other_only: getListSetting(db, "channel_other_only"),
```

В `PATCH /panel/settings` — валидация до первой записи. После проверки `algorithm` добавить:

```js
    const { trigger_mode: triggerMode } = req.body || {};
    if (triggerMode !== undefined && triggerMode !== "not_ok_all" && triggerMode !== "tg_button") {
      return res.status(400).json({ error: "invalid trigger_mode" });
    }
```

В цикл списков добавить два ключа: `for (const key of ["exclude_users", "pilot_users", "department_ids", "channel_tg_only", "channel_other_only"])` (пустой список для каналов валиден — запрет пустого остаётся только у `department_ids`).

В цикл числовых настроек Варианта 3 добавить пару: `["call_cooldown_sec", 86400]` — то есть массив становится `[["fair_max_in_work", 1000], ["fair_cooldown_sec", 86400], ["fair_window_sec", 604800], ["call_cooldown_sec", 86400]]`. Записываются они тем же существующим циклом `for (const [key, value] of Object.entries(fair))`.

Перед `res.json(...)` дописать запись режима:

```js
    if (triggerMode !== undefined) setSetting(db, "trigger_mode", triggerMode);
```

В `/panel/state` в объект `problems` добавить:

```js
        droppedButtonHooks: engine.droppedButtonHooks(),
```

- [ ] **Step 4: Запустить тесты, убедиться что проходят**

Run: `cd backend && npm test`
Expected: PASS.

- [ ] **Step 5: Коммит**

```bash
git add backend/src/engine.js backend/src/app.js backend/test/engine.test.js backend/test/app.test.js
git commit -m "feat(engine): режим триггера not_ok_all/tg_button + счётчик отброшенных"
```

---

### Task 6: Панель — переключатель режима и каналы сотрудников

**Files:**
- Modify: `panel/plugin.html` — вёрстка карточки «Режим распределения» (около строки 283-328), новая карточка после неё, `renderSummary`/`render` (около 583-611 и 759-798), обработчики (около 925-963)
- Test: ручная проверка в браузере (панель — vanilla JS без тестового харнесса; так же проверялись предыдущие изменения панели)

**Interfaces:**
- Consumes: `settings.trigger_mode`, `settings.channel_tg_only`, `settings.channel_other_only`, `problems.droppedButtonHooks` из `GET /panel/state` (Task 5); существующие `saveSettings(payload, toastText, elements, onOk)`, `HDENAMES`, `$`, `esc`, `toast`.
- Produces: UI. Новых вызовов HDE не добавляет.

- [ ] **Step 1: Добавить вёрстку переключателя режима**

В `panel/plugin.html` внутри `<section class="asg-card asg-mode">`, сразу после блока `#asg-fair-block` и **до** `<label class="asg-switch asg-main-toggle">`, вставить:

```html
      <div class="asg-inline asg-limit-row" id="asg-trigger-row">
        <label class="asg-flabel">Повод для раздачи</label>
        <div class="asg-seg" id="asg-trigger-seg" role="radiogroup" aria-label="Повод для раздачи">
          <button type="button" role="radio" data-mode="not_ok_all"><span class="asg-seg-t">Не ОК</span><span class="asg-seg-sub">все каналы</span></button>
          <button type="button" role="radio" data-mode="tg_button"><span class="asg-seg-t">Telegram по кнопке</span><span class="asg-seg-sub">прочие — по Не ОК</span></button>
        </div>
      </div>
      <div class="asg-inline asg-limit-row" id="asg-callcd-row">
        <label class="asg-flabel" for="asg-callcd">Пауза между звонками, сек</label>
        <input type="number" id="asg-callcd" min="0" max="86400">
        <span class="asg-dim" style="font-size:12px;">0 — выкл</span>
      </div>
```

- [ ] **Step 2: Добавить вёрстку карточки каналов**

Сразу после закрывающего `</section>` карточки `asg-mode` вставить:

```html
    <section class="asg-card" id="asg-chan-card">
      <div class="asg-card-title">Каналы сотрудников</div>
      <div class="asg-dim" style="font-size:12px;margin-bottom:10px;">
        Кто не настроен — получает заявки всех каналов. Полный список сотрудников появится
        после «Обновить из HDE» в блоке «Раздача сегодня».
      </div>
      <table class="asg-sum"><tbody id="asg-chan-body"></tbody></table>
    </section>
```

- [ ] **Step 3: Реализовать отрисовку и переключение**

В `panel/plugin.html` рядом с `updateAlgSections` добавить:

```js
  // Каналы сотрудников: три состояния по кругу. Списки — из настроек, строки —
  // настроенные сотрудники ∪ последний снимок распределения ∪ справочник HDE,
  // если он уже загружен (кнопкой «Обновить из HDE»). Своих вызовов HDE нет.
  var CHAN = { tg: [], other: [] };
  var CHAN_NEXT = { all: "tg", tg: "other", other: "all" };
  var CHAN_LABEL = { all: "все каналы", tg: "только Telegram", other: "только прочие" };

  function chanStateOf(id) {
    if (CHAN.tg.some(function (u) { return String(u.id) === String(id); })) return "tg";
    if (CHAN.other.some(function (u) { return String(u.id) === String(id); })) return "other";
    return "all";
  }

  function renderChannels() {
    var body = $("asg-chan-body");
    if (!body) return;
    var ids = {};
    CHAN.tg.concat(CHAN.other).forEach(function (u) { ids[String(u.id)] = u.name || ""; });
    LASTDIST.forEach(function (d) { if (ids[String(d.id)] === undefined) ids[String(d.id)] = d.name || ""; });
    Object.keys(HDENAMES).forEach(function (id) { if (ids[id] === undefined) ids[id] = HDENAMES[id]; });
    body.innerHTML = "";
    Object.keys(ids).sort(function (a, b) { return (ids[a] || a).localeCompare(ids[b] || b); }).forEach(function (id) {
      var st = chanStateOf(id);
      var tr = document.createElement("tr");
      var td1 = document.createElement("td");
      td1.innerHTML = esc(ids[id] || HDENAMES[id] || ("id " + id));
      var td2 = document.createElement("td");
      var btn = document.createElement("button");
      btn.type = "button";
      btn.className = "asg-btn asg-btn-sm";
      btn.textContent = CHAN_LABEL[st];
      btn.addEventListener("click", function () { setChannel(id, ids[id] || "", CHAN_NEXT[st]); });
      td2.appendChild(btn);
      tr.appendChild(td1); tr.appendChild(td2);
      body.appendChild(tr);
    });
  }

  function setChannel(id, name, next) {
    var tg = CHAN.tg.filter(function (u) { return String(u.id) !== String(id); });
    var other = CHAN.other.filter(function (u) { return String(u.id) !== String(id); });
    if (next === "tg") tg.push({ id: String(id), name: name });
    if (next === "other") other.push({ id: String(id), name: name });
    saveSettings(
      { channel_tg_only: JSON.stringify(tg), channel_other_only: JSON.stringify(other) },
      "Канал сотрудника: " + CHAN_LABEL[next], []
    );
  }
```

Пояснение к `JSON.stringify`: прокси HDE form-урлкодирует тело и пустой массив по пути исчезает — существующий код панели по этой же причине шлёт списки строкой, а `normalizeUserList` в `app.js` принимает и строку.

В функции `render` (там, где присваиваются значения полей настроек, около строки 769) дописать:

```js
    var trigEls = $("asg-trigger-seg").querySelectorAll("button");
    for (var t = 0; t < trigEls.length; t++) {
      var trigOn = trigEls[t].getAttribute("data-mode") === st.settings.trigger_mode;
      trigEls[t].className = trigOn ? "active" : "";
      trigEls[t].setAttribute("aria-checked", trigOn ? "true" : "false");
      trigEls[t].tabIndex = trigOn ? 0 : -1;
    }
    $("asg-callcd").value = st.settings.call_cooldown_sec;
    $("asg-callcd-row").style.display = st.settings.trigger_mode === "tg_button" ? "" : "none";
    CHAN.tg = st.settings.channel_tg_only || [];
    CHAN.other = st.settings.channel_other_only || [];
    renderChannels();
```

В блок сбора `parts` для «Проблем» (около строки 777) дописать:

```js
    if (p.droppedButtonHooks) parts.push("<b>Отброшено кнопочных сигналов:</b> " + esc(p.droppedButtonHooks)
      + " — повод «Не ОК», а бот, похоже, уже переключён на кнопки");
    // Кривые метки в правилах и противоречия в настройках каналов пишутся в errors;
    // без этой строки они оставались бы невидимыми — /panel/state их отдаёт давно,
    // но панель их не показывала.
    var cfgErrors = (p.recentErrors || []).filter(function (er) { return er.kind === "webhook" || er.kind === "settings"; });
    if (cfgErrors.length) parts.push("<b>Настройки и метки:</b> " + cfgErrors.map(function (er) {
      return esc(er.message) + " (" + fmt(er.ts) + ")";
    }).join("; "));
```

В конец блока обработчиков (после обработчика `asg-fair-window`) добавить:

```js
  $("asg-trigger-seg").addEventListener("click", function (ev) {
    var btn = ev.target.closest ? ev.target.closest("button[data-mode]") : null;
    if (!btn || inFlight) return;
    var mode = btn.getAttribute("data-mode");
    saveSettings({ trigger_mode: mode },
      mode === "tg_button" ? "Повод: Telegram по кнопке" : "Повод: все каналы по «Не ОК»", [btn]);
  });
  $("asg-callcd").addEventListener("change", function () {
    var el = $("asg-callcd");
    if (inFlight) return;
    saveSettings({ call_cooldown_sec: el.value },
      "Пауза между звонками: " + (String(el.value) === "0" ? "выкл" : el.value + "с"), [el],
      function () {
        el.classList.add("asg-flash-ok");
        setTimeout(function () { el.classList.remove("asg-flash-ok"); }, 900);
      });
  });
```

- [ ] **Step 4: Проверить в браузере**

Запустить бекенд локально (`cd backend && npm start` с заполненным `.env`), открыть `panel/plugin.html` в админке HDE (содержимое плагина обновляется вручную) и проверить:
1. переключатель «Повод для раздачи» отражает текущее значение и сохраняется (тост + значение после ⟳);
2. поле «Пауза между звонками» видно только в режиме «Telegram по кнопке»;
3. карточка «Каналы сотрудников» показывает настроенных, кнопка циклит «все → только Telegram → только прочие → все» и значение сохраняется;
4. после «Обновить из HDE» в карточке появляются остальные сотрудники;
5. в консоли браузера нет ошибок.

- [ ] **Step 5: Коммит**

```bash
git add panel/plugin.html
git commit -m "feat(panel): переключатель повода раздачи и карточка каналов сотрудников"
```

---

### Task 7: Документация этапа 1

**Files:**
- Modify: `README.md`, `CLAUDE.md`, `docs/spike-results.md`

**Interfaces:**
- Consumes: поведение из задач 1–6.
- Produces: документация, по которой настраиваются правила в HDE и работает следующая сессия.

- [ ] **Step 1: Обновить README**

1. Раздел «Как это работает — простыми словами»: описать второй повод (для Telegram — любое сообщение клиента, включая кнопки) и что решает переключатель в панели.
2. Раздел «Правило в диспетчере HDE» → заменить на четыре правила из §3 спеки: отредактированное №77 «Автораспределение заявок 2.0» (+ условие по источнику, `"channel":"tg"` в теле), его копия для прочих каналов, два кнопочных правила с `Автор последнего ответа = Клиент` и «Содержит»/«Не содержит» строки `📞 Запросить обратный звонок`. Добавить предупреждение: **поменяли надпись кнопки в боте → поправьте правило**.
3. Добавить предупреждение: правило №63 «Автораспределение заявок» (встроенное автораспределение HDE) должно оставаться **выключенным**, иначе два механизма будут спорить за исполнителя.
4. Таблица настроек: добавить `trigger_mode`, `call_cooldown_sec`, `channel_tg_only`, `channel_other_only` (все — только панель/PATCH, env-посева нет).
5. Исправить существующую ошибку в таблице «Настройки: где живут и как проверить»: у `exclude_users` и `pilot_users` UI в панели **нет** (правятся только через `PATCH /panel/settings`).

- [ ] **Step 2: Обновить CLAUDE.md**

Добавить в «Инварианты, которые нельзя нарушать»:

- метки `channel`/`kind` приезжают вебхуком и хранятся в `tasks`/`queue`/`assignments`, потому что решение принимается позже (очередь, рестарт); дефолт `''` = метки нет = прежнее поведение;
- наличие `kind` = кнопочный триггер; проверка `trigger_mode` стоит в `submit` **до** `addTask`, отброшенный вебхук не пишет в БД (как `enabled=0` и «вне окна табеля»);
- канал и тип — фильтры кандидатов, а не четвёртый алгоритм; канальный фильтр жёсткий (пусто → очередь), кулдаун звонков мягкий (в кулдауне все → игнорируем);
- связка «режим в панели ↔ кнопки в боте»: опасная комбинация «кнопки включены + режим `not_ok_all`» гасит раздачу Telegram молча, поэтому есть счётчик отброшенных в «Проблемах»;
- правило HDE №63 должно оставаться выключенным.

- [ ] **Step 3: Перенести живые факты в docs/spike-results.md**

Добавить раздел «Спайк диспетчера и бота — 2026-07-30 (LIVE)» с фактами из §1 спеки: 23 события (включая «Вызов сотрудника»), 106 условий (включая «Содержание последнего ответа», «Автор последнего ответа»), операторы по типам условий, 35 источников (несколько значений у Telegram и MAX), 114 действий; вид нажатия кнопки в переписке (заявки 188346 и 188255); ссылка на заявку `/ru/ticket/list/filter/id/1/ticket/{id}`; конфигурация правил №77, №63, №8.

- [ ] **Step 4: Проверить полноту**

Прочитать README глазами администратора, который будет настраивать правила: хватает ли данных, чтобы создать все четыре правила, ничего не додумывая. Проверить, что тексты кнопок в README приведены с эмодзи.

- [ ] **Step 5: Коммит**

```bash
git add README.md CLAUDE.md docs/spike-results.md
git commit -m "docs: правила диспетчера, настройки каналов и режима, живые факты об HDE"
```

**После этой задачи этап 1 готов к деплою.** Раздача Telegram по любому сообщению клиента и развод по каналам работают; тип обращения приезжает и сохраняется, но пока ни на что не влияет.

---

### Task 8: История звонков в БД

**Files:**
- Modify: `backend/src/db.js` (индекс в `openDb` после `migrateLabels`, новая функция)
- Test: `backend/test/db.test.js`

**Interfaces:**
- Consumes: колонка `kind` в `assignments` (Task 1).
- Produces: `lastCallMap(db, sinceTs)` → `{ [userId]: ts последнего назначенного звонка }`.

- [ ] **Step 1: Написать падающий тест**

```js
test("lastCallMap отдаёт время последнего звонка по сотрудникам", () => {
  const db = openDb(":memory:");
  logResult(db, { ticketId: "1", userId: "5", result: "assigned", kind: "call" }, 100);
  logResult(db, { ticketId: "2", userId: "5", result: "assigned", kind: "call" }, 300);
  logResult(db, { ticketId: "3", userId: "6", result: "assigned", kind: "chat" }, 400);
  logResult(db, { ticketId: "4", userId: "7", result: "queued", kind: "call" }, 500);
  assert.deepEqual(lastCallMap(db, 0), { 5: 300 });
});

test("lastCallMap уважает окно", () => {
  const db = openDb(":memory:");
  logResult(db, { ticketId: "1", userId: "5", result: "assigned", kind: "call" }, 100);
  assert.deepEqual(lastCallMap(db, 200), {});
});
```

- [ ] **Step 2: Запустить тест, убедиться что падает**

Run: `cd backend && node --experimental-sqlite --test test/db.test.js`
Expected: FAIL — `lastCallMap is not a function`.

- [ ] **Step 3: Реализовать**

В `backend/src/db.js` в `openDb` сразу после `migrateLabels(db);` добавить:

```js
  // Частичный индекс под кулдаун звонков: создаётся ПОСЛЕ миграции, иначе колонки
  // kind ещё нет. Покрывающий (ts, user_id) — lastCallMap идёт без SCAN.
  db.exec(`CREATE INDEX IF NOT EXISTS idx_assign_call_ts_user
    ON assignments(ts, user_id) WHERE result = 'assigned' AND kind = 'call';`);
```

И новую функцию рядом с `assignedCountsSince`:

```js
// Когда сотрудник последний раз получал ЗВОНОК (для мягкого кулдауна на звонки).
// Только локальный SELECT — HDE не трогаем. Окно кулдауна (минуты) на порядки
// меньше ретенции журнала (7 дней), поэтому чистка ему не мешает.
export function lastCallMap(db, sinceTs) {
  const m = {};
  for (const r of db.prepare(
    "SELECT user_id, MAX(ts) t FROM assignments WHERE result = 'assigned' AND kind = 'call' AND ts >= ? GROUP BY user_id"
  ).all(sinceTs)) m[r.user_id] = r.t;
  return m;
}
```

- [ ] **Step 4: Запустить тесты, убедиться что проходят**

Run: `cd backend && npm test`
Expected: PASS.

- [ ] **Step 5: Коммит**

```bash
git add backend/src/db.js backend/test/db.test.js
git commit -m "feat(db): lastCallMap и частичный индекс под кулдаун звонков"
```

---

### Task 9: Чистая функция кулдауна звонков

**Files:**
- Modify: `backend/src/picker.js` (добавить в конец)
- Test: `backend/test/picker.test.js`

**Interfaces:**
- Consumes: ничего.
- Produces: `filterCallCooldown(candidates, lastCallMap, { cooldownSec, now })` → массив кандидатов.

- [ ] **Step 1: Написать падающий тест**

```js
test("filterCallCooldown убирает недавно получившего звонок", () => {
  const c = [{ id: "1" }, { id: "2" }];
  const out = filterCallCooldown(c, { 1: 950 }, { cooldownSec: 600, now: 1000 });
  assert.deepEqual(out.map((x) => x.id), ["2"]);
});

test("filterCallCooldown мягкий: в кулдауне все — не блокируем поток", () => {
  const c = [{ id: "1" }, { id: "2" }];
  const out = filterCallCooldown(c, { 1: 950, 2: 990 }, { cooldownSec: 600, now: 1000 });
  assert.deepEqual(out.map((x) => x.id), ["1", "2"]);
});

test("filterCallCooldown с cooldownSec=0 выключен", () => {
  const c = [{ id: "1" }];
  assert.deepEqual(filterCallCooldown(c, { 1: 999 }, { cooldownSec: 0, now: 1000 }).length, 1);
});
```

- [ ] **Step 2: Запустить тест, убедиться что падает**

Run: `cd backend && node --experimental-sqlite --test test/picker.test.js`
Expected: FAIL — `filterCallCooldown is not a function`.

- [ ] **Step 3: Реализовать**

В конец `backend/src/picker.js`:

```js
// Мягкий кулдаун на звонки: недавно получивший звонок уступает, но если в кулдауне
// оказались все — не блокируем поток (та же механика, что у pickFairDaily).
// Применяется вызывающим только при kind === 'call'.
export function filterCallCooldown(candidates, lastCallMap, opts = {}) {
  const { cooldownSec = 0, now = 0 } = opts;
  if (cooldownSec <= 0 || !candidates.length) return candidates;
  const fresh = candidates.filter((c) => now - (lastCallMap[c.id] || 0) >= cooldownSec);
  return fresh.length ? fresh : candidates;
}
```

- [ ] **Step 4: Запустить тесты, убедиться что проходят**

Run: `cd backend && node --experimental-sqlite --test test/picker.test.js`
Expected: PASS.

- [ ] **Step 5: Коммит**

```bash
git add backend/src/picker.js backend/test/picker.test.js
git commit -m "feat(picker): filterCallCooldown — мягкий развод звонков"
```

---

### Task 10: Применение кулдауна в движке

**Files:**
- Modify: `backend/src/engine.js` (импорты, `tryAssign`, `runQueue`)
- Test: `backend/test/engine.test.js`

**Interfaces:**
- Consumes: `lastCallMap` (Task 8), `filterCallCooldown` (Task 9), метки в `ctx` (Task 4).
- Produces: при `kind === 'call'` кандидаты фильтруются кулдауном; в батче очереди карта звонков обновляется в памяти после каждого назначения звонка (как `counts`).

- [ ] **Step 1: Написать падающие тесты**

Все тесты кулдауна используют `algorithm = least_loaded` с нагрузкой `{1: 0, 2: 5}`. Это важно: при `round_robin` два тикета и так ушли бы разным сотрудникам, и тест проходил бы **без** кулдауна. С `least_loaded` сотрудник `1` выигрывает всегда, поэтому переход на `2` возможен только из-за кулдауна.

```js
function callSetup(db, staff) {
  setSetting(db, "trigger_mode", "tg_button");
  setSetting(db, "algorithm", "least_loaded");
  return mockHde({ staff, counts: { 1: 0, 2: 5 } });
}

test("два звонка подряд не уходят одному сотруднику", async () => {
  const db = openDb(":memory:");
  let t = 1000;
  const hde = callSetup(db, ONLINE);
  const e = makeEngine(db, hde, { now: () => t });
  e.submit("10", { channel: "tg", kind: "call" });
  await e.idle();
  t += 60; // меньше дефолтных 600 сек кулдауна
  e.submit("11", { channel: "tg", kind: "call" });
  await e.idle();
  assert.deepEqual(hde.calls.assignTicket, [["10", "1"], ["11", "2"]]);
});

test("кулдаун звонков не трогает чаты", async () => {
  const db = openDb(":memory:");
  let t = 1000;
  const hde = callSetup(db, ONLINE);
  const e = makeEngine(db, hde, { now: () => t });
  e.submit("10", { channel: "tg", kind: "call" });
  await e.idle();
  t += 60;
  e.submit("11", { channel: "tg", kind: "chat" });
  await e.idle();
  // Чат не фильтруется кулдауном, поэтому least_loaded снова выбирает сотрудника 1.
  assert.deepEqual(hde.calls.assignTicket, [["10", "1"], ["11", "1"]]);
});

test("в кулдауне все — звонок всё равно раздаётся", async () => {
  const db = openDb(":memory:");
  let t = 1000;
  const hde = callSetup(db, [{ id: "1", name: "Анна", online: true }]);
  const e = makeEngine(db, hde, { now: () => t });
  e.submit("10", { channel: "tg", kind: "call" });
  await e.idle();
  t += 10;
  e.submit("11", { channel: "tg", kind: "call" });
  await e.idle();
  assert.deepEqual(hde.calls.assignTicket, [["10", "1"], ["11", "1"]]);
});

test("call_cooldown_sec=0 выключает развод звонков", async () => {
  const db = openDb(":memory:");
  let t = 1000;
  const hde = callSetup(db, ONLINE);
  setSetting(db, "call_cooldown_sec", "0");
  const e = makeEngine(db, hde, { now: () => t });
  e.submit("10", { channel: "tg", kind: "call" });
  await e.idle();
  t += 60;
  e.submit("11", { channel: "tg", kind: "call" });
  await e.idle();
  assert.deepEqual(hde.calls.assignTicket, [["10", "1"], ["11", "1"]]);
});

test("в одном проходе очереди два звонка уходят разным", async () => {
  const db = openDb(":memory:");
  const staff = [];
  const hde = callSetup(db, staff);
  const e = makeEngine(db, hde);
  e.submit("10", { channel: "tg", kind: "call" });
  await e.idle();
  e.submit("11", { channel: "tg", kind: "call" });
  await e.idle();
  assert.equal(queueList(db).length, 2);
  staff.push({ id: "1", name: "Анна", online: true }, { id: "2", name: "Борис", online: true });
  await e.runQueueNow();
  assert.deepEqual(hde.calls.assignTicket, [["10", "1"], ["11", "2"]]);
});
```

- [ ] **Step 2: Запустить тесты, убедиться что падают**

Run: `cd backend && node --experimental-sqlite --test test/engine.test.js`
Expected: FAIL — оба звонка уходят одному сотруднику.

- [ ] **Step 3: Реализовать**

В `backend/src/engine.js`: в импорт из `./db.js` добавить `lastCallMap`, в импорт из `./picker.js` — `filterCallCooldown`.

Рядом с `fairWindowSec()` добавить:

```js
  function callCooldownSec() {
    return Math.max(0, Number(getSetting(db, "call_cooldown_sec", "600")) || 0);
  }
```

В `tryAssign` сразу после канального фильтра (после блока `if (!byChannel.length) {...}`) вставить:

```js
    // Кулдаун звонков: только для kind='call' и только мягко — если в кулдауне
    // все, раздаём всё равно. Локальный SELECT, до countInWork.
    let pool = byChannel;
    const kind = ctx.kind || "";
    if (kind === "call") {
      const cd = callCooldownSec();
      if (cd > 0) {
        const calls = ctx.lastCalls || lastCallMap(db, now() - cd);
        pool = filterCallCooldown(byChannel, calls, { cooldownSec: cd, now: now() });
      }
    }
```

Далее заменить `let candidates = byChannel;` на `let candidates = pool;` и в блоке лимита `candidates = byChannel.filter(...)` на `candidates = pool.filter(...)`.

В `runQueue` рядом с `const channels = channelPolicy();` добавить снимок звонков на проход:

```js
        const callCd = callCooldownSec();
        const lastCalls = callCd > 0 ? lastCallMap(db, now() - callCd) : null;
```

передать его в `tryAssign` (дописать в объект ctx): `lastCalls,`

и обновлять после успешного назначения звонка — рядом с обновлением `counts`:

```js
              if (lastCalls && item.kind === "call") lastCalls[r.picked.id] = r.assignedTs;
```

- [ ] **Step 4: Запустить тесты, убедиться что проходят**

Run: `cd backend && npm test`
Expected: PASS.

- [ ] **Step 5: Коммит**

```bash
git add backend/src/engine.js backend/test/engine.test.js
git commit -m "feat(engine): мягкий кулдаун на звонки (вебхук и батч очереди)"
```

---

### Task 11: Панель — тип обращения в журнале и сводке

**Files:**
- Modify: `panel/plugin.html` — `renderSummary` (около 583-611), отрисовка журнала (около 806-830), вёрстка заголовков таблиц (около 336-345 и 362-367)
- Modify: `backend/src/db.js` (новая `callCountsSince`), `backend/src/engine.js` — `distributionSummary` (около 86-108)
- Test: `backend/test/engine.test.js`

**Interfaces:**
- Consumes: `lastCallMap` (Task 8), поля `channel`/`kind` в строках журнала (Task 1).
- Produces: `engine.distributionSummary()` дополнительно отдаёт `callsToday` (число звонков за то же окно, что `assignedToday`).

- [ ] **Step 1: Написать падающий тест сводки**

```js
test("distributionSummary отдаёт число звонков за окно", async () => {
  const db = openDb(":memory:");
  setSetting(db, "fair_window_sec", "3600"); // скользящее окно, чтобы не зависеть от полуночи МСК
  const hde = mockHde({ staff: ONLINE });
  const e = makeEngine(db, hde);
  logResult(db, { ticketId: "1", userId: "1", userName: "Анна", result: "assigned", kind: "call" }, 900);
  logResult(db, { ticketId: "2", userId: "1", userName: "Анна", result: "assigned", kind: "chat" }, 950);
  touchOperator(db, "1", "Анна", 950);
  const row = e.distributionSummary().find((r) => r.id === "1");
  assert.equal(row.assignedToday, 2);
  assert.equal(row.callsToday, 1);
});
```

Импорты `logResult` и `touchOperator` в файле уже есть. Окно задано явно: при дефолте `fair_window_sec = 0` счётчик считает «календарный день по МСК», а инъектированное `now = 1000` (январь 1970) сделало бы тест зависимым от арифметики полуночи.

- [ ] **Step 2: Запустить тест, убедиться что падает**

Run: `cd backend && node --experimental-sqlite --test test/engine.test.js`
Expected: FAIL — `row.callsToday` undefined.

- [ ] **Step 3: Реализовать бекенд и панель**

В `backend/src/db.js` добавить рядом с `assignedCountsSince`:

```js
// Число ЗВОНКОВ за окно по сотрудникам — для колонки «звонков» в панели.
export function callCountsSince(db, sinceTs) {
  const m = {};
  for (const r of db.prepare(
    "SELECT user_id, COUNT(*) c FROM assignments WHERE result = 'assigned' AND kind = 'call' AND ts >= ? GROUP BY user_id"
  ).all(sinceTs)) m[r.user_id] = r.c;
  return m;
}
```

В `backend/src/engine.js` импортировать `callCountsSince` и в `distributionSummary` рядом с `const counts = assignedCountsSince(...)` добавить:

```js
      const calls = callCountsSince(db, windowStartTs(now(), fairWindowSec()));
```

и в пуш строки добавить поле:

```js
          callsToday: calls[id] || 0,
```

В `panel/plugin.html` в заголовке таблицы «Раздача сегодня» добавить колонку «звонков» (после «назначено»), в `renderSummary` — соответствующую ячейку:

```js
      tr.innerHTML = "<td>" + dot + "</td><td>" + name + "</td><td class=\"asg-sum-n\">" + it.assignedToday
        + "</td><td class=\"asg-sum-n\">" + (it.callsToday || 0) + "</td><td>" + load + "</td>";
```

В отрисовке журнала рядом с номером тикета добавить бейдж типа:

```js
    function kindBadge(r) {
      if (!r.channel && !r.kind) return "";
      var chan = r.channel === "tg" ? "TG" : (r.channel === "other" ? "Прочие" : esc(r.channel));
      var k = r.kind === "call" ? " · 📞" : (r.kind === "chat" ? " · 💬" : "");
      return ' <span class="asg-chip" style="font-size:11px;padding:2px 6px;">' + chan + k + "</span>";
    }
```

и подставить `kindBadge(r)` после `ticketLink(r.ticket_id)` в строке журнала.

- [ ] **Step 4: Запустить тесты и проверить панель в браузере**

Run: `cd backend && npm test`
Expected: PASS.

Затем в браузере: в «Раздаче сегодня» появилась колонка «звонков», в журнале у записей с метками виден бейдж `TG · 📞` / `TG · 💬` / `Прочие`, у старых записей бейджа нет.

- [ ] **Step 5: Коммит**

```bash
git add backend/src/db.js backend/src/engine.js backend/test/engine.test.js panel/plugin.html
git commit -m "feat(panel): счётчик звонков в сводке и бейдж канала/типа в журнале"
```

---

### Task 12: Уведомление о звонке агенту

**Files:**
- Modify: `backend/src/engine.js` (вызов `notifier.publish`), `backend/src/db.js` (`assignedForUserSince` — отдавать `kind`), `backend/src/app.js:134-138` (догон из журнала), `panel/notify.html` (текст тоста)
- Test: `backend/test/engine.test.js`

**Interfaces:**
- Consumes: `kind` в `ctx` (Task 4), поле `kind` в журнале (Task 1).
- Produces: событие SSE содержит поле `kind` (`"chat"` | `"call"` | `""`).

- [ ] **Step 1: Написать падающий тест**

```js
test("уведомление содержит тип обращения", async () => {
  const db = openDb(":memory:");
  setSetting(db, "trigger_mode", "tg_button");
  const published = [];
  const hde = mockHde({ staff: ONLINE });
  const e = makeEngine(db, hde, { notifier: { publish: (ev) => published.push(ev) } });
  e.submit("10", { channel: "tg", kind: "call" });
  await e.idle();
  assert.equal(published.length, 1);
  assert.equal(published[0].kind, "call");
});

test("догон из журнала отдаёт тип обращения", async () => {
  const db = openDb(":memory:");
  logResult(db, { ticketId: "10", userId: "5", result: "assigned", kind: "call" }, 900);
  const rows = assignedForUserSince(db, "5", 0);
  assert.equal(rows[0].kind, "call");
});
```

Второй тест живёт в `backend/test/db.test.js` (там же, где остальные тесты `assignedForUserSince`); импорт `assignedForUserSince` при необходимости дополнить.

- [ ] **Step 2: Запустить тест, убедиться что падает**

Run: `cd backend && node --experimental-sqlite --test test/engine.test.js`
Expected: FAIL — `published[0].kind` undefined.

- [ ] **Step 3: Реализовать**

В `backend/src/engine.js` в вызове публикации добавить поле:

```js
      notifier.publish({ ticketId, userId: picked.id, title: ticket.title, kind: ctx.kind || "", ts: assignedTs });
```

В `backend/src/app.js` в догоне из журнала прокинуть `kind` (в `assignedForUserSince` его надо начать отдавать). В `backend/src/db.js` изменить запрос:

```js
export function assignedForUserSince(db, userId, sinceTs) {
  return db.prepare(
    "SELECT ticket_id, ts, kind FROM assignments WHERE result = 'assigned' AND user_id = ? AND ts >= ? ORDER BY ts"
  ).all(String(userId), sinceTs);
}
```

и в `app.js`:

```js
        res.write(`data: ${JSON.stringify({ ticketId: r.ticket_id, userId, title: "", kind: r.kind || "", ts: r.ts })}\n\n`);
```

В `panel/notify.html` в функции показа тоста заголовок собирать по типу (только `textContent`, без `innerHTML`):

```js
      var head = data.kind === "call" ? "📞 Звонок · тикет #" + data.ticketId
                                      : "Тикет #" + data.ticketId + " назначен вам";
```

и использовать `head` там, где сейчас формируется текст «Тикет #N назначен вам».

- [ ] **Step 4: Запустить тесты, убедиться что проходят**

Run: `cd backend && npm test`
Expected: PASS.

- [ ] **Step 5: Коммит**

```bash
git add backend/src/engine.js backend/src/app.js backend/src/db.js panel/notify.html backend/test/engine.test.js
git commit -m "feat(notify): тип обращения в SSE-событии и «📞 Звонок» в тосте"
```

---

### Task 13: Документация этапа 2 и финальная проверка

**Files:**
- Modify: `README.md`, `CLAUDE.md`

- [ ] **Step 1: Дописать документацию**

README: в описание панели добавить поле «Пауза между звонками», колонку «звонков» и бейдж канала/типа в журнале; в раздел про уведомления — что для звонка тост другой. CLAUDE.md: в инвариант про уведомления добавить, что `kind` едет и в живом событии, и в догоне из журнала, по-прежнему без запросов к HDE.

- [ ] **Step 2: Полный прогон тестов**

Run: `cd backend && npm test`
Expected: PASS, ноль падений. Зафиксировать в сообщении о завершении фактический вывод, а не пересказ.

- [ ] **Step 3: Проверка инварианта «0 вызовов HDE»**

Прочитать диффы `engine.js`, `db.js`, `app.js`, `picker.js` и убедиться: не добавлено ни одного `hde.*`, ни одного `setInterval`/`setTimeout` вне существующего `scheduleQueue`. Это ключевой инвариант проекта — проверять глазами, а не предполагать.

- [ ] **Step 4: Коммит**

```bash
git add README.md CLAUDE.md
git commit -m "docs: панель и уведомления для типа обращения"
```

- [ ] **Step 5: Отчёт о готовности**

Сообщить: что сделано по этапам, фактический вывод `npm test`, что осталось руками — создать/поправить четыре правила в HDE по README, проверить источники Telegram (§13 спеки), обновить содержимое `plugin.html` и `notify.html` в админке HDE, и только потом переключить режим в панели.
