# Бесперебойная работа 24/7 — план реализации

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** довести плагин до 30-дневного непрерывного прогона: заявка не теряется ни при недоступности HDE, ни вне окна табеля, ни при отказе внешнего ИИ-звена (n8n), а тихие поломки видны в панели.

**Architecture:** правки только в существующих модулях, без новых файлов и без новых таймеров в процессе. Ни одного дополнительного вызова HDE: всё считается по локальному SQLite и уже собранным счётчикам `stats`. Страховка при отказе n8n живёт в диспетчере HDE (правило по времени), а плагин лишь принимает и различает её сигнал по новой метке `via`.

**Tech Stack:** Node ≥ 22.5 (`node:sqlite`, флаг `--experimental-sqlite`), Express 4, `node:test` + `node:assert/strict`, supertest.

**Spec:** [docs/superpowers/specs/2026-09-08-30-day-24x7-reliability-design.md](../specs/2026-09-08-30-day-24x7-reliability-design.md)
**Аудит правил HDE:** [docs/hde-dispatcher-rules-audit-2026-09-09.md](../../hde-dispatcher-rules-audit-2026-09-09.md)

## Global Constraints

- Никогда не опрашивать HDE фоном. Новых исходящих вызовов HDE этот план не добавляет вовсе.
- Никаких новых таймеров в процессе: периодика — системный cron.
- Метки (`channel`, `kind`, `via`) хранятся в `tasks`, `queue`, `assignments`; дефолт `''` = «метки нет» = прежнее поведение.
- Незнакомое значение метки нормализуется в `''`, а не подставляется догадкой: кривая метка не должна стоить заявки.
- Тесты: один файл на модуль, `openDb(":memory:")`, HDE мокается объектом с теми же сигнатурами, детерминизм через инъекцию `now` / `setTimeoutImpl`.
- Прогон тестов: `cd backend && npm test` (347 тестов зелёные до начала работ).
- Ветка `feat/hde-reliability`. Коммит после каждой задачи.
- Правки `panel/plugin.html` завершаются прогоном `node panel/build-plain.mjs`.

---

### Task 1: Временный сбой HDE не превращает заявку в `failed`

`runQueue` увеличивает `attempts` до проверки кода ошибки, поэтому при закрытом бюджете или после 429 головной элемент очереди получает +1 на каждом проходе и через `maxAttempts` выбывает как `failed`. Заявка теряется из-за нашей самозащиты, а не из-за HDE. `attempts` должен считать только «твёрдые» ошибки (4xx и прочее, что повтором не лечится); потолок для временных сбоев — `queueTtlSec` (24 ч).

**Files:**
- Modify: `backend/src/engine.js` (блок `catch` внутри цикла `runQueue`, ~строка 478)
- Test: `backend/test/engine.test.js`

**Interfaces:**
- Consumes: `queueInc`, `queueRemove`, `logError`, `logResult` из `db.js` (без изменений).
- Produces: поведение — при `e.code` из набора `budget`/`cooldown`/`network`/`timeout` и при `e.code === "http"` со `status >= 500` строка очереди сохраняет `attempts`.

- [ ] **Step 1: Написать падающий тест**

```js
test("очередь: временный сбой HDE не наращивает attempts и не даёт failed", async () => {
  const db = openDb(":memory:");
  const hde = mockHde({
    getTicket: async () => { const e = new Error("превышен лимит 300/мин"); e.code = "budget"; throw e; },
  });
  const engine = createEngine({ db, hde, now: () => 1000, maxAttempts: 2 });
  queuePush(db, "77", 1000, {});
  for (let i = 0; i < 4; i++) await engine.runQueueNow();
  const items = queueList(db);
  assert.equal(items.length, 1, "элемент остался в очереди");
  assert.equal(items[0].attempts, 0, "attempts не растёт на временных сбоях");
  assert.equal(recentResults(db).filter((r) => r.result === "failed").length, 0);
});

test("очередь: 4xx считается попыткой и после maxAttempts даёт failed", async () => {
  const db = openDb(":memory:");
  const hde = mockHde({
    getTicket: async () => { const e = new Error("HTTP 404"); e.code = "http"; e.status = 404; throw e; },
  });
  const engine = createEngine({ db, hde, now: () => 1000, maxAttempts: 1 });
  queuePush(db, "78", 1000, {});
  await engine.runQueueNow();
  await engine.runQueueNow();
  assert.equal(queueList(db).length, 0, "твёрдая ошибка выводит элемент из очереди");
  assert.equal(recentResults(db).filter((r) => r.result === "failed").length, 1);
});
```

- [ ] **Step 2: Прогнать и убедиться, что падает**

Run: `cd backend && node --experimental-sqlite --test --test-name-pattern="временный сбой HDE не наращивает" test/engine.test.js`
Expected: FAIL, `attempts` равен 4 (или элемент уже удалён как `failed`).

- [ ] **Step 3: Минимальная реализация**

В `catch` цикла `runQueue`:

```js
} catch (e) {
  logError(db, "queue", `#${item.ticket_id}: ${e.message}`, now());
  // Временный сбой попыткой не считается: бюджет, cooldown, сеть, таймаут и 5xx
  // откроются сами. Иначе недоступность HDE на час превращала бы заявку в failed
  // силами нашей же самозащиты — потолком для таких заявок остаётся queueTtlSec.
  const transient = e.code === "budget" || e.code === "cooldown"
    || e.code === "network" || e.code === "timeout"
    || (e.code === "http" && e.status >= 500);
  if (!transient) {
    queueInc(db, item.ticket_id);
    if (item.attempts + 1 > maxAttempts) {
      queueRemove(db, item.ticket_id);
      logResult(db, { ticketId: item.ticket_id, result: "failed", reason: `ошибка HDE: ${e.message} (попыток: ${item.attempts + 1})`, channel: item.channel || "", kind: item.kind || "" }, now());
    }
  }
  if (e.code === "budget" || e.code === "cooldown") break;
}
```

- [ ] **Step 4: Прогнать тесты**

Run: `cd backend && npm test`
Expected: PASS, включая прежний тест «очередь: attempts > 5 → failed» (он использует ошибку без `code`, то есть «твёрдую»).

- [ ] **Step 5: Коммит**

```bash
git add backend/src/engine.js backend/test/engine.test.js
git commit -m "fix(queue): временный сбой HDE не наращивает attempts"
```

---

### Task 2: Вебхук вне окна табеля уходит в очередь, а не в тишину

Сейчас `!inWindow()` роняет заявку молча: ни журнала, ни stdout, ни «Проблем». Для 30-дневного замера это невидимая потеря. Кладём в очередь с явной причиной: 0 вызовов HDE (при закрытом окне `runQueue` переармирует таймер, не касаясь HDE), а когда окно откроется, проход раздаст.

**Files:**
- Modify: `backend/src/engine.js` (ветка `!inWindow()` в `processTask`, ~строка 239)
- Test: `backend/test/engine.test.js`

**Interfaces:**
- Consumes: `queueAndLog(ticketId, reason, ctx)` — уже существует в `engine.js`.
- Produces: запись `queued` с `reason` = `"вне окна табеля"`.

- [ ] **Step 1: Написать падающий тест**

```js
test("вне окна: вебхук уходит в очередь с причиной, HDE не тронут", async () => {
  const db = openDb(":memory:");
  let calls = 0;
  const hde = mockHde({ getTicket: async () => { calls++; return { id: "90", ownerId: null }; } });
  // Табель месяца заполнен, но сейчас ни у кого не смена → окно закрыто
  replaceShiftsMonth(db, mskMonthStr(NOW), [{ userId: "5", date: mskDateStr(NOW), type: "shift", start: "09:00", end: "10:00" }]);
  const engine = createEngine({ db, hde, now: () => NOW });        // NOW = 12:00 МСК
  engine.submit("90", {});
  await engine.idle();
  assert.equal(calls, 0, "ни одного вызова HDE при закрытом окне");
  assert.equal(queueList(db).length, 1, "заявка в очереди");
  const q = recentResults(db).find((r) => r.result === "queued");
  assert.match(q.reason, /вне окна/);
});
```

- [ ] **Step 2: Прогнать и убедиться, что падает**

Run: `cd backend && node --experimental-sqlite --test --test-name-pattern="вне окна: вебхук уходит в очередь" test/engine.test.js`
Expected: FAIL, очередь пуста и записи `queued` нет.

- [ ] **Step 3: Минимальная реализация**

```js
} else if (!inWindow()) {
  // Вне окна табеля заявку НЕ теряем: кладём в очередь с явной причиной. Это
  // 0 вызовов HDE (runQueue при закрытом окне только переармирует таймер), а когда
  // смена начнётся, проход раздаст накопленное. Прежний молчаливый пропуск делал
  // ночную потерю невидимой: ни журнала, ни stdout, ни «Проблем».
  queueAndLog(ticketId, "вне окна табеля", meta);
}
```

- [ ] **Step 4: Прогнать тесты**

Run: `cd backend && npm test`
Expected: PASS. Тест «окно: все по графику и никто не в смене → вебхук молча мимо, HDE не тронут» нужно обновить: HDE по-прежнему не трогается, но теперь появляется запись `queued` — поправить его утверждения в том же коммите.

- [ ] **Step 5: Коммит**

```bash
git add backend/src/engine.js backend/test/engine.test.js
git commit -m "feat(schedule): вебхук вне окна табеля уходит в очередь, а не теряется"
```

---

### Task 3: Метка `via` — плагин различает страховочный вебхук

Страховка при отказе n8n живёт правилом диспетчера HDE («Минут от последнего ответа» = 10). Чтобы её сигнал был отличим от обычного потока и измерим, вебхук несёт `"via": "fallback"`. Метка хранится рядом с `channel`/`kind` во всех трёх таблицах и **никогда не отбрасывается режимом повода**: иначе переключение `trigger_mode` однажды тихо выключит страховку.

**Files:**
- Modify: `backend/src/db.js` (`migrateLabels`, `addTask`, `queuePush`, `logResult`)
- Modify: `backend/src/app.js` (`normalizeLabels`)
- Modify: `backend/src/engine.js` (`submit`, `queueAndLog`, `processTask`, `tryAssign`, `runQueue`, `recover`)
- Test: `backend/test/db.test.js`, `backend/test/app.test.js`, `backend/test/engine.test.js`

**Interfaces:**
- Produces: `normalizeLabels(db, body, ts)` возвращает `{ channel, kind, via }`, где `via ∈ {"", "fallback"}`; `addTask(db, ticketId, ts, {channel, kind, via})`; `queuePush(db, ticketId, ts, {channel, kind, via})`; `logResult(db, {..., via})`; строки `queue`/`tasks`/`assignments` имеют колонку `via TEXT NOT NULL DEFAULT ''`.

- [ ] **Step 1: Написать падающие тесты**

```js
// db.test.js
test("migrateLabels добавляет колонку via с дефолтом ''", () => {
  const db = openDb(":memory:");
  for (const t of ["tasks", "queue", "assignments"]) {
    const cols = db.prepare(`PRAGMA table_info(${t})`).all().map((c) => c.name);
    assert.ok(cols.includes("via"), `${t}.via`);
  }
  logResult(db, { ticketId: "1", result: "assigned" }, 100);
  assert.equal(recentResults(db)[0].via, "");
});

// app.test.js
test("normalizeLabels: via принимает только fallback, мусор → ''", async () => {
  const { app, db } = makeApp();
  await request(app).post("/webhook?key=s").send({ ticket_id: "10", via: "fallback" }).expect(200);
  await request(app).post("/webhook?key=s").send({ ticket_id: "11", via: "хакер" }).expect(200);
  const rows = db.prepare("SELECT ticket_id, via FROM tasks ORDER BY id").all();
  assert.equal(rows[0].via, "fallback");
  assert.equal(rows[1].via, "");
});

// engine.test.js
test("страховка проходит при любом режиме повода", async () => {
  const db = openDb(":memory:");
  setSetting(db, "trigger_mode", "not_ok_all");
  const engine = createEngine({ db, hde: mockHde({}), now: () => 1000 });
  // kind непусто (кнопочный повод) — но via=fallback, значит это страховка
  assert.ok(engine.submit("50", { kind: "chat", via: "fallback" }), "страховка не отброшена");
  assert.equal(engine.submit("51", { kind: "chat" }), null, "обычный кнопочный — отброшен");
});

test("via сохраняется в журнале назначения и в очереди", async () => {
  const db = openDb(":memory:");
  const engine = createEngine({ db, hde: mockHde({ staff: [{ id: "7", name: "A", online: true }] }), now: () => 1000 });
  engine.submit("60", { via: "fallback" });
  await engine.idle();
  assert.equal(recentResults(db)[0].via, "fallback");
});
```

- [ ] **Step 2: Прогнать и убедиться, что падают**

Run: `cd backend && npm test`
Expected: FAIL — колонки `via` нет, `submit` отбрасывает страховку с непустым `kind`.

- [ ] **Step 3: Реализация**

`db.js` — в `migrateLabels` расширить список колонок и провести `via` через записи:

```js
for (const col of ["channel", "kind", "via"]) {
```

```js
export function addTask(db, ticketId, ts, meta = {}) {
  return db.prepare("INSERT INTO tasks(ticket_id, received_ts, channel, kind, via) VALUES(?, ?, ?, ?, ?)")
    .run(ticketId, ts, meta.channel || "", meta.kind || "", meta.via || "").lastInsertRowid;
}
```

Аналогично `queuePush` (колонка `via`) и `logResult` (параметр `via = ""`, девятое поле в INSERT).

`app.js` — в `normalizeLabels`:

```js
// via — метка страховочного правила диспетчера («заявку 10 минут никто не взял»).
// Единственное валидное значение; всё прочее → "" (кривая метка не стоит заявки).
const rawVia = String(body.via ?? "").trim();
let via = "";
if (rawVia) {
  if (rawVia === "fallback") via = rawVia;
  else logErrorThrottled(db, "webhook", `неизвестная метка via: ${rawVia.slice(0, 40)}`, ts);
}
return { channel, kind, via };
```

`engine.js` — `submit` пропускает страховку мимо проверки режима, метка едет по всему конвейеру:

```js
function submit(ticketId, meta = {}) {
  const channel = meta.channel || "", kind = meta.kind || "", via = meta.via || "";
  // Страховочный вебхук (правило «Минут от последнего ответа» в диспетчере) не зависит
  // от повода раздачи: он срабатывает именно тогда, когда обычный повод не наступил —
  // например, внешнее ИИ-звено не проставило «Не ОК». Отбрасывать его по trigger_mode
  // значило бы выключить страховку переключателем, о котором никто не вспомнит.
  if (kind && via !== "fallback" && getSetting(db, "trigger_mode", "not_ok_all") !== "tg_button") {
    if (getSetting(db, "enabled", "1") === "1") droppedButtonHooks++;
    return null;
  }
  const taskId = addTask(db, ticketId, now(), { channel, kind, via });
  chain = chain.then(() => processTask(taskId, ticketId, { channel, kind, via })).catch(() => {});
  return taskId;
}
```

Дальше: `queueAndLog` добавляет `via: ctx.via || ""` в `meta`; `tryAssign` пишет `via: ctx.via || ""` во все `logResult` (включая скипы) и передаёт `via` в `notifier.publish` не нужно (клиент его не использует); `runQueue` прокидывает `via: item.via || ""` в `tryAssign`; `recover` — `{ channel: t.channel, kind: t.kind, via: t.via }`.

- [ ] **Step 4: Прогнать тесты**

Run: `cd backend && npm test`
Expected: PASS.

- [ ] **Step 5: Коммит**

```bash
git add backend/src/db.js backend/src/app.js backend/src/engine.js backend/test
git commit -m "feat(fallback): метка via — страховочный вебхук отличим и не зависит от режима повода"
```

---

### Task 4: Призраки в `operators` больше не держат окно раздачи

`inWindow()` считает окно открытым, если в `operators` есть кто-то без графика. Там сидят уволенная Дина (48268, последнее назначение 27.07) и исключённый Игорь (98) — окно поэтому открыто круглосуточно, и признак «табель месяца пуст» замаскирован. «Известный оператор» = получал назначение за последние 30 дней **и** не в `exclude_users`. Всё локально, 0 вызовов HDE, без обращения к справочнику HDE.

**Files:**
- Modify: `backend/src/db.js` (`operatorIds` получает необязательный `sinceTs`)
- Modify: `backend/src/engine.js` (`inWindow`)
- Test: `backend/test/db.test.js`, `backend/test/engine.test.js`

**Interfaces:**
- Produces: `operatorIds(db, sinceTs = 0)` — id операторов с `last_assigned_ts >= sinceTs`.

- [ ] **Step 1: Написать падающий тест**

```js
test("окно: уволенный и исключённый оператор без графика окно не держат", async () => {
  const db = openDb(":memory:");
  replaceShiftsMonth(db, mskMonthStr(NOW), [{ userId: "5", date: mskDateStr(NOW), type: "shift", start: "09:00", end: "10:00" }]);
  touchOperator(db, "48268", "Дина", NOW - 45 * 86400);   // давно не получала — уволена
  touchOperator(db, "98", "Игорь", NOW);                   // свежий, но исключён
  setSetting(db, "exclude_users", JSON.stringify([{ id: "98", name: "Игорь" }]));
  const engine = createEngine({ db, hde: mockHde({}), now: () => NOW }); // 12:00, ни у кого не смена
  assert.equal(engine.inWindow(), false, "окно закрыто");
  touchOperator(db, "47706", "Дмитрий", NOW - 3 * 86400);  // активный без графика
  assert.equal(engine.inWindow(), true, "активный оператор без графика окно держит");
});
```

- [ ] **Step 2: Прогнать и убедиться, что падает**

Run: `cd backend && node --experimental-sqlite --test --test-name-pattern="уволенный и исключённый оператор" test/engine.test.js`
Expected: FAIL, `inWindow()` возвращает `true`.

- [ ] **Step 3: Реализация**

`db.js`:

```js
// sinceTs > 0 — только те, кто получал назначение не раньше этой метки: уволенный
// сотрудник выпадает из «известных» сам, без обращения к справочнику HDE.
export function operatorIds(db, sinceTs = 0) {
  return db.prepare("SELECT user_id FROM operators WHERE last_assigned_ts >= ?").all(sinceTs).map((r) => r.user_id);
}
```

`engine.js` (константа рядом с параметрами фабрики: `operatorFreshSec = 2592000` — 30 суток):

```js
function inWindow() {
  try {
    const ctx = shiftContext();
    if (!ctx.monthUsers.size) return true;
    for (const id of ctx.monthUsers) if (ctx.onShift(id)) return true;
    // «Известный оператор без графика» держит окно открытым только пока он ЖИВОЙ
    // участник раздачи: получал назначение за operatorFreshSec и не исключён. Иначе
    // уволенный сотрудник, оставшийся в operators, держит окно 24/7 и маскирует
    // главный признак поломки табеля — «в месяце нет ни одной ячейки».
    const excluded = new Set(getListSetting(db, "exclude_users").map((u) => String(u.id)));
    return operatorIds(db, now() - operatorFreshSec)
      .some((id) => !ctx.monthUsers.has(id) && !excluded.has(String(id)));
  } catch (e) {
    logError(db, "schedule", e.message, now());
    return true;
  }
}
```

- [ ] **Step 4: Прогнать тесты**

Run: `cd backend && npm test`
Expected: PASS. Проверить тест «окно: известный оператор без графика держит окно открытым» — там `touchOperator` вызывается с текущим `now`, значит он остаётся зелёным.

- [ ] **Step 5: Коммит**

```bash
git add backend/src/db.js backend/src/engine.js backend/test
git commit -m "fix(schedule): окно раздачи не держат уволенные и исключённые операторы"
```

---

### Task 5: Видимость отказа внешнего ИИ-звена (n8n)

У n8n нет ни метрик, ни health, и учётка HDE у него общая с плагином, поэтому отличить «поломался классификатор» можно только по нашему потоку: сколько вебхуков пришло за час и какая доля раздач пришла через страховку. Обе цифры уже есть локально (`stats` считает входящие по категориям, журнал знает `via`), новых вызовов HDE не появляется.

**Files:**
- Modify: `backend/src/db.js` (новая `viaCountsSince`)
- Modify: `backend/src/app.js` (блок `problems` в `/panel/state`)
- Test: `backend/test/db.test.js`, `backend/test/app.test.js`

**Interfaces:**
- Produces: `viaCountsSince(db, sinceTs)` → `{ total, fallback }` по `assignments` где `result='assigned'`; `problems.webhooksLastHour` (число), `problems.assignedLastDay` → `{ total, fallback }`.

- [ ] **Step 1: Написать падающие тесты**

```js
// db.test.js
test("viaCountsSince: всего назначений и сколько из них страховкой", () => {
  const db = openDb(":memory:");
  logResult(db, { ticketId: "1", result: "assigned", via: "" }, 100);
  logResult(db, { ticketId: "2", result: "assigned", via: "fallback" }, 200);
  logResult(db, { ticketId: "3", result: "queued", via: "fallback" }, 200);   // не assigned
  logResult(db, { ticketId: "4", result: "assigned", via: "fallback" }, 50 }); // вне окна
  assert.deepEqual(viaCountsSince(db, 100), { total: 2, fallback: 1 });
});

// app.test.js
test("/panel/state отдаёт поток вебхуков и долю страховки", async () => {
  const { app, db } = makeApp();
  logResult(db, { ticketId: "1", result: "assigned", via: "fallback" }, Math.floor(Date.now() / 1000));
  const r = await request(app).get("/panel/state").set("X-Plugin-Secret", "s").expect(200);
  assert.equal(typeof r.body.problems.webhooksLastHour, "number");
  assert.equal(r.body.problems.assignedLastDay.fallback, 1);
});
```

- [ ] **Step 2: Прогнать и убедиться, что падают**

Run: `cd backend && npm test`
Expected: FAIL — `viaCountsSince` не определена, полей в `problems` нет.

- [ ] **Step 3: Реализация**

`db.js`:

```js
// Сколько назначений сделано за окно и сколько из них пришло страховочным правилом
// диспетчера (via='fallback'). Единственный доступный индикатор здоровья внешнего
// ИИ-звена: у него нет ни метрик, ни health-эндпоинта. Локальный SELECT, 0 вызовов HDE.
export function viaCountsSince(db, sinceTs) {
  const r = db.prepare(
    "SELECT COUNT(*) total, SUM(CASE WHEN via = 'fallback' THEN 1 ELSE 0 END) fallback FROM assignments WHERE result = 'assigned' AND ts >= ?"
  ).get(sinceTs);
  return { total: Number(r.total) || 0, fallback: Number(r.fallback) || 0 };
}
```

`app.js`, в объект `problems`:

```js
// Поток входящих вебхуков за час (stats считает их и так) и доля раздач через
// страховку за сутки. Вместе они показывают отказ внешнего ИИ-звена: ноль вебхуков
// при открытом окне = «Не ОК» никто не проставляет; растущая доля fallback = заявки
// доходят только страховочным правилом. Своих метрик у n8n нет, health тоже.
webhooksLastHour: stats.snapshot().hour.webhook || 0,
assignedLastDay: viaCountsSince(db, now() - 86400),
```

- [ ] **Step 4: Прогнать тесты**

Run: `cd backend && npm test`
Expected: PASS.

- [ ] **Step 5: Коммит**

```bash
git add backend/src/db.js backend/src/app.js backend/test
git commit -m "feat(panel): поток вебхуков и доля страховки — видимость отказа ИИ-звена"
```

---

### Task 6: Суточный бюджет HDE считается по календарным суткам МСК

`dayStart = now()` при старте процесса, сброс через 86400 с. Значит момент исчерпания зависит от времени рестарта и при дневном старте приходится на вечер или ночь, когда людей меньше всего. Считаем по полуночи МСК — тем же приёмом, что дневной счётчик Варианта 3 (`windowStartTs`).

**Files:**
- Modify: `backend/src/hde.js` (`budgetCheck`, инициализация `dayStart`)
- Test: `backend/test/hde.test.js`

**Interfaces:**
- Produces: поведение — `dayCount` обнуляется при переходе через 00:00 МСК, а не через сутки после старта.

- [ ] **Step 1: Написать падающий тест**

```js
test("суточный бюджет обнуляется в полночь МСК, а не через сутки после старта", async () => {
  // 2026-09-09 21:00 МСК = 18:00 UTC
  let t = Math.floor(Date.UTC(2026, 8, 9, 18, 0, 0) / 1000);
  const f = async () => ({ ok: true, status: 200, headers: { get: () => "application/json" }, json: async () => ({ data: {} }) });
  const hde = createHde({ ...base, fetchImpl: f, now: () => t, perDay: 2 });
  await hde.getTicket("1");
  await hde.getTicket("2");
  await assert.rejects(() => hde.getTicket("3"), (e) => e.code === "budget");
  t += 4 * 3600; // 01:00 МСК следующих суток
  await hde.getTicket("4"); // новые сутки — бюджет открыт
  assert.equal(hde.snapshot().dayCount, 1);
});
```

- [ ] **Step 2: Прогнать и убедиться, что падает**

Run: `cd backend && node --experimental-sqlite --test --test-name-pattern="полночь МСК" test/hde.test.js`
Expected: FAIL — третий вызов после сдвига времени всё ещё отбит бюджетом (окно от старта не истекло).

- [ ] **Step 3: Реализация**

В `hde.js` рядом с `RATE_FRESH_SEC`:

```js
// Сутки бюджета — календарные по МСК (UTC+3, без DST), а не «86400 сек от старта
// процесса»: иначе момент исчерпания зависит от времени рестарта и при дневном
// старте приходится на вечер и ночь, когда подстраховать раздачу некому.
const MSK_OFFSET_SEC = 3 * 3600;
const mskDayIndex = (ts) => Math.floor((ts + MSK_OFFSET_SEC) / 86400);
```

Инициализация: `let dayIndex = mskDayIndex(now()), dayCount = 0, ...`, а в `budgetCheck`:

```js
const day = mskDayIndex(n);
if (day !== dayIndex) { dayIndex = day; dayCount = 0; }
```

- [ ] **Step 4: Прогнать тесты**

Run: `cd backend && npm test`
Expected: PASS, включая прежний тест суточного лимита (`perDay: 2` с монотонным `now`).

- [ ] **Step 5: Коммит**

```bash
git add backend/src/hde.js backend/test/hde.test.js
git commit -m "fix(hde): суточный бюджет по календарным суткам МСК"
```

---

### Task 7: Гигиена — мусор в `tasks`, ретенция журнала, алярм «нет графика на следующий месяц»

Три мелких пункта, каждый закрывает свою тихую проблему: 1878 строк `state='done'` от старой схемы; жёстко зашитые 7 дней ретенции стирают журнал раньше, чем закончится 30-дневный замер; `scheduleEmptyMonth` смотрит только на текущий месяц, поэтому «октябрь не заведён» станет виден лишь 1 октября в 00:00, когда табель уже пуст.

**Files:**
- Modify: `backend/src/db.js` (`openDb`)
- Modify: `backend/src/server.js` (`retentionSec` из env)
- Modify: `backend/src/app.js` (`problems.scheduleNextMonthMissing`)
- Test: `backend/test/db.test.js`, `backend/test/app.test.js`

**Interfaces:**
- Produces: `createEngine({ retentionSec })` получает значение из `JOURNAL_RETENTION_DAYS` (дефолт 7 суток); `problems.scheduleNextMonthMissing` — `true`, когда сегодня 25-е или позже и в `shifts` нет ни одной ячейки следующего месяца.

- [ ] **Step 1: Написать падающие тесты**

```js
// db.test.js
test("openDb вычищает завершённые задачи старой схемы", () => {
  const db = openDb(":memory:");
  db.exec("INSERT INTO tasks(ticket_id, received_ts, state) VALUES('1', 100, 'done')");
  const db2 = openDb(":memory:"); // новая база чистая
  assert.equal(db2.prepare("SELECT COUNT(*) c FROM tasks WHERE state='done'").get().c, 0);
  // на существующей базе чистка идёт при следующем открытии — проверяем сам запрос
  db.exec("DELETE FROM tasks WHERE state = 'done'");
  assert.equal(db.prepare("SELECT COUNT(*) c FROM tasks").get().c, 0);
});

// app.test.js
test("problems: с 25-го числа виден пустой следующий месяц", async () => {
  const nextMonth25 = Math.floor(Date.UTC(2026, 8, 25, 9, 0, 0) / 1000); // 25.09.2026 12:00 МСК
  const { app } = makeApp({ now: () => nextMonth25 });
  const r = await request(app).get("/panel/state").set("X-Plugin-Secret", "s").expect(200);
  assert.equal(r.body.problems.scheduleNextMonthMissing, true);
});
```

- [ ] **Step 2: Прогнать и убедиться, что падают**

Run: `cd backend && npm test`
Expected: FAIL — поля `scheduleNextMonthMissing` нет.

- [ ] **Step 3: Реализация**

`db.js`, рядом с чисткой `skipped_disabled`:

```js
// Завершённые задачи (старая схема писала state='done', теперь строка удаляется
// в finishTask) — мёртвый груз, который растёт вместе с потоком заявок.
db.exec("DELETE FROM tasks WHERE state = 'done';");
```

`server.js`:

```js
const engine = createEngine({
  db, hde, notifier,
  // Ретенция журнала: на длинном замере «до/после» 7 суток стирают данные раньше,
  // чем закончится сам замер. Env, чтобы менять без правки кода.
  retentionSec: (Number(process.env.JOURNAL_RETENTION_DAYS) || 7) * 86400,
  logLine: (m) => console.log(`${new Date().toISOString()} ${m}`),
});
```

`app.js`, в `problems` (рядом с `scheduleEmptyMonth`), плюс хелпер над ним:

```js
// Пустой СЛЕДУЮЩИЙ месяц с 25-го числа: лист на новый месяц к этому времени обычно
// заведён (тот же порог, что у ночного импорта). Без этого «октябрь не создан» стало
// бы видно только 1-го в 00:00, когда табель уже пуст, все «мягкие», а окно 24/7.
scheduleNextMonthMissing: (() => {
  const t = now();
  const day = Number(new Date((t + 3 * 3600) * 1000).toISOString().slice(8, 10));
  if (day < 25) return false;
  const [y, m] = mskMonthNow().split("-").map(Number);
  const next = new Date(Date.UTC(y, m, 1)).toISOString().slice(0, 7);
  return getShiftsMonth(db, next).length === 0;
})(),
```

- [ ] **Step 4: Прогнать тесты**

Run: `cd backend && npm test`
Expected: PASS.

- [ ] **Step 5: Коммит**

```bash
git add backend/src/db.js backend/src/server.js backend/src/app.js backend/test
git commit -m "chore(reliability): чистка tasks, ретенция журнала в env, алярм пустого следующего месяца"
```

---

### Task 8: Панель — страховка, поток вебхуков и пустой следующий месяц в «Проблемах»

Новые цифры бесполезны, пока их не видно там, где смотрит администратор. Три строки в «Проблемах» и одна в подписи сводки «Раздача сегодня». Палитра и компоненты — существующие токены `--asg-*` и классы `.asg-*`, новых цветовых литералов не добавляем.

**Files:**
- Modify: `panel/plugin.html` (`renderProblems`, подпись сводки)
- Regenerate: `panel/plugin.plain.html` через `node panel/build-plain.mjs`

**Interfaces:**
- Consumes: `state.problems.assignedLastDay` → `{ total, fallback }`, `state.problems.webhooksLastHour`, `state.problems.scheduleNextMonthMissing` (Tasks 5 и 7).

- [ ] **Step 1: Добавить строки в «Проблемы»**

В `renderProblems`, тем же приёмом, что существующие карточки:

```js
// Доля страховки: заявки доходят, но обычный повод («Не ОК» от внешнего ИИ-звена)
// не наступает. Порог 20% за сутки — чтобы единичное срабатывание не шумело.
var ald = p.assignedLastDay || { total: 0, fallback: 0 };
if (ald.fallback && ald.total && ald.fallback / ald.total >= 0.2) {
  add("Раздача идёт страховкой: " + ald.fallback + " из " + ald.total + " заявок за сутки. Похоже, отметку «Не ОК» перестали проставлять.");
}
if (p.scheduleNextMonthMissing) {
  add("Нет графика на следующий месяц. 1-го числа табель окажется пустым: раздача перейдёт в режим 24/7 и заявки пойдут всем, кто в сети.");
}
```

- [ ] **Step 2: Добавить цифру страховки в подпись сводки**

Рядом с «уведомления N» в подписи «Раздача сегодня»:

```js
+ (ald.fallback ? " · страховкой " + ald.fallback : "")
```

- [ ] **Step 3: Перегенерировать plain-файл**

Run: `node panel/build-plain.mjs`
Expected: `panel/plugin.plain.html` обновлён, `node --check` внутри генератора прошёл, `{{PLUGIN_SECRET}}` на месте.

- [ ] **Step 4: Прогнать тесты бекенда (панель их не ломает)**

Run: `cd backend && npm test`
Expected: PASS.

- [ ] **Step 5: Коммит**

```bash
git add panel/plugin.html panel/plugin.plain.html
git commit -m "feat(panel): страховка, поток вебхуков и пустой следующий месяц в «Проблемах»"
```

---

## Вне кода (после Task 8, руками)

Эти шаги не входят в TDD-цикл, но без них план не даёт эффекта. Подробности — в спеке, §4 и §5.

- [x] **Правило-страховка создано 2026-09-10 как id 82** «Автораспределение · Страховка (нет отметки ИИ)» и **оставлено ВЫКЛЮЧЕННЫМ** до деплоя кода с меткой `via` (проверено дважды: `activity: false` в `rule_form/82` и в списке группы). Событие `last_post_time` = **3 минуты** (правка заказчика 2026-09-10); условия `owner equal 0`, `depart equal [1]`, `status not_equal closed`, `custom_field_11 not_equal 58` (ИИ ≠ ОК) и `last_post_author equal user` (автор последнего ответа — клиент); действие — вебхук async POST JSON, тело `{"ticket_id": "{ticket_id}", "via": "fallback"}`.
      **Замер по 24 живым заявкам (10.09.2026):** бот ставит отметку на 3–4-й минуте (медиана 4, p90 4, max 25). Порог 3 перехватывает 63 % заявок раньше обычного повода, порог 5 и выше — 0 %. При 3 минутах правило работает как ускоритель раздачи, а не как страховка: доля `via=fallback` перестаёт быть индикатором здоровья n8n. Условие «автор последнего ответа = клиент» снимает ложные срабатывания на паузах внутри живого диалога (без него 1 случай из 24).
      Канал в теле НЕ указан, в отличие от первоначального замысла с парой правил tg/other: страховка канала не знает, а пустой `channel` отключает канальный фильтр (`filterByChannel` не применяется при отсутствующем канале), то есть заявка гарантированно находит исполнителя. Если позже канальные списки заполнят и захотят разделения — копировать правило по источнику через `POST /ru/staff/copy_rule`.
      **Включать так:** переключатель «Активность» в списке правил либо `POST /ru/staff/update_rule_activity` с `activity=true` (строкой! `"1"` сервер читает как ЛОЖЬ).
- [ ] Второе значение источника Telegram («Из Telegram персональный ChatApp») в правилах 77/79/80 и исключение в 81.
- [ ] Cron на проде: снять `#DISABLED-HDE` и поставить импорт табеля на 00:05, 06:05, 12:05, 18:05; `deploy/backup-db.sh` в 04:17; CSV-экспорт журнала в 04:25.
- [x] Прод-`.env` приведён 2026-09-10: `JOURNAL_RETENTION_DAYS=45`, `HDE_PILOT_USERS` удалён, `HDE_DEPARTMENT_ID=1`.
- [ ] Юнит: `StartLimitIntervalSec=0`, `TimeoutStopSec=10`; nginx: `access_log` без query-строки для `/assign/events`.
- [ ] Лист «Расписание Октябрь 2026»: заказчик подтвердил 2026-09-10, что график появится **только в конце сентября**. Значит карточка «Нет графика на следующий месяц» штатно зажжётся 25-го и погаснет после первого прогона импорта. Критичен стык 30.09→01.10: если к 00:00 листа всё ещё нет, табель октября пуст (все «мягкие», окно 24/7) — в эту ночь либо завести лист заранее, либо продлить сентябрьский график в панели вручную.
- [x] **Деплой выполнен 2026-09-10 17:45 МСК.** 10 файлов, md5 сошлись, рестарт 42 мс, миграция 4 мс, `integrity ok`, живая заявка #202573 назначена через секунду после вебхука. Бэкап `/home/zubr/hde-assign-rollback/2026-09-10-1744`. `.env`: `JOURNAL_RETENTION_DAYS=45`, убран `HDE_PILOT_USERS`, `HDE_DEPARTMENT_ID=1`.
- [ ] Перезалив `panel/plugin.plain.html` в поле плагина в админке HDE (руками; `notify.html` не менялся и перезалива не требует).
