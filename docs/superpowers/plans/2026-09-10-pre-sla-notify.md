# Pre-SLA уведомления исполнителю — план реализации

> **Внимание: поведение отсчёта изменено 2026-09-11.** Тост и чип pre-SLA больше не
> снимаются по времени (константы `SLA_LINGER_MS` нет), а восстановление после
> перезагрузки ограничено сутками (`SLA_CATCHUP_SEC`). План оставлен как исторический
> документ; актуальное описание — в [README.md](../../../README.md) и
> [CLAUDE.md](../../../CLAUDE.md).

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Исполнитель тикета получает в браузере тост с обратным отсчётом за 3 минуты до сгорания SLA на ответ, и отсчёт гаснет, как только любой сотрудник ответил клиенту.

**Architecture:** Таймер отдаёт диспетчер HDE (событие «Минут от последнего ответа» = 7 при SLA 10 мин), вебхук с полем `event` маршрутизируется в новый модуль `sla.js`, событие уезжает адресату по существующему SSE как **именованное** (`event: pre_sla`), а обратный отсчёт рисует браузер из дедлайна на узле тоста. Ноль новых таймеров в бекенде, ноль фонового опроса HDE, не больше одного `getTicket` на алярм.

**Tech Stack:** Node.js ≥ 22.5 (`node:sqlite`, флаг `--experimental-sqlite`), Express 4, `node:test` + `node:assert/strict`, supertest, vanilla ES5-совместимый JS в плагинах HDE, `node:vm` для тестов клиентского плагина.

**Spec:** [docs/superpowers/specs/2026-09-10-pre-sla-notify-design.md](../specs/2026-09-10-pre-sla-notify-design.md)

## Global Constraints

- **Никакого фонового опроса HDE.** Вызовы уходят только в ответ на событие. Новых `setInterval`/`setTimeout` в бекенде не появляется вовсе.
- **Не больше одного `hde.getTicket` на алярм**, и ноль — если правило диспетчера подставило `owner_id` в тело вебхука. Стоп-сигнал (`staff_reply`) — всегда ноль вызовов HDE.
- **Persist-first:** запись в SQLite до публикации события; ответ вебхуку 200 после записи.
- **Всё, что касается уведомлений, живёт в `try/catch`** и не роняет конвейер раздачи (принцип `maybePrune` / `notifier.publish`).
- **Одна строка stdout на решение** через инъектируемый `logLine` (в тестах — тишина по умолчанию).
- SLA на ответ сотрудника после ответа клиента = **10 минут** (оба SLA-плана инсталляции, проверено 2026-09-10). Порог правила = **7 минут**. `PRE_SLA_WARN_SEC` = **180**, `PRE_SLA_DEDUP_SEC` = **600**.
- Тесты запускаются из `backend/`: `npm test` (это `node --experimental-sqlite --test`). Один тест на модуль, БД в тестах — `openDb(":memory:")`.
- Плагины HDE (`panel/*.html`) пишутся в ES5-стиле: `var`, `function`, без стрелок, без `const`/`let`, без шаблонных строк. Данные в DOM — только через `textContent`, никогда `innerHTML`.
- Русские комментарии в коде, как во всём репозитории. Коммиты — русские, с `Co-Authored-By: Claude Fable 5.1 <noreply@anthropic.com>`.

---

## Порядок и зависимости

```
Task 1 (db)  ──►  Task 2 (sla.js)  ──►  Task 4 (app: webhook)  ──►  Task 6 (server)
                        ▲                      ▲
Task 3 (notify.js) ─────┴──────────────────────┘
                                        Task 5 (app: /events + problems)
Task 7 (notify.html: событие+тост) ──► Task 8 (чип) ──► Task 9 (звук)
Task 10 (build-demo.mjs + шаблон демки) ──► Task 11 (docs)
```

## Файлы

**Создаются:**
- `backend/src/sla.js` — фабрика `createSlaAlerts`: приём `pre_sla`/`staff_reply`, дедуп, разрешение владельца, запись, публикация. Единственное место логики pre-SLA.
- `backend/test/sla.test.js` — тесты модуля.
- `backend/test/notify-demo.test.js` — сверка собранной демки с файлом в репозитории.
- `panel/notify-demo.tpl.html` — шаблон демки (панель кнопок + шим окружения HDE + маркер).
- `panel/build-demo.mjs` — генератор `panel/notify-demo.html` из шаблона и боевого `panel/notify.html`.

**Изменяются:**
- `backend/src/db.js` — таблица `sla_alerts` + пять функций доступа + строка в `pruneOld`.
- `backend/src/notify.js` — типизированные события (`type`, `deadlineTs`), именованные SSE-фреймы, фильтр replay по дедлайну.
- `backend/src/app.js` — маршрутизация `/webhook` по `event`, догон живых алярмов в `/events`, `problems.preSlaLastDay`.
- `backend/src/server.js` — сборка `createSlaAlerts`, env.
- `backend/.env.example` — `PRE_SLA_WARN_SEC`, `PRE_SLA_DEDUP_SEC`.
- `backend/test/db.test.js`, `backend/test/notify.test.js`, `backend/test/app.test.js`, `backend/test/notify-client.test.js` — новые сценарии.
- `panel/notify.html` — обработчики `pre_sla`/`pre_sla_clear`, тост-счётчик, чип, второй звук.
- `panel/notify-demo.html` — становится производным артефактом (генерируется).
- `README.md`, `CLAUDE.md` — правила диспетчера, env, инвариант.

---

### Task 1: Схема `sla_alerts` и функции доступа

**Files:**
- Modify: `backend/src/db.js` (блок `openDb` после индекса `idx_shifts_date`; `pruneOld` в конце файла)
- Test: `backend/test/db.test.js`

**Interfaces:**
- Consumes: `openDb`, `pruneOld` (существуют).
- Produces:
  - `slaAlertActive(db, ticketId, sinceTs)` → `{id, ticket_id, user_id, title, fired_ts, deadline_ts, cleared_ts} | undefined` — живой (непогашенный) алярм по тикету, выстреливший не раньше `sinceTs`.
  - `slaAlertInsert(db, {ticketId, userId, title, firedTs, deadlineTs})` → `number` (id строки).
  - `slaAlertClear(db, ticketId, ts)` → `Array<{user_id: string}>` — кого уведомить о снятии; пустой массив, если гасить было нечего.
  - `slaAlertsActiveForUser(db, userId, nowTs)` → `Array<{ticket_id, title, fired_ts, deadline_ts}>` — живые алярмы с дедлайном в будущем.
  - `slaCountsSince(db, sinceTs)` → `{fired: number, cleared: number}`.
  - `pruneOld(db, olderThanTs, shiftsBeforeDate)` → возвращаемый объект дополняется полем `slaAlerts: number`.

- [ ] **Step 1: Написать падающие тесты**

Добавить в конец `backend/test/db.test.js` (импорт новых функций дописать в существующий `import { ... } from "../src/db.js"` вверху файла):

```js
test("sla_alerts: insert + слепок живого алярма по тикету", () => {
  const db = openDb(":memory:");
  slaAlertInsert(db, { ticketId: "42", userId: "98", title: "Тема", firedTs: 1000, deadlineTs: 1180 });
  const a = slaAlertActive(db, "42", 400);
  assert.equal(a.user_id, "98");
  assert.equal(a.deadline_ts, 1180);
  assert.equal(a.cleared_ts, null);
  assert.equal(slaAlertActive(db, "43", 400), undefined, "чужой тикет не находится");
});

test("sla_alerts: погашенный и слишком старый алярм живыми не считаются", () => {
  const db = openDb(":memory:");
  slaAlertInsert(db, { ticketId: "42", userId: "98", title: "", firedTs: 1000, deadlineTs: 1180 });
  assert.ok(slaAlertActive(db, "42", 400), "пока живой");
  slaAlertClear(db, "42", 1100);
  assert.equal(slaAlertActive(db, "42", 400), undefined, "погашенный — не живой");

  slaAlertInsert(db, { ticketId: "77", userId: "98", title: "", firedTs: 1000, deadlineTs: 1180 });
  assert.equal(slaAlertActive(db, "77", 1500), undefined, "старше окна дедупа — не живой");
});

test("sla_alerts: clear возвращает адресатов и гасит только непогашенные", () => {
  const db = openDb(":memory:");
  slaAlertInsert(db, { ticketId: "42", userId: "98", title: "", firedTs: 1000, deadlineTs: 1180 });
  assert.deepEqual(slaAlertClear(db, "42", 1100).map((r) => r.user_id), ["98"]);
  assert.deepEqual(slaAlertClear(db, "42", 1150), [], "повторный стоп — некого уведомлять");
  assert.deepEqual(slaAlertClear(db, "999", 1150), [], "неизвестный тикет — тишина");
});

test("sla_alerts: догон отдаёт только живые с дедлайном в будущем", () => {
  const db = openDb(":memory:");
  slaAlertInsert(db, { ticketId: "1", userId: "98", title: "A", firedTs: 1000, deadlineTs: 1180 });
  slaAlertInsert(db, { ticketId: "2", userId: "98", title: "B", firedTs: 900, deadlineTs: 1080 }); // просрочен
  slaAlertInsert(db, { ticketId: "3", userId: "98", title: "C", firedTs: 1000, deadlineTs: 1200 });
  slaAlertInsert(db, { ticketId: "4", userId: "77", title: "D", firedTs: 1000, deadlineTs: 1200 }); // чужой
  slaAlertClear(db, "3", 1050);                                                                    // погашен
  const rows = slaAlertsActiveForUser(db, "98", 1100);
  assert.deepEqual(rows.map((r) => r.ticket_id), ["1"]);
  assert.equal(rows[0].title, "A");
});

test("sla_alerts: счётчики за сутки", () => {
  const db = openDb(":memory:");
  slaAlertInsert(db, { ticketId: "1", userId: "98", title: "", firedTs: 1000, deadlineTs: 1180 });
  slaAlertInsert(db, { ticketId: "2", userId: "98", title: "", firedTs: 1000, deadlineTs: 1180 });
  slaAlertInsert(db, { ticketId: "3", userId: "98", title: "", firedTs: 100, deadlineTs: 280 }); // вне окна
  slaAlertClear(db, "1", 1100);
  assert.deepEqual(slaCountsSince(db, 500), { fired: 2, cleared: 1 });
});

test("pruneOld: чистит и sla_alerts по fired_ts", () => {
  const db = openDb(":memory:");
  slaAlertInsert(db, { ticketId: "1", userId: "98", title: "", firedTs: 100, deadlineTs: 280 });
  slaAlertInsert(db, { ticketId: "2", userId: "98", title: "", firedTs: 1000, deadlineTs: 1180 });
  const removed = pruneOld(db, 900);
  assert.equal(removed.slaAlerts, 1);
  assert.equal(db.prepare("SELECT COUNT(*) c FROM sla_alerts").get().c, 1);
});
```

- [ ] **Step 2: Запустить тесты и убедиться, что падают**

Run: `cd backend && node --experimental-sqlite --test test/db.test.js`
Expected: FAIL — `slaAlertInsert is not defined` (и остальные новые функции).

- [ ] **Step 3: Добавить таблицу в `openDb`**

В `backend/src/db.js`, внутри шаблонной строки `db.exec(...)` в `openDb`, сразу после строки `CREATE INDEX IF NOT EXISTS idx_shifts_date ON shifts(date);`:

```sql
    -- Pre-SLA алярмы: «клиент ждёт, SLA на ответ сгорит через warnSec». Таймер отдаёт
    -- правило диспетчера HDE, здесь только факт и дедлайн — фонового опроса нет.
    -- id, а не ticket_id PK: один тикет проходит несколько циклов «клиент написал →
    -- сотрудник ответил» за день, и история нужна счётчикам «Проблем».
    CREATE TABLE IF NOT EXISTS sla_alerts (
      id          INTEGER PRIMARY KEY AUTOINCREMENT,
      ticket_id   TEXT    NOT NULL,
      user_id     TEXT    NOT NULL,
      title       TEXT    NOT NULL DEFAULT '',
      fired_ts    INTEGER NOT NULL,
      deadline_ts INTEGER NOT NULL,
      cleared_ts  INTEGER
    );
    -- Дедуп по тикету и стоп-сигнал бьют по непогашенным — частичный индекс убирает SCAN
    -- (стоп-вебхук приходит на КАЖДЫЙ ответ сотрудника в отделе, это десятки раз в день).
    CREATE INDEX IF NOT EXISTS idx_sla_ticket_open ON sla_alerts(ticket_id) WHERE cleared_ts IS NULL;
    -- Догон при подключении агента: живые алярмы конкретного пользователя.
    CREATE INDEX IF NOT EXISTS idx_sla_user_deadline ON sla_alerts(user_id, deadline_ts) WHERE cleared_ts IS NULL;
    -- Ретенция и счётчики за сутки идут по fired_ts.
    CREATE INDEX IF NOT EXISTS idx_sla_fired ON sla_alerts(fired_ts);
```

- [ ] **Step 4: Добавить функции доступа**

В `backend/src/db.js` перед секцией «— Табель смен» (то есть после `assignedForUserSince`):

```js
// — Pre-SLA алярмы: локальный SQLite, HDE не трогаем —

// Живой алярм по тикету: не погашен и выстрелил не раньше sinceTs. На нём стоит дедуп
// (повторный вебхук того же цикла ничего не публикует) — семантика повторного
// срабатывания события диспетчера живьём не проверена, и дедуп делает нас к ней
// нечувствительными.
export function slaAlertActive(db, ticketId, sinceTs) {
  return db.prepare(
    "SELECT * FROM sla_alerts WHERE ticket_id = ? AND cleared_ts IS NULL AND fired_ts >= ? ORDER BY id DESC LIMIT 1"
  ).get(String(ticketId), sinceTs);
}

export function slaAlertInsert(db, { ticketId, userId, title = "", firedTs, deadlineTs }) {
  const r = db.prepare(
    "INSERT INTO sla_alerts(ticket_id, user_id, title, fired_ts, deadline_ts) VALUES(?, ?, ?, ?, ?)"
  ).run(String(ticketId), String(userId), String(title).slice(0, 300), firedTs, deadlineTs);
  return Number(r.lastInsertRowid);
}

// Гасит все непогашенные алярмы тикета и отдаёт, кого уведомить о снятии. Пустой массив —
// штатный и самый частый случай: стоп-вебхук приходит на каждый ответ сотрудника, а
// алярм по этому тикету обычно не выстреливал.
export function slaAlertClear(db, ticketId, ts) {
  const rows = db.prepare(
    "SELECT DISTINCT user_id FROM sla_alerts WHERE ticket_id = ? AND cleared_ts IS NULL"
  ).all(String(ticketId));
  if (!rows.length) return [];
  db.prepare("UPDATE sla_alerts SET cleared_ts = ? WHERE ticket_id = ? AND cleared_ts IS NULL")
    .run(ts, String(ticketId));
  return rows;
}

// Догон при подключении агента: живые алярмы с дедлайном в будущем. Отдаётся при КАЖДОМ
// подключении, независимо от since — перезагрузил страницу, отсчёт должен появиться снова.
export function slaAlertsActiveForUser(db, userId, nowTs) {
  return db.prepare(
    "SELECT ticket_id, title, fired_ts, deadline_ts FROM sla_alerts WHERE user_id = ? AND cleared_ts IS NULL AND deadline_ts > ? ORDER BY deadline_ts"
  ).all(String(userId), nowTs);
}

export function slaCountsSince(db, sinceTs) {
  const r = db.prepare(
    "SELECT COUNT(*) AS fired, SUM(CASE WHEN cleared_ts IS NOT NULL THEN 1 ELSE 0 END) AS cleared FROM sla_alerts WHERE fired_ts >= ?"
  ).get(sinceTs);
  return { fired: Number(r.fired || 0), cleared: Number(r.cleared || 0) };
}
```

- [ ] **Step 5: Дополнить `pruneOld`**

В `backend/src/db.js` в теле `pruneOld` перед `return`:

```js
  // Алярмы pre-SLA: та же 7-дневная ретенция, что у журнала. По fired_ts, а не по
  // deadline_ts — второй у просроченного всегда в прошлом, и разницы нет, но fired_ts
  // покрыт индексом и совпадает по смыслу с ts остальных таблиц.
  const slaAlerts = db.prepare("DELETE FROM sla_alerts WHERE fired_ts < ?").run(olderThanTs).changes;
```

И в объекте `return` добавить `slaAlerts`:

```js
  return { assignments, errors, shifts, slaAlerts };
```

- [ ] **Step 6: Запустить тесты**

Run: `cd backend && node --experimental-sqlite --test test/db.test.js`
Expected: PASS, все тесты файла (старые тоже — `pruneOld` расширен полем, старые проверки полей `assignments`/`errors`/`shifts` не меняются).

- [ ] **Step 7: Коммит**

```bash
git add backend/src/db.js backend/test/db.test.js
git commit -m "feat(db): таблица sla_alerts и функции доступа для pre-SLA алярмов

Co-Authored-By: Claude Fable 5.1 <noreply@anthropic.com>"
```

---

### Task 2: Модуль `sla.js`

**Files:**
- Create: `backend/src/sla.js`
- Create: `backend/test/sla.test.js`

**Interfaces:**
- Consumes: `slaAlertActive`, `slaAlertInsert`, `slaAlertClear` (Task 1); `logError`, `logErrorThrottled` (существуют в `db.js`); `hde.getTicket(id)` → `{id, ownerId, title, statusId, ...}`, `hde.isClosedStatus(statusId)` → `boolean` (существуют); `notifier.publish({...})` (расширяется в Task 3, но вызывается уже здесь — в тестах мок).
- Produces:
  - `createSlaAlerts({db, hde, notifier, now, warnSec, dedupSec, logLine})` → `{onPreSla, onStaffReply}`.
  - `onPreSla(ticketId, body)` → `Promise<"published" | "dup" | "dropped">`. Никогда не отклоняется (reject): все ошибки ловятся внутри и дают `"dropped"`.
  - `onStaffReply(ticketId)` → `"cleared" | "noop"`. Синхронная, ноль вызовов HDE.

- [ ] **Step 1: Написать падающие тесты**

Создать `backend/test/sla.test.js`:

```js
// Pre-SLA алярмы: приём сигналов диспетчера HDE, дедуп, разрешение владельца, стоп.
//
// Главное, что здесь проверяется, — цена в вызовах HDE. Таймер отдаёт сам HDE (правило
// «Минут от последнего ответа»), поэтому модуль обязан обходиться нулём вызовов, когда
// правило подставило owner_id, и ровно одним getTicket, когда не подставило. Стоп-сигнал
// приходит на КАЖДЫЙ ответ сотрудника в отделе — он не имеет права стоить вызова вообще.
import { test } from "node:test";
import assert from "node:assert/strict";
import { openDb, recentErrors, slaAlertActive, slaAlertsActiveForUser } from "../src/db.js";
import { createSlaAlerts } from "../src/sla.js";

function stubHde(over = {}) {
  const calls = [];
  return {
    calls,
    getTicket: async (id) => { calls.push(id); return { id, ownerId: "98", title: "Тема", statusId: "open" }; },
    isClosedStatus: (s) => s === "closed",
    ...over,
  };
}
function stubNotifier() {
  const published = [];
  return { published, publish: (e) => { published.push(e); return published.length; } };
}
function make(db, { hde = stubHde(), notifier = stubNotifier(), now = () => 1000, warnSec = 180, dedupSec = 600 } = {}) {
  return { sla: createSlaAlerts({ db, hde, notifier, now, warnSec, dedupSec }), hde, notifier };
}

test("owner_id из тела вебхука: ноль вызовов HDE, publish с дедлайном now + warnSec", async () => {
  const db = openDb(":memory:");
  const { sla, hde, notifier } = make(db);
  assert.equal(await sla.onPreSla("42", { owner_id: "98" }), "published");
  assert.equal(hde.calls.length, 0, "правило подставило владельца — идти в HDE незачем");
  assert.deepEqual(notifier.published, [
    { type: "pre_sla", ticketId: "42", userId: "98", title: "", deadlineTs: 1180, ts: 1000 },
  ]);
  assert.equal(slaAlertActive(db, "42", 0).deadline_ts, 1180, "persist-first: строка есть");
});

test("owner_id не подставлен (литерал): один getTicket, title из тикета, запись в errors", async () => {
  const db = openDb(":memory:");
  const { sla, hde, notifier } = make(db);
  assert.equal(await sla.onPreSla("42", { owner_id: "{owner_id}" }), "published");
  assert.deepEqual(hde.calls, ["42"], "ровно один вызов");
  assert.equal(notifier.published[0].userId, "98");
  assert.equal(notifier.published[0].title, "Тема");
  assert.ok(
    recentErrors(db, 10).some((e) => e.kind === "webhook" && /owner_id/.test(e.message)),
    "админ должен узнать, что плейсхолдер не работает"
  );
});

test("тикет без исполнителя и закрытый тикет — dropped, ничего не публикуется", async () => {
  const db = openDb(":memory:");
  const noOwner = stubHde({ getTicket: async () => ({ ownerId: null, title: "", statusId: "open" }) });
  const a = make(db, { hde: noOwner });
  assert.equal(await a.sla.onPreSla("42", {}), "dropped");
  assert.equal(a.notifier.published.length, 0);

  const closed = stubHde({ getTicket: async () => ({ ownerId: "98", title: "", statusId: "closed" }) });
  const b = make(db, { hde: closed });
  assert.equal(await b.sla.onPreSla("43", {}), "dropped");
  assert.equal(b.notifier.published.length, 0);
  assert.equal(slaAlertActive(db, "43", 0), undefined);
});

test("ошибка HDE: dropped, запись в errors, наружу не бросает", async () => {
  const db = openDb(":memory:");
  const boom = stubHde({ getTicket: async () => { const e = new Error("бюджет исчерпан"); e.code = "budget"; throw e; } });
  const { sla, notifier } = make(db, { hde: boom });
  assert.equal(await sla.onPreSla("42", {}), "dropped");
  assert.equal(notifier.published.length, 0);
  assert.ok(recentErrors(db, 10).some((e) => e.kind === "sla"));
});

test("дедуп: повтор внутри окна не публикует, после стопа — новый алярм", async () => {
  const db = openDb(":memory:");
  let t = 1000;
  const { sla, notifier } = make(db, { now: () => t });
  assert.equal(await sla.onPreSla("42", { owner_id: "98" }), "published");
  t = 1100;
  assert.equal(await sla.onPreSla("42", { owner_id: "98" }), "dup", "то же срабатывание правила");
  assert.equal(notifier.published.length, 1);

  assert.equal(sla.onStaffReply("42"), "cleared");
  t = 1200;
  assert.equal(await sla.onPreSla("42", { owner_id: "98" }), "published", "новый цикл ожидания — новый алярм");
  assert.equal(notifier.published.length, 3, "два pre_sla и один pre_sla_clear");
});

test("дедуп не держит дольше окна: алярм старше dedupSec живым не считается", async () => {
  const db = openDb(":memory:");
  let t = 1000;
  const { sla } = make(db, { now: () => t, dedupSec: 600 });
  await sla.onPreSla("42", { owner_id: "98" });
  t = 1000 + 601;
  assert.equal(await sla.onPreSla("42", { owner_id: "98" }), "published");
});

test("стоп: гасит алярм, публикует pre_sla_clear адресату, без алярма — noop и ноль вызовов HDE", async () => {
  const db = openDb(":memory:");
  const { sla, hde, notifier } = make(db);
  assert.equal(sla.onStaffReply("999"), "noop", "самый частый случай — ответ по тикету без алярма");
  assert.equal(notifier.published.length, 0);
  assert.equal(hde.calls.length, 0);

  await sla.onPreSla("42", { owner_id: "98" });
  assert.equal(sla.onStaffReply("42"), "cleared");
  assert.deepEqual(notifier.published[1], { type: "pre_sla_clear", ticketId: "42", userId: "98", ts: 1000 });
  assert.equal(slaAlertsActiveForUser(db, "98", 900).length, 0, "погашенный в догон не попадает");
  assert.equal(hde.calls.length, 0, "стоп-сигнал никогда не ходит в HDE");
});

test("сбой publish не мешает записи: строка в БД остаётся, ошибка в журнале", async () => {
  const db = openDb(":memory:");
  const bad = { publish: () => { throw new Error("сокет умер"); } };
  const { sla } = make(db, { notifier: bad });
  assert.equal(await sla.onPreSla("42", { owner_id: "98" }), "published");
  assert.ok(slaAlertActive(db, "42", 0), "догон отдаст этот алярм при следующем подключении");
  assert.ok(recentErrors(db, 10).some((e) => e.kind === "sla"));
});

test("мусорный owner_id в теле игнорируется и уходит в getTicket", async () => {
  const db = openDb(":memory:");
  const { sla, hde } = make(db);
  await sla.onPreSla("42", { owner_id: "0" });          // 0 = «нет исполнителя» в HDE
  await sla.onPreSla("43", { owner_id: "abc" });
  assert.deepEqual(hde.calls, ["42", "43"]);
});

test("logLine пишет по строке на каждое решение", async () => {
  const db = openDb(":memory:");
  const lines = [];
  const sla = createSlaAlerts({ db, hde: stubHde(), notifier: stubNotifier(), now: () => 1000, logLine: (m) => lines.push(m) });
  await sla.onPreSla("42", { owner_id: "98" });
  await sla.onPreSla("42", { owner_id: "98" });
  sla.onStaffReply("42");
  assert.equal(lines.length, 3);
  assert.match(lines[0], /^pre_sla #42/);
  assert.match(lines[1], /^pre_sla_dup #42/);
  assert.match(lines[2], /^pre_sla_clear #42/);
});
```

- [ ] **Step 2: Запустить тест и убедиться, что падает**

Run: `cd backend && node --experimental-sqlite --test test/sla.test.js`
Expected: FAIL — `Cannot find module '../src/sla.js'`.

- [ ] **Step 3: Написать модуль**

Создать `backend/src/sla.js`:

```js
import { slaAlertActive, slaAlertInsert, slaAlertClear, logError, logErrorThrottled } from "./db.js";

// Pre-SLA: предупреждение исполнителю за warnSec до сгорания SLA на ответ.
//
// Таймер здесь НЕ живёт. Его отдаёт правило диспетчера HDE («Минут от последнего ответа»
// = SLA − warnSec, при условии «Автор последнего ответа = Клиент»), которое шлёт вебхук
// с event: "pre_sla". Сверку «сотрудник уже ответил» тоже делает HDE — условием правила в
// момент срабатывания, плюс стоп-вебхуком event: "staff_reply" на любой ответ сотрудника.
// Поэтому в модуле нет ни таймеров, ни опроса: цена алярма — ноль вызовов HDE, если
// правило подставило owner_id, и ровно один getTicket, если не подставило.
//
// Обработка НЕ идёт через chain движка: гонки за кандидата тут нет, а зависший на HDE
// конвейер раздачи не должен задерживать алярм, которому жить три минуты.
const OWNER_RE = /^\d{1,20}$/;

export function createSlaAlerts({
  db, hde, notifier,
  now = () => Math.floor(Date.now() / 1000),
  // Сколько остаётся до сгорания SLA в момент срабатывания правила. Значение связано с
  // порогом правила в диспетчере (порог = SLA − warnSec): меняется одно — меняется другое.
  warnSec = 180,
  // Окно «живого» алярма по тикету = длина SLA на ответ. Внутри него повторный вебхук по
  // тому же тикету считается тем же срабатыванием и ничего не публикует.
  dedupSec = 600,
  logLine = () => {},
}) {
  function say(msg) {
    try { logLine(msg); } catch { /* лог не важнее алярма */ }
  }

  // Владелец из тела вебхука, если правило его подставило. "0" — это «нет исполнителя» в
  // HDE, а литерал {owner_id} означает, что подстановки нет вовсе: оба случая — не владелец.
  function ownerFromBody(body) {
    const raw = String((body && (body.owner_id ?? body.ownerId)) ?? "").trim();
    return OWNER_RE.test(raw) && raw !== "0" ? raw : null;
  }

  async function onPreSla(ticketId, body = {}) {
    const ts = now();
    try {
      // Дедуп до всего остального: он локальный и снимает вопрос о том, срабатывает ли
      // событие диспетчера повторно каждую минуту, пока условие держится.
      if (slaAlertActive(db, ticketId, ts - dedupSec)) {
        say(`pre_sla_dup #${ticketId}`);
        return "dup";
      }

      let userId = ownerFromBody(body);
      let title = "";
      let src = "body";
      if (!userId) {
        // Плейсхолдер {owner_id} в теле правила может не поддерживаться — тогда админ
        // должен об этом узнать, но алярм из-за этого терять нельзя. Троттл на час:
        // сообщение повторялось бы на каждом срабатывании и выело бы все десять слотов
        // «Проблем» (recentErrors отдаёт 10).
        logErrorThrottled(db, "webhook", "pre_sla: правило не подставило owner_id — владелец берётся отдельным запросом к HDE", ts);
        const ticket = await hde.getTicket(ticketId);
        if (!ticket || !ticket.ownerId) {
          say(`pre_sla_dropped #${ticketId} reason=no_owner`);
          return "dropped";
        }
        if (hde.isClosedStatus(ticket.statusId)) {
          say(`pre_sla_dropped #${ticketId} reason=closed`);
          return "dropped";
        }
        userId = String(ticket.ownerId);
        title = ticket.title || "";
        src = "ticket";
      }

      const deadlineTs = ts + warnSec;
      // Persist-first: строка появляется до публикации. Если доставка сорвётся, алярм
      // отдаст догон при следующем подключении агента (slaAlertsActiveForUser).
      slaAlertInsert(db, { ticketId, userId, title, firedTs: ts, deadlineTs });
      say(`pre_sla #${ticketId} → ${userId} дедлайн=${new Date(deadlineTs * 1000).toISOString()} src=${src}`);
      try {
        notifier.publish({ type: "pre_sla", ticketId: String(ticketId), userId, title, deadlineTs, ts });
      } catch (e) {
        logError(db, "sla", `#${ticketId}: доставка pre_sla: ${e.message}`, ts);
      }
      return "published";
    } catch (e) {
      // Ретраев нет и быть не может: алярм имеет смысл только ближайшие warnSec секунд,
      // откладывать его некуда. Это осознанная плата за отсутствие фоновых механизмов —
      // и она не платится вовсе, когда правило подставляет owner_id.
      logError(db, "sla", `#${ticketId}: ${e.code ? e.code + ": " : ""}${e.message}`, now());
      say(`pre_sla_dropped #${ticketId} reason=${e.code || "error"}`);
      return "dropped";
    }
  }

  // Стоп-сигнал: любой сотрудник ответил клиенту. Приходит на КАЖДЫЙ ответ сотрудника в
  // отделе (десятки в день), поэтому обязан быть дешёвым: один локальный UPDATE, ноль
  // вызовов HDE, и молчание, когда гасить нечего.
  function onStaffReply(ticketId) {
    const ts = now();
    try {
      const targets = slaAlertClear(db, ticketId, ts);
      if (!targets.length) return "noop";
      say(`pre_sla_clear #${ticketId}`);
      for (const t of targets) {
        try {
          notifier.publish({ type: "pre_sla_clear", ticketId: String(ticketId), userId: String(t.user_id), ts });
        } catch (e) {
          logError(db, "sla", `#${ticketId}: доставка pre_sla_clear: ${e.message}`, ts);
        }
      }
      return "cleared";
    } catch (e) {
      logError(db, "sla", `#${ticketId}: стоп: ${e.message}`, ts);
      return "noop";
    }
  }

  return { onPreSla, onStaffReply };
}
```

- [ ] **Step 4: Запустить тесты**

Run: `cd backend && node --experimental-sqlite --test test/sla.test.js`
Expected: PASS, 10 тестов.

- [ ] **Step 5: Коммит**

```bash
git add backend/src/sla.js backend/test/sla.test.js
git commit -m "feat(sla): модуль pre-SLA алярмов — дедуп, разрешение владельца, стоп-сигнал

Co-Authored-By: Claude Fable 5.1 <noreply@anthropic.com>"
```

---

### Task 3: Типизированные события в `notify.js`

**Files:**
- Modify: `backend/src/notify.js` (функции `frameOf`, `subscribe`, `publish`)
- Test: `backend/test/notify.test.js`

**Interfaces:**
- Consumes: ничего нового.
- Produces:
  - `publish({type = "assigned", ticketId, userId, title = "", kind = "", deadlineTs, ts})` — при `type === "assigned"` фрейм прежний (безымянное сообщение, поля `ticketId/userId/title/kind/ts`); иначе фрейм с `event: <type>` и полями `ticketId/userId/ts` плюс `title`/`deadlineTs` для `pre_sla`.
  - `subscribe(res, userId, lastEventId, minTs)` — replay пропускает события `type === "pre_sla"` с `deadlineTs <= now()`.

- [ ] **Step 1: Написать падающие тесты**

Добавить в `backend/test/notify.test.js`:

```js
// Именованное событие SSE — это и есть обратная совместимость. EventSource.onmessage
// получает только безымянные сообщения, поэтому прежняя версия notify.html, ещё
// загруженная у агентов в момент обновления файла в админке, pre_sla просто не увидит —
// вместо того чтобы показать его как «Тикет #N назначен вам».
test("assigned остаётся безымянным событием, pre_sla — именованным", () => {
  const n = createNotifier({ now: () => 1000 });
  const a = mockRes();
  n.subscribe(a, "7");
  n.publish({ ticketId: "42", userId: "7", title: "Тема" });
  n.publish({ type: "pre_sla", ticketId: "43", userId: "7", title: "Тема", deadlineTs: 1180 });
  const raw = a.chunks.join("");
  const blocks = raw.split("\n\n").filter(Boolean);
  assert.ok(!blocks[0].includes("event:"), "назначение — без имени события");
  assert.ok(blocks[1].includes("event: pre_sla"), "pre-SLA — именованное");
});

test("pre_sla несёт deadlineTs, pre_sla_clear — только адрес и время", () => {
  const n = createNotifier({ now: () => 1000 });
  const a = mockRes();
  n.subscribe(a, "7");
  n.publish({ type: "pre_sla", ticketId: "42", userId: "7", title: "Тема", deadlineTs: 1180 });
  n.publish({ type: "pre_sla_clear", ticketId: "42", userId: "7" });
  const evs = payloads(a);
  assert.deepEqual(evs[0], { ticketId: "42", userId: "7", title: "Тема", deadlineTs: 1180, ts: 1000 });
  assert.deepEqual(evs[1], { ticketId: "42", userId: "7", ts: 1000 });
});

// Просроченный отсчёт показывать нечего: реконнект после обрыва не должен вываливать
// счётчик, который истёк ещё до подключения.
test("replay пропускает pre_sla с прошедшим дедлайном и отдаёт живой", () => {
  let t = 1000;
  const n = createNotifier({ now: () => t });
  n.publish({ type: "pre_sla", ticketId: "1", userId: "7", deadlineTs: 1100 });
  n.publish({ type: "pre_sla", ticketId: "2", userId: "7", deadlineTs: 1400 });
  t = 1200;
  const a = mockRes();
  n.subscribe(a, "7", 0, 0);
  assert.deepEqual(payloads(a).map((e) => e.ticketId), ["2"]);
});

test("replay pre_sla сохраняет имя события и метку catchup", () => {
  const n = createNotifier({ now: () => 1000 });
  n.publish({ type: "pre_sla", ticketId: "42", userId: "7", deadlineTs: 1400 });
  const a = mockRes();
  n.subscribe(a, "7", 0, 0);
  const raw = a.chunks.join("");
  assert.ok(raw.includes("event: pre_sla"));
  assert.equal(payloads(a)[0].catchup, true);
});

test("replay pre_sla_clear отдаётся всегда — он идемпотентен", () => {
  let t = 1000;
  const n = createNotifier({ now: () => t });
  n.publish({ type: "pre_sla_clear", ticketId: "42", userId: "7" });
  t = 5000;
  const a = mockRes();
  n.subscribe(a, "7", 0, 0);
  assert.deepEqual(payloads(a).map((e) => e.ticketId), ["42"]);
});
```

- [ ] **Step 2: Запустить и убедиться, что падает**

Run: `cd backend && node --experimental-sqlite --test test/notify.test.js`
Expected: FAIL — фрейм `pre_sla` уходит без `event:`, в теле нет `deadlineTs`.

- [ ] **Step 3: Переписать `frameOf`, `publish` и фильтр replay**

В `backend/src/notify.js` заменить `frameOf`:

```js
  // Именованное событие (event: <type>) — не косметика, а обратная совместимость:
  // EventSource.onmessage получает ТОЛЬКО безымянные сообщения. Прежняя версия
  // notify.html, всё ещё загруженная у агентов в момент обновления файла в админке HDE,
  // pre_sla не увидит вовсе — вместо того чтобы показать его как «назначен вам».
  // Поэтому назначение остаётся безымянным (формат не меняется ни на байт), а всё новое
  // едет с именем.
  function frameOf(id, type, data) {
    const head = type && type !== "assigned" ? `event: ${type}\n` : "";
    return `id: ${id}\n${head}data: ${JSON.stringify(data)}\n\n`;
  }
```

Заменить `publish`:

```js
  // Тело события собирается по типу. Поле, не перечисленное здесь, молча исчезает по
  // пути от движка к агенту, поэтому ключи всегда явные. Порядок ключей у assigned
  // совпадает с догоном из журнала в app.js — фрейм должен быть один и тот же.
  function publish({ type = "assigned", ticketId, userId, title = "", kind = "", deadlineTs = 0, ts = now() }) {
    const uid = String(userId);
    const id = ++seq;
    let data;
    if (type === "pre_sla") {
      data = { ticketId: String(ticketId), userId: uid, title: String(title), deadlineTs, ts };
    } else if (type === "pre_sla_clear") {
      data = { ticketId: String(ticketId), userId: uid, ts };
    } else {
      data = { ticketId: String(ticketId), userId: uid, title: String(title), kind: String(kind), ts };
    }
    buffer.push({ id, userId: uid, ts, type, data });
    if (buffer.length > bufferSize) buffer.shift();
    const frame = frameOf(id, type, data);
    for (const s of [...subscribers]) {
      if (s.userId === uid) {
        try { s.res.write(frame); } catch { subscribers.delete(s); }
      }
    }
    return id;
  }
```

В `subscribe` заменить тело цикла replay:

```js
    for (const e of buffer) {
      if (e.id > lastEventId && e.userId === uid && e.ts >= minTs) {
        // Отсчёт, который к моменту реконнекта уже истёк, показывать нечего: тост с
        // «истёк» о событии получасовой давности читается как поломка. У pre_sla_clear
        // такого фильтра нет — он идемпотентен и просто снимает узел, если тот есть.
        if (e.type === "pre_sla" && e.data.deadlineTs <= now()) continue;
        try { res.write(frameOf(e.id, e.type, { ...e.data, catchup: true })); } catch { /* закроется по close */ }
      }
    }
```

- [ ] **Step 4: Запустить тесты**

Run: `cd backend && node --experimental-sqlite --test test/notify.test.js`
Expected: PASS — и новые сценарии, и все прежние (формат `assigned` не изменился).

- [ ] **Step 5: Коммит**

```bash
git add backend/src/notify.js backend/test/notify.test.js
git commit -m "feat(notify): именованные SSE-события pre_sla и pre_sla_clear

Co-Authored-By: Claude Fable 5.1 <noreply@anthropic.com>"
```

---

### Task 4: Маршрутизация `/webhook` по полю `event`

**Files:**
- Modify: `backend/src/app.js:119` (сигнатура `createApp`), `backend/src/app.js:161-169` (обработчик `/webhook`)
- Test: `backend/test/app.test.js`

**Interfaces:**
- Consumes: `sla.onPreSla(ticketId, body)`, `sla.onStaffReply(ticketId)` (Task 2).
- Produces: `createApp({..., sla})` — новая необязательная зависимость. `/webhook` c непустым `event` требует её; без неё — 503.

- [ ] **Step 1: Написать падающие тесты**

Добавить в `backend/test/app.test.js` (рядом с остальными webhook-тестами, после теста про невалидный `ticket_id`):

```js
function stubSla() {
  const pre = [], stop = [];
  return {
    pre, stop,
    onPreSla: async (t, body) => { pre.push([t, body]); return "published"; },
    onStaffReply: (t) => { stop.push(t); return "cleared"; },
  };
}
function makeAppSla(db, sla, engine = stubEngine()) {
  return createApp({ db, engine, hde: stubHde(), sla, secret: SECRET, hdeOrigin: "https://acc.example", now: () => 1000 });
}

test("webhook: без event — прежний путь в раздачу, sla не тронут", async () => {
  const db = openDb(":memory:");
  const sla = stubSla(), engine = stubEngine();
  await request(makeAppSla(db, sla, engine)).post(`/webhook?key=${SECRET}`).send({ ticket_id: "42" }).expect(200);
  assert.deepEqual(engine.submitted, ["42"]);
  assert.equal(sla.pre.length + sla.stop.length, 0);
});

test("webhook: event=pre_sla уходит в sla, а не в раздачу", async () => {
  const db = openDb(":memory:");
  const sla = stubSla(), engine = stubEngine();
  await request(makeAppSla(db, sla, engine))
    .post(`/webhook?key=${SECRET}`).send({ ticket_id: "42", event: "pre_sla", owner_id: "98" }).expect(200);
  assert.deepEqual(engine.submitted, [], "pre-SLA не назначает исполнителя");
  assert.equal(sla.pre.length, 1);
  assert.equal(sla.pre[0][0], "42");
  assert.equal(sla.pre[0][1].owner_id, "98");
});

test("webhook: event=staff_reply гасит отсчёт", async () => {
  const db = openDb(":memory:");
  const sla = stubSla(), engine = stubEngine();
  await request(makeAppSla(db, sla, engine))
    .post(`/webhook?key=${SECRET}`).send({ ticket_id: "42", event: "staff_reply" }).expect(200);
  assert.deepEqual(sla.stop, ["42"]);
  assert.deepEqual(engine.submitted, []);
});

// Опечатка в правиле диспетчера не должна ни назначать исполнителя, ни молча теряться.
test("webhook: незнакомый event → 400, запись в errors, ни раздачи, ни sla", async () => {
  const db = openDb(":memory:");
  const sla = stubSla(), engine = stubEngine();
  await request(makeAppSla(db, sla, engine))
    .post(`/webhook?key=${SECRET}`).send({ ticket_id: "42", event: "pre-sla" }).expect(400);
  assert.deepEqual(engine.submitted, []);
  assert.equal(sla.pre.length, 0);
  assert.ok(recentErrors(db, 10).some((e) => e.kind === "webhook" && /event/.test(e.message)));
});

test("webhook: event без собранного модуля sla → 503, не тихий успех", async () => {
  const db = openDb(":memory:");
  await request(makeApp(db)).post(`/webhook?key=${SECRET}`).send({ ticket_id: "42", event: "pre_sla" }).expect(503);
});

test("webhook: event в form-urlencoded (прокси HDE) тоже маршрутизируется", async () => {
  const db = openDb(":memory:");
  const sla = stubSla();
  await request(makeAppSla(db, sla)).post("/webhook").type("form")
    .send(`key=${SECRET}&ticket_id=77&event=staff_reply`).expect(200);
  assert.deepEqual(sla.stop, ["77"]);
});
```

- [ ] **Step 2: Запустить и убедиться, что падает**

Run: `cd backend && node --experimental-sqlite --test test/app.test.js`
Expected: FAIL — `event: "pre_sla"` уходит в `engine.submit`, незнакомый `event` даёт 200 вместо 400.

- [ ] **Step 3: Добавить `sla` в зависимости и маршрутизацию**

В `backend/src/app.js` изменить сигнатуру (строка 119), добавив `sla` после `sheets`:

```js
export function createApp({ db, engine, hde, sheets, sla, secret, notifySecret, notifier, hdeOrigin, now = () => Math.floor(Date.now() / 1000), stats = createStats() }) {
```

Заменить обработчик `/webhook` целиком:

```js
  app.post("/webhook", (req, res) => {
    const b = req.body || {};
    if ((req.query.key || b.key) !== secret) return res.status(401).json({ error: "unauthorized" });
    const ticketId = String(b.ticket_id || b.ticketId || b.id || req.query.ticket_id || "").trim();
    if (!ticketId) return res.status(400).json({ error: "ticket_id required" });
    if (!/^\d{1,20}$/.test(ticketId)) return res.status(400).json({ error: "invalid ticket_id" }); // id тикета HDE — число; шальные строки не пускаем в БД/URL

    // Поле event разделяет два разных повода, приходящих на один URL: пусто — эскалация
    // (раздача, прежнее поведение до байта), pre_sla / staff_reply — предупреждение о
    // сгорании SLA на ответ и его отмена. Незнакомое значение НЕ уходит в раздачу:
    // опечатка в правиле диспетчера не должна ни назначать исполнителя, ни теряться молча.
    const event = String(b.event || req.query.event || "").trim();
    if (event) {
      if (event !== "pre_sla" && event !== "staff_reply") {
        logErrorThrottled(db, "webhook", `неизвестный event в вебхуке: ${event.slice(0, 40)}`, now());
        return res.status(400).json({ error: "unknown event" });
      }
      if (!sla) return res.status(503).json({ error: "sla disabled" });
      if (event === "staff_reply") {
        // Локальный UPDATE, ноль вызовов HDE: стоп-вебхук приходит на каждый ответ
        // сотрудника в отделе, и он обязан быть дешёвым.
        sla.onStaffReply(ticketId);
        return res.json({ now: now(), ok: true });
      }
      // Асинхронно: 200 уходит сразу, HDE не ждёт нашего похода за владельцем. Ошибки
      // ловит сам модуль (onPreSla никогда не отклоняется), catch — страховка на случай
      // синхронного throw до входа в промис.
      try {
        Promise.resolve(sla.onPreSla(ticketId, b)).catch((e) => logError(db, "sla", `#${ticketId}: ${e.message}`, now()));
      } catch (e) {
        logError(db, "sla", `#${ticketId}: ${e.message}`, now());
      }
      return res.json({ now: now(), ok: true });
    }

    engine.submit(ticketId, normalizeLabels(db, b, now()));
    res.json({ now: now(), ok: true });
  });
```

Дописать `logError` в импорт из `./db.js` вверху `app.js`:

```js
import {
  getSetting, setSetting, getListSetting, queueList, recentResults, recentErrors,
  getShiftsMonth, replaceShiftsMonth, assignedForUserSince, logError, logErrorThrottled, viaCountsSince,
} from "./db.js";
```

- [ ] **Step 4: Запустить тесты**

Run: `cd backend && node --experimental-sqlite --test test/app.test.js`
Expected: PASS — новые сценарии и все прежние webhook-тесты.

- [ ] **Step 5: Коммит**

```bash
git add backend/src/app.js backend/test/app.test.js
git commit -m "feat(app): маршрутизация вебхука по полю event — pre_sla и staff_reply

Co-Authored-By: Claude Fable 5.1 <noreply@anthropic.com>"
```

---

### Task 5: Догон живых алярмов в `/events` и счётчик в «Проблемах»

**Files:**
- Modify: `backend/src/app.js:176-231` (обработчик `/events`), `backend/src/app.js:290-335` (сборка `problems`)
- Test: `backend/test/app.test.js`

**Interfaces:**
- Consumes: `slaAlertsActiveForUser`, `slaCountsSince` (Task 1).
- Produces: `/events` дополнительно отдаёт фреймы `event: pre_sla` с `catchup: true`; `/panel/state.problems.preSlaLastDay` = `{fired, cleared}`.

- [ ] **Step 1: Написать падающие тесты**

Добавить в `backend/test/app.test.js` (после существующих `/events`-тестов; `slaAlertInsert`, `slaAlertClear` дописать в импорт из `../src/db.js`):

```js
test("events: при подключении отдаются живые алярмы pre-SLA", async () => {
  const db = openDb(":memory:");
  slaAlertInsert(db, { ticketId: "42", userId: "7", title: "Тема", firedTs: 950, deadlineTs: 1130 });
  const body = await readSseBody(makeAppN(db), `/events?key=${NOTIFY_SECRET}&user=7`);
  assert.ok(body.includes("event: pre_sla"), "именованное событие");
  assert.ok(body.includes('"deadlineTs":1130'));
  assert.ok(body.includes('"catchup":true'));
});

test("events: просроченные и погашенные алярмы в догон не идут", async () => {
  const db = openDb(":memory:");
  slaAlertInsert(db, { ticketId: "1", userId: "7", title: "", firedTs: 700, deadlineTs: 880 }); // истёк
  slaAlertInsert(db, { ticketId: "2", userId: "7", title: "", firedTs: 950, deadlineTs: 1130 });
  slaAlertClear(db, "2", 990);                                                                  // погашен
  const body = await readSseBody(makeAppN(db), `/events?key=${NOTIFY_SECRET}&user=7`);
  assert.ok(!body.includes("pre_sla"), "показывать нечего");
});

// Живой отсчёт нужен агенту независимо от того, видел ли он его раньше: перезагрузил
// страницу — счётчик должен появиться снова. Поэтому since алярмы не отсекает.
test("events: since не отсекает живой алярм, в отличие от назначений", async () => {
  const db = openDb(":memory:");
  logResult(db, { ticketId: "5", userId: "7", result: "assigned" }, 950);
  slaAlertInsert(db, { ticketId: "42", userId: "7", title: "", firedTs: 950, deadlineTs: 1130 });
  const body = await readSseBody(makeAppN(db), `/events?key=${NOTIFY_SECRET}&user=7&since=990`);
  assert.ok(!body.includes('"ticketId":"5"'), "назначение агент уже видел");
  assert.ok(body.includes('"ticketId":"42"'), "а отсчёт всё ещё идёт");
});

test("panel/state: preSlaLastDay считает выстрелы и снятия за сутки", async () => {
  const db = openDb(":memory:");
  slaAlertInsert(db, { ticketId: "1", userId: "7", title: "", firedTs: 950, deadlineTs: 1130 });
  slaAlertInsert(db, { ticketId: "2", userId: "7", title: "", firedTs: 960, deadlineTs: 1140 });
  slaAlertClear(db, "1", 970);
  const r = await request(makeApp(db)).get("/panel/state").set("X-Plugin-Secret", SECRET).expect(200);
  assert.deepEqual(r.body.problems.preSlaLastDay, { fired: 2, cleared: 1 });
});
```

- [ ] **Step 2: Запустить и убедиться, что падает**

Run: `cd backend && node --experimental-sqlite --test test/app.test.js`
Expected: FAIL — в теле потока нет `event: pre_sla`, `problems.preSlaLastDay` = undefined.

- [ ] **Step 3: Отдавать живые алярмы в `/events`**

В `backend/src/app.js` внутри `app.get("/events", ...)`, сразу после блока `if (!lastEventId || bufferStale || gapBeyondBuffer) { ... }` и перед `notifier.subscribe(...)`:

```js
    // Живые pre-SLA алярмы отдаются при КАЖДОМ подключении — независимо от Last-Event-ID
    // и since. Отсчёт актуален сам по себе: агент перезагрузил страницу, HDE пересоздал
    // iframe — счётчик обязан появиться снова, даже если человек его уже видел. Дубли с
    // replay буфера гасит клиент (узел тоста один на тикет). Локальный SELECT, 0 вызовов HDE.
    for (const a of slaAlertsActiveForUser(db, userId, now())) {
      res.write(`event: pre_sla\ndata: ${JSON.stringify({
        ticketId: a.ticket_id, userId, title: a.title || "", deadlineTs: a.deadline_ts, ts: a.fired_ts, catchup: true,
      })}\n\n`);
    }
```

Дописать в импорт из `./db.js`: `slaAlertsActiveForUser, slaCountsSince`.

- [ ] **Step 4: Добавить счётчик в `problems`**

В `backend/src/app.js` в объекте `problems` (после `assignedLastDay: viaCountsSince(db, now() - 86400),`):

```js
        // Pre-SLA за сутки: сколько раз предупредили и сколько из них сняты ответом
        // сотрудника. Локальный SELECT, 0 вызовов HDE. Отображение в панели появится
        // после первых живых цифр — сначала надо увидеть порядок величин.
        preSlaLastDay: slaCountsSince(db, now() - 86400),
```

- [ ] **Step 5: Запустить тесты**

Run: `cd backend && node --experimental-sqlite --test test/app.test.js`
Expected: PASS.

- [ ] **Step 6: Коммит**

```bash
git add backend/src/app.js backend/test/app.test.js
git commit -m "feat(app): догон живых pre-SLA алярмов в /events и счётчик в problems

Co-Authored-By: Claude Fable 5.1 <noreply@anthropic.com>"
```

---

### Task 6: Сборка в `server.js` и env

**Files:**
- Modify: `backend/src/server.js:62-80`, `backend/.env.example`
- Test: ручной прогон (`npm start` с тестовым `.env` не входит в CI; проверка — весь `npm test` + запуск процесса)

**Interfaces:**
- Consumes: `createSlaAlerts` (Task 2), `createApp({sla})` (Task 4).
- Produces: рабочий процесс, где `/webhook` с `event` обслуживается.

- [ ] **Step 1: Собрать модуль в `server.js`**

В `backend/src/server.js` добавить импорт после `import { createNotifier } from "./notify.js";`:

```js
import { createSlaAlerts } from "./sla.js";
```

После создания `sheets` (`const sheets = createSheets();`) и перед `const app = createApp({...})`:

```js
// Pre-SLA: предупреждение исполнителю за PRE_SLA_WARN_SEC до сгорания SLA на ответ.
// Таймер отдаёт правило диспетчера HDE («Минут от последнего ответа» = SLA − warnSec),
// здесь только приём сигнала и доставка. Ноль таймеров, ноль фонового опроса.
// ВАЖНО: warnSec связан с порогом правила в диспетчере — меняя одно, меняйте другое
// (см. README, «Правила в диспетчере HDE»).
const sla = createSlaAlerts({
  db, hde, notifier,
  warnSec: Number(process.env.PRE_SLA_WARN_SEC) || undefined,
  dedupSec: Number(process.env.PRE_SLA_DEDUP_SEC) || undefined,
  logLine: (m) => console.log(`${new Date().toISOString()} ${m}`),
});
```

В вызове `createApp` добавить `sla` в объект зависимостей:

```js
const app = createApp({
  db, engine, hde, notifier, sheets, sla,
  secret: process.env.PLUGIN_SECRET,
  notifySecret: process.env.NOTIFY_SECRET,
  hdeOrigin: process.env.HDE_ORIGIN, stats,
});
```

- [ ] **Step 2: Добавить переменные в `.env.example`**

В `backend/.env.example` в конец файла:

```
# Pre-SLA: за сколько секунд до сгорания SLA на ответ предупреждать исполнителя.
# СВЯЗАНО с порогом правила диспетчера «Pre-SLA: ответ»: порог = SLA_на_ответ − это значение
# (в инсталляции SLA = 10 мин, порог правила = 7 мин, значит 180). Меняя одно, меняйте другое.
PRE_SLA_WARN_SEC=180
# Окно, внутри которого повторный сигнал по тому же тикету считается тем же срабатыванием.
# Держать равным длине SLA на ответ (10 мин = 600 сек).
PRE_SLA_DEDUP_SEC=600
```

- [ ] **Step 3: Проверить, что процесс поднимается**

Run:
```bash
cd backend && cp -n .env.example .env.plantest && \
  PLUGIN_SECRET=x NOTIFY_SECRET=y HDE_ORIGIN=https://a.example HDE_BASE_URL=https://a.example/api/v2 \
  HDE_AUTH_USER=u HDE_AUTH_TOKEN=t HDE_DEPARTMENT_ID=1 HDE_IN_WORK_STATUSES=open \
  DB_PATH=:memory: PORT=3999 timeout 5 node --experimental-sqlite src/server.js; rm -f .env.plantest
```
Expected: строка `HDE assign backend on 127.0.0.1:3999`, без `FATAL` и без исключений. (Процесс убьётся по таймауту — это ожидаемо.)

- [ ] **Step 4: Прогнать весь набор тестов**

Run: `cd backend && npm test`
Expected: PASS, ни одного упавшего файла.

- [ ] **Step 5: Коммит**

```bash
git add backend/src/server.js backend/.env.example
git commit -m "feat(server): сборка модуля pre-SLA и переменные PRE_SLA_*

Co-Authored-By: Claude Fable 5.1 <noreply@anthropic.com>"
```

---

### Task 7: Тост-счётчик в `notify.html`

**Files:**
- Modify: `panel/notify.html` (константы рядом с `TOAST_MAX`; `renderToast`; новые функции; `main()`)
- Test: `backend/test/notify-client.test.js`

**Interfaces:**
- Consumes: события `pre_sla` / `pre_sla_clear` из потока (Task 3, Task 5).
- Produces (внутри файла, нужны Task 8 и Task 9):
  - `SLA_DEADLINE_ATTR = "data-asgn-sla-deadline"`, `SLA_NODE_PREFIX = "asgn-sla-"`.
  - `slaNode(ticketId)` → узел тоста или чипа этого тикета, либо `null`.
  - `renderSlaToast(data, ticketUrlTpl)` — создаёт или обновляет узел.
  - `slaTexts(ticketId, deadlineMs)` → `{head: string, accent: string}` — текст и цвет по остатку.
  - `startSlaTick(node, ticketId, deadlineMs, apply)` — секундный тик, `apply(texts)` рисует.
  - `dropSla(ticketId)` — снять узел тикета (стоп-сигнал).
- Harness (тест): `openTab` дополняется поддержкой именованных событий — `es.emit(name, data)`.

- [ ] **Step 1: Расширить harness тестов под именованные события**

В `backend/test/notify-client.test.js` заменить строку конструктора `EventSource` в объекте `ctx`:

```js
    EventSource: function (url) {
      this.url = url; this.readyState = 1; this._named = {};
      // Именованные события (event: pre_sla) приходят только тем, кто подписался
      // addEventListener — ровно как в браузере. Прежняя версия плагина с одним
      // onmessage их не увидит, и это осознанное свойство обратной совместимости.
      this.addEventListener = function (name, fn) { (this._named[name] = this._named[name] || []).push(fn); };
      this.emit = function (name, data) { (this._named[name] || []).forEach(function (f) { f({ data: JSON.stringify(data) }); }); };
      es = this;
    },
```

И добавить рядом с функцией `event(...)`:

```js
// Событие pre-SLA: дедлайн задаётся в секундах ОТ ТЕКУЩЕГО фейкового времени, чтобы
// тесты не считали абсолютные метки руками.
function slaEvent(clock, { ticketId = "777", inSec = 180, title = "Тема", catchup = false } = {}) {
  const ts = Math.floor(clock.now / 1000);
  const payload = { ticketId, userId: "98", title, deadlineTs: ts + inSec, ts };
  if (catchup) payload.catchup = true;
  return payload;
}
```

- [ ] **Step 2: Написать падающие тесты**

Добавить в конец `backend/test/notify-client.test.js`:

```js
test("pre-SLA: тост показывает остаток и обновляет его каждую секунду", () => {
  const b = makeBrowser();
  const a = b.open();
  b.clock.advance(400);
  a.es().emit("pre_sla", slaEvent(b.clock, { ticketId: "500", inSec: 180 }));
  b.clock.advance(600);
  assert.equal(a.toasts().length, 1);
  assert.match(a.toastHead(), /SLA по тикету #500 через 2:5\d/);
  b.clock.advance(60000);
  assert.match(a.toastHead(), /через 1:5\d/, "счётчик идёт");
});

test("pre-SLA: на последней минуте тост краснеет, на нуле — «истёк»", () => {
  const b = makeBrowser();
  const a = b.open();
  b.clock.advance(400);
  a.es().emit("pre_sla", slaEvent(b.clock, { ticketId: "501", inSec: 90 }));
  b.clock.advance(600);
  const node = a.doc.getElementById("asgn-sla-501");
  assert.equal(node.style.borderLeftColor, "#e6a23c", "пока полторы минуты — жёлтый");
  b.clock.advance(40000);
  assert.equal(node.style.borderLeftColor, "#e74c3c", "меньше минуты — красный");
  b.clock.advance(60000);
  assert.match(a.toastHead(), /истёк/);
});

test("pre-SLA: истёкший тост снимается через минуту после нуля", () => {
  const b = makeBrowser();
  const a = b.open();
  b.clock.advance(400);
  a.es().emit("pre_sla", slaEvent(b.clock, { ticketId: "502", inSec: 20 }));
  b.clock.advance(600);
  b.clock.advance(20000);
  assert.equal(a.toasts().length, 1, "на нуле ещё виден");
  b.clock.advance(60000 + 300);
  assert.equal(a.toasts().length, 0);
});

test("pre-SLA: повторное событие по тикету не задваивает узел, а двигает дедлайн", () => {
  const b = makeBrowser();
  const a = b.open();
  b.clock.advance(400);
  a.es().emit("pre_sla", slaEvent(b.clock, { ticketId: "503", inSec: 60 }));
  b.clock.advance(600);
  a.es().emit("pre_sla", slaEvent(b.clock, { ticketId: "503", inSec: 180 }));
  b.clock.advance(600);
  assert.equal(a.toasts().length, 1);
  assert.match(a.toastHead(), /через 2:5\d/);
});

test("pre-SLA: ответ сотрудника снимает отсчёт во вкладке", () => {
  const b = makeBrowser();
  const a = b.open();
  b.clock.advance(400);
  a.es().emit("pre_sla", slaEvent(b.clock, { ticketId: "504", inSec: 180 }));
  b.clock.advance(600);
  assert.equal(a.toasts().length, 1);
  a.es().emit("pre_sla_clear", { ticketId: "504", userId: "98", ts: 1 });
  b.clock.advance(300);
  assert.equal(a.toasts().length, 0);
});

test("pre-SLA: догон показывается счётчиком сразу, а не сводкой «пока вас не было»", () => {
  const b = makeBrowser();
  const a = b.open();
  b.clock.advance(400);
  a.es().emit("pre_sla", slaEvent(b.clock, { ticketId: "505", inSec: 120, catchup: true }));
  b.clock.advance(600);
  assert.match(a.toastHead(), /SLA по тикету #505/);
});

test("pre-SLA: отсчёт переживает смерть iframe — новый экземпляр его продолжает", () => {
  const b = makeBrowser();
  const a = b.open();
  b.clock.advance(400);
  a.es().emit("pre_sla", slaEvent(b.clock, { ticketId: "506", inSec: 180 }));
  b.clock.advance(600);
  a.destroy();                 // HDE пересоздал iframe при навигации SPA
  b.clock.advance(60000);
  const next = b.recreate(a);
  b.clock.advance(1400);
  assert.equal(next.toasts().length, 1, "узел жив");
  assert.match(next.toastHead(), /через 1:5\d/, "и отсчёт идёт дальше, а не замер");
});

test("pre-SLA: узел не вытесняется потолком обычных тостов", () => {
  const b = makeBrowser();
  const a = b.open();
  b.clock.advance(400);
  a.es().emit("pre_sla", slaEvent(b.clock, { ticketId: "507", inSec: 180 }));
  b.clock.advance(600);
  for (let i = 0; i < 5; i++) {
    a.es().onmessage(event({ ticketId: "60" + i, ts: 2000 + i }));
    b.clock.advance(100);
  }
  b.clock.advance(600);
  assert.ok(a.doc.getElementById("asgn-sla-507"), "цена вытеснения — пропущенное сгорание");
});
```

- [ ] **Step 3: Запустить и убедиться, что падает**

Run: `cd backend && node --experimental-sqlite --test test/notify-client.test.js`
Expected: FAIL — `es.emit is not a function` уйдёт после шага 1, дальше падают все девять новых сценариев (узел не создаётся).

- [ ] **Step 4: Реализовать тост-счётчик**

В `panel/notify.html` после константы `var GONE_ATTR = "data-asgn-gone";` добавить:

```js
  // ——— Pre-SLA: отсчёт до сгорания SLA на ответ. Узел один на тикет и живёт по своим
  // правилам: он не гаснет по таймеру показа, а меняется каждую секунду и снимается либо
  // ответом сотрудника (событие pre_sla_clear), либо через минуту после нуля.
  var SLA_DEADLINE_ATTR = "data-asgn-sla-deadline"; // дедлайн SLA, мс — на УЗЛЕ, переживает смерть iframe
  var SLA_NODE_PREFIX = "asgn-sla-";                 // id тоста; чип — с суффиксом -chip (см. ниже)
  var SLA_LINGER_MS = 60000;                         // сколько «истёк» висит после нуля
  var SLA_RED_MS = 60000;                            // с этого остатка тост красный
  var SLA_ACCENT = "#e6a23c", SLA_ACCENT_RED = "#e74c3c";

  // Узел тикета: тост ИЛИ свёрнутый чип. Пока жив любой из них, повторное событие только
  // двигает дедлайн — иначе догон при каждой навигации по HDE возвращал бы закрытый тост.
  function slaNode(ticketId) {
    try {
      var doc = window.top.document;
      return doc.getElementById(SLA_NODE_PREFIX + ticketId) || doc.getElementById(SLA_NODE_PREFIX + ticketId + "-chip");
    } catch (e) { return null; }
  }

  function mmss(ms) {
    var s = Math.max(0, Math.floor(ms / 1000));
    var m = Math.floor(s / 60);
    var r = s % 60;
    return m + ":" + (r < 10 ? "0" + r : String(r));
  }

  // Текст и цвет по остатку. Один источник для тоста и чипа — иначе они разойдутся.
  function slaTexts(ticketId, deadlineMs, short) {
    var left = deadlineMs - Date.now();
    var num = short ? "#" + ticketId : "тикету #" + ticketId;
    if (left <= 0) return { head: "🔥 SLA по " + num + " истёк", accent: SLA_ACCENT_RED };
    var head = (left <= SLA_RED_MS ? "🔥 SLA по " : "⏳ SLA по ") + num + " через " + mmss(left);
    return { head: head, accent: left <= SLA_RED_MS ? SLA_ACCENT_RED : SLA_ACCENT };
  }

  // Секундный тик. Таймер живёт в НАШЕМ realm и умрёт вместе с iframe — поэтому дедлайн
  // лежит на узле, и следующий экземпляр плагина перезапускает тик в rearmToast.
  function startSlaTick(node, ticketId, deadlineMs, apply) {
    apply(slaTexts(ticketId, deadlineMs, node.id.indexOf("-chip") > 0));
    var timer = setTimeout(function tick() {
      if (!node.parentNode) return;                      // узел сняли — тик больше не нужен
      var cur = parseInt(node.getAttribute(SLA_DEADLINE_ATTR), 10) || deadlineMs;
      apply(slaTexts(ticketId, cur, node.id.indexOf("-chip") > 0));
      if (Date.now() - cur >= SLA_LINGER_MS) { dismissToast(node); return; }
      timer = setTimeout(tick, 1000);
    }, 1000);
  }

  function dropSla(ticketId) {
    var n = slaNode(ticketId);
    if (n) dismissToast(n);
  }
```

В функции `renderToast` изменить первую строку установки дедлайна показа, добавив поддержку внешнего значения (замена одной строки):

```js
    // Дедлайн — сразу на узле: если наш iframe умрёт раньше, снять тост сможет
    // следующий экземпляр плагина (sweepStaleToasts). "0" — звонок, он не гаснет сам.
    t.setAttribute(EXPIRE_ATTR, opts.expireAt !== undefined ? String(opts.expireAt) : (sticky ? "0" : String(Date.now() + TOAST_MS)));
```

И там же, **перед** `box.appendChild(t)`, добавить установку id, акцента и дедлайна отсчёта:

```js
    // id и дедлайн отсчёта ставятся ДО вставки в DOM: потолок TOAST_MAX ниже смотрит
    // на SLA_DEADLINE_ATTR, чтобы не вытеснить отсчёт, и узел без атрибута был бы
    // вытеснен собственным появлением при буре назначений.
    if (opts.nodeId) t.id = opts.nodeId;
    if (opts.accent) t.style.borderLeftColor = opts.accent;
    if (opts.slaDeadline) t.setAttribute(SLA_DEADLINE_ATTR, String(opts.slaDeadline));
```

Заменить строку с потолком тостов (`while (box.children.length > TOAST_MAX) box.removeChild(box.firstChild);`):

```js
    // Потолок числа тостов: при буре назначений колонка иначе уезжает за край экрана,
    // и самый свежий тикет оказывается невидимым. SLA-узлы вытесняются в последнюю
    // очередь: цена их потери — пропущенное сгорание, а не пропущенное назначение.
    while (box.children.length > TOAST_MAX) {
      var victim = null;
      for (var vi = 0; vi < box.children.length; vi++) {
        if (!box.children[vi].getAttribute(SLA_DEADLINE_ATTR)) { victim = box.children[vi]; break; }
      }
      if (!victim) break; // остались одни отсчёты — пусть висят
      box.removeChild(victim);
    }
```

Таймер показа у SLA-узла не взводится сам собой: `renderSlaToast` передаёт `sticky: true`, а `startTimer` при `sticky` выходит первой строкой. Менять `startTimer` не нужно.

После функции `showToast` добавить рендер SLA-тоста:

```js
  // Тост отсчёта. Не гаснет по таймеру показа (у него свой цикл), крестик его не
  // снимает, а сворачивает в чип (см. renderSlaChip). Один узел на тикет: повтор
  // события только двигает дедлайн.
  function renderSlaToast(data, ticketUrlTpl) {
    var deadlineMs = Number(data.deadlineTs) * 1000;
    var exist = slaNode(data.ticketId);
    if (exist) { exist.setAttribute(SLA_DEADLINE_ATTR, String(deadlineMs)); return false; }
    var texts = slaTexts(data.ticketId, deadlineMs, false);
    var sub = hhmm(data.ts);
    if (data.title) sub = sub ? sub + " · " + String(data.title) : String(data.title);
    renderToast({
      head: texts.head,
      sub: sub,
      sticky: true,                                   // не гаснет по таймеру показа — у него свой цикл
      nodeId: SLA_NODE_PREFIX + data.ticketId,
      accent: texts.accent,
      expireAt: String(deadlineMs + SLA_LINGER_MS),    // уборщик чужого экземпляра снимет вовремя
      slaDeadline: deadlineMs,
      ticketUrlTpl: ticketUrlTpl,                      // нужен крестику: он сворачивает в чип
      onClick: function () { openTicket(data.ticketId, ticketUrlTpl); },
    });
    var node = slaNode(data.ticketId);
    if (!node) return false;
    startSlaTick(node, data.ticketId, deadlineMs, function (tx) {
      node.children[0].textContent = tx.head;
      node.style.borderLeftColor = tx.accent;
    });
    return true;
  }
```

В `rearmToast` добавить ветку перезапуска отсчёта — сразу после проверки `GONE_ATTR`:

```js
    // Отсчёт SLA: у него свой цикл, а не таймер показа. Новый экземпляр плагина обязан
    // его перезапустить, иначе цифра замрёт на значении момента смерти прошлого iframe.
    var slaRaw = t.getAttribute ? t.getAttribute(SLA_DEADLINE_ATTR) : null;
    if (slaRaw) {
      var dl = parseInt(slaRaw, 10) || 0;
      if (Date.now() - dl >= SLA_LINGER_MS) { dismissToast(t); return; }
      var tid = t.id.replace(SLA_NODE_PREFIX, "").replace("-chip", "");
      var isChip = t.id.indexOf("-chip") > 0;
      startSlaTick(t, tid, dl, function (tx) {
        if (isChip) { t.textContent = tx.head; t.style.borderColor = tx.accent; t.style.color = tx.accent; }
        else { t.children[0].textContent = tx.head; t.style.borderLeftColor = tx.accent; }
      });
      return;
    }
```

В `main()` после `es.onmessage = ...` добавить подписки:

```js
    // Именованные события: отсчёт SLA и его снятие. Обычное назначение по-прежнему
    // приходит безымянным в onmessage — формат того фрейма не менялся.
    es.addEventListener("pre_sla", function (ev) {
      var data;
      try { data = JSON.parse(ev.data); } catch (e) { return; }
      if (!data || !data.ticketId || !data.deadlineTs) return;
      var created = renderSlaToast(data, TICKET_URL);
      if (created) playSlaSoundOnce(data.ticketId + ":" + data.deadlineTs);
    });
    es.addEventListener("pre_sla_clear", function (ev) {
      var data;
      try { data = JSON.parse(ev.data); } catch (e) { return; }
      if (!data || !data.ticketId) return;
      dropSla(data.ticketId);
    });
```

Временная заглушка звука (заменяется в Task 9) — добавить рядом с `playSoundOnce`:

```js
  function playSlaSoundOnce(key) { playSoundOnce(key); }
```

- [ ] **Step 5: Запустить тесты**

Run: `cd backend && node --experimental-sqlite --test test/notify-client.test.js`
Expected: PASS — все новые сценарии и все прежние 24.

- [ ] **Step 6: Коммит**

```bash
git add panel/notify.html backend/test/notify-client.test.js
git commit -m "feat(notify.html): тост-счётчик pre-SLA с обратным отсчётом и стоп-сигналом

Co-Authored-By: Claude Fable 5.1 <noreply@anthropic.com>"
```

---

### Task 8: Свёрнутый чип

**Files:**
- Modify: `panel/notify.html` (крестик в `renderToast`, новая функция `renderSlaChip`, контейнер чипов)
- Test: `backend/test/notify-client.test.js`

**Interfaces:**
- Consumes: `slaNode`, `slaTexts`, `startSlaTick`, `SLA_DEADLINE_ATTR` (Task 7); `getOverlay` (существует).
- Produces: `renderSlaChip(ticketId, deadlineMs, ticketUrlTpl)`; контейнер `#asgn-sla-chips`; узел чипа `asgn-sla-<id>-chip`.

- [ ] **Step 1: Написать падающие тесты**

Добавить в `backend/test/notify-client.test.js`:

```js
function chip(tab, ticketId) { return tab.doc.getElementById("asgn-sla-" + ticketId + "-chip"); }
function closeToast(tab, ticketId) {
  const t = tab.doc.getElementById("asgn-sla-" + ticketId);
  // createElement в harness кладёт tagName как есть — "button", не "BUTTON".
  const btn = t.children.filter((c) => c.tagName === "button")[0];
  btn.fire("click");
}

test("чип: крестик сворачивает тост, отсчёт продолжается", () => {
  const b = makeBrowser();
  const a = b.open();
  b.clock.advance(400);
  a.es().emit("pre_sla", slaEvent(b.clock, { ticketId: "600", inSec: 180 }));
  b.clock.advance(600);
  closeToast(a, "600");
  b.clock.advance(300);
  assert.equal(a.doc.getElementById("asgn-sla-600"), null, "тоста больше нет");
  assert.ok(chip(a, "600"), "но отсчёт остался чипом");
  b.clock.advance(60000);
  assert.match(chip(a, "600").textContent, /#600 через 1:5\d/);
});

test("чип: догон при живом чипе не разворачивает его обратно в тост", () => {
  const b = makeBrowser();
  const a = b.open();
  b.clock.advance(400);
  a.es().emit("pre_sla", slaEvent(b.clock, { ticketId: "601", inSec: 180 }));
  b.clock.advance(600);
  closeToast(a, "601");
  b.clock.advance(300);
  a.es().emit("pre_sla", slaEvent(b.clock, { ticketId: "601", inSec: 170, catchup: true }));
  b.clock.advance(600);
  assert.equal(a.doc.getElementById("asgn-sla-601"), null, "иначе тост возвращался бы на каждой навигации");
  assert.ok(chip(a, "601"));
});

test("чип: клик разворачивает обратно в тост, звук не повторяется", () => {
  const b = makeBrowser();
  const a = b.open();
  b.clock.advance(400);
  a.es().emit("pre_sla", slaEvent(b.clock, { ticketId: "602", inSec: 180 }));
  b.clock.advance(600);
  const before = a.oscillators.length;
  closeToast(a, "602");
  b.clock.advance(300);
  chip(a, "602").fire("click");
  b.clock.advance(600);
  assert.ok(a.doc.getElementById("asgn-sla-602"), "тост вернулся");
  assert.equal(chip(a, "602"), null, "чипа больше нет");
  assert.equal(a.oscillators.length, before, "звук — один на цикл");
});

test("чип: стоп-сигнал снимает и его", () => {
  const b = makeBrowser();
  const a = b.open();
  b.clock.advance(400);
  a.es().emit("pre_sla", slaEvent(b.clock, { ticketId: "603", inSec: 180 }));
  b.clock.advance(600);
  closeToast(a, "603");
  b.clock.advance(300);
  a.es().emit("pre_sla_clear", { ticketId: "603", userId: "98", ts: 1 });
  b.clock.advance(300);
  assert.equal(chip(a, "603"), null);
});

test("чип: переживает смерть iframe и продолжает отсчёт", () => {
  const b = makeBrowser();
  const a = b.open();
  b.clock.advance(400);
  a.es().emit("pre_sla", slaEvent(b.clock, { ticketId: "604", inSec: 180 }));
  b.clock.advance(600);
  closeToast(a, "604");
  b.clock.advance(300);
  a.destroy();
  b.clock.advance(30000);
  const next = b.recreate(a);
  b.clock.advance(1400);
  assert.ok(chip(next, "604"), "чип жив");
  assert.match(chip(next, "604").textContent, /через 2:2\d/);
});

test("чип: на нуле показывает «истёк» и снимается через минуту", () => {
  const b = makeBrowser();
  const a = b.open();
  b.clock.advance(400);
  a.es().emit("pre_sla", slaEvent(b.clock, { ticketId: "605", inSec: 20 }));
  b.clock.advance(600);
  closeToast(a, "605");
  b.clock.advance(20000);
  assert.match(chip(a, "605").textContent, /истёк/);
  b.clock.advance(60000 + 300);
  assert.equal(chip(a, "605"), null);
});

test("свёрнутость — состояние вкладки: во второй тост остаётся развёрнутым", () => {
  const b = makeBrowser();
  const a = b.open();
  const c = b.open();
  b.clock.advance(400);
  const ev = slaEvent(b.clock, { ticketId: "606", inSec: 180 });
  a.es().emit("pre_sla", ev);
  c.es().emit("pre_sla", ev);
  b.clock.advance(600);
  closeToast(a, "606");
  b.clock.advance(300);
  assert.ok(chip(a, "606"), "в первой свёрнут");
  assert.ok(c.doc.getElementById("asgn-sla-606"), "во второй по-прежнему развёрнут");
});
```

- [ ] **Step 2: Запустить и убедиться, что падает**

Run: `cd backend && node --experimental-sqlite --test test/notify-client.test.js`
Expected: FAIL — после крестика узел исчезает совсем, `chip(...)` = null.

- [ ] **Step 3: Реализовать чип**

В `panel/notify.html` рядом с `var TOASTS_ID = "asgn-toasts";` добавить:

```js
  var SLA_CHIPS_ID = "asgn-sla-chips";
```

После функции `getToastBox` добавить контейнер чипов:

```js
  // Ряд свёрнутых отсчётов — над колонкой тостов, там же, где живёт кнопка активации
  // звука. Отдельный контейнер, потому что чипы не участвуют в потолке TOAST_MAX и
  // не должны вытесняться назначениями.
  function getChipsBox() {
    var ov = getOverlay();
    var doc = window.top.document;
    var box = doc.getElementById(SLA_CHIPS_ID);
    if (!box) {
      box = doc.createElement("div");
      box.id = SLA_CHIPS_ID;
      box.style.cssText = "display:flex;flex-wrap:wrap;justify-content:flex-end;gap:6px;max-width:320px;";
      var toastsBox = doc.getElementById(TOASTS_ID);
      if (toastsBox) ov.insertBefore(box, toastsBox);
      else ov.appendChild(box);
    }
    return box;
  }
```

После `renderSlaToast` добавить:

```js
  // Свёрнутый отсчёт. Крестик тоста не снимает счётчик — он его сворачивает: снять
  // отсчёт могут только ответ сотрудника и истечение. Клик разворачивает обратно.
  function renderSlaChip(ticketId, deadlineMs, ticketUrlTpl) {
    var doc = window.top.document;
    if (doc.getElementById(SLA_NODE_PREFIX + ticketId + "-chip")) return;
    var texts = slaTexts(ticketId, deadlineMs, true);
    var chip = doc.createElement("div");
    chip.id = SLA_NODE_PREFIX + ticketId + "-chip";
    chip.setAttribute(SLA_DEADLINE_ATTR, String(deadlineMs));
    chip.setAttribute(EXPIRE_ATTR, String(deadlineMs + SLA_LINGER_MS));
    chip.setAttribute("role", "button");
    chip.setAttribute("tabindex", "0");
    chip.setAttribute("aria-label", "Развернуть уведомление о SLA по тикету " + ticketId);
    chip.style.cssText =
      "pointer-events:auto;cursor:pointer;padding:5px 10px;border-radius:999px;background:#fff;" +
      "border:1px solid " + texts.accent + ";color:" + texts.accent + ";white-space:nowrap;" +
      "box-shadow:0 4px 16px rgba(16,32,39,.12);" +
      "font:650 12px/1.2 system-ui,-apple-system,'Segoe UI',Roboto,sans-serif;";
    chip.textContent = texts.head;
    chip.addEventListener("click", function () {
      var dl = parseInt(chip.getAttribute(SLA_DEADLINE_ATTR), 10) || deadlineMs;
      removeToast(chip);
      // Разворот — тот же рендер, что у живого события: звук не повторяем (claim по
      // ticketId+deadlineTs уже взят), поэтому renderSlaToast вызывается напрямую.
      renderSlaToast({ ticketId: ticketId, deadlineTs: Math.floor(dl / 1000), ts: Math.floor(Date.now() / 1000), title: "" }, ticketUrlTpl);
    });
    getChipsBox().appendChild(chip);
    startSlaTick(chip, ticketId, deadlineMs, function (tx) {
      chip.textContent = tx.head;
      chip.style.borderColor = tx.accent;
      chip.style.color = tx.accent;
    });
  }
```

В `renderToast` изменить обработчик крестика:

```js
    close.addEventListener("click", function (ev) {
      ev.stopPropagation(); // клик по крестику не должен открывать тикет
      // У отсчёта SLA крестик не снимает счётчик, а сворачивает его в чип: снять отсчёт
      // могут только ответ сотрудника и истечение (решение 2026-09-10).
      var slaRaw = t.getAttribute(SLA_DEADLINE_ATTR);
      if (slaRaw) {
        var dl = parseInt(slaRaw, 10) || 0;
        var tid = t.id.replace(SLA_NODE_PREFIX, "");
        hide();
        renderSlaChip(tid, dl, opts.ticketUrlTpl);
        return;
      }
      hide();
    });
```

Шаблон ссылки в опции `renderToast` уже передан в Task 7 (`ticketUrlTpl: ticketUrlTpl`) — крестик берёт его оттуда.

Уборщик обязан обходить и чипы: они живут в своём контейнере, и без этого осиротевший чип замирает на цифре момента смерти iframe. В `sweepStaleToasts` заменить тело:

```js
  function sweepStaleToasts() {
    try {
      var doc = window.top.document;
      var kids = [];
      // Оба контейнера: колонка тостов и ряд свёрнутых отсчётов. Чип переживает свой
      // iframe ровно так же, как тост, и его секундный тик умирает вместе с realm'ом.
      var boxes = [doc.getElementById(TOASTS_ID), doc.getElementById(SLA_CHIPS_ID)];
      for (var b = 0; b < boxes.length; b++) {
        if (!boxes[b]) continue;
        for (var i = 0; i < boxes[b].children.length; i++) kids.push(boxes[b].children[i]);
      }
      for (var j = 0; j < kids.length; j++) rearmToast(kids[j]);
    } catch (e) { /* top недоступен — узлов там и не было */ }
  }
```

- [ ] **Step 4: Запустить тесты**

Run: `cd backend && node --experimental-sqlite --test test/notify-client.test.js`
Expected: PASS.

- [ ] **Step 5: Коммит**

```bash
git add panel/notify.html backend/test/notify-client.test.js
git commit -m "feat(notify.html): крестик сворачивает отсчёт pre-SLA в чип, клик разворачивает

Co-Authored-By: Claude Fable 5.1 <noreply@anthropic.com>"
```

---

### Task 9: Отдельный звук pre-SLA

**Files:**
- Modify: `panel/notify.html` (`beepTone`, `beep`, новые `beepSla`/`playSlaSoundOnce`, `systemNotify`)
- Test: `backend/test/notify-client.test.js`

**Interfaces:**
- Consumes: `ensureAudioCtx`, `claimOnce`, `isVisible` (существуют).
- Produces: `beepSla(ctx)` — три ноты 1480 Гц, `triangle`; `playSlaSoundOnce(key)` — заменяет заглушку из Task 7; `systemNotifySla(data, key, tpl)`.

- [ ] **Step 1: Расширить harness (фиксация нот) и написать падающие тесты**

В `backend/test/notify-client.test.js` в объекте `audio` заменить `createOscillator`, чтобы запоминать параметры:

```js
    createOscillator() {
      const node = { type: "", freqs: [], frequency: { setValueAtTime(f) { node.freqs.push(f); } }, connect() {}, start() {}, stop() {} };
      oscillators.push(node);
      return node;
    },
```

Добавить тесты:

```js
// Звук назначения и звук pre-SLA должны различаться на слух без взгляда на экран:
// ритм (2 ноты против 3), высота (восходящая пара против одной высокой) и тембр.
test("звук pre-SLA отличается от звука назначения ритмом, высотой и тембром", () => {
  const b = makeBrowser();
  const a = b.open();
  b.clock.advance(400);
  a.es().onmessage(event({ ticketId: "700", ts: 3000 }));
  b.clock.advance(600);
  const assigned = a.oscillators.slice();
  assert.equal(assigned.length, 2, "назначение — две ноты");
  assert.deepEqual(assigned.map((o) => o.freqs[0]), [880, 1175], "восходящая пара");
  assert.deepEqual(assigned.map((o) => o.type), ["sine", "sine"]);

  a.es().emit("pre_sla", slaEvent(b.clock, { ticketId: "701", inSec: 180 }));
  b.clock.advance(600);
  const sla = a.oscillators.slice(assigned.length);
  assert.equal(sla.length, 3, "pre-SLA — три ноты");
  assert.deepEqual(sla.map((o) => o.freqs[0]), [1480, 1480, 1480], "одна высота, без подъёма");
  assert.deepEqual(sla.map((o) => o.type), ["triangle", "triangle", "triangle"]);
});

test("звук pre-SLA звучит один раз на браузер при двух вкладках", () => {
  const b = makeBrowser();
  const a = b.open({ visible: true });
  const c = b.open({ visible: false });
  b.clock.advance(400);
  const ev = slaEvent(b.clock, { ticketId: "702", inSec: 180 });
  a.es().emit("pre_sla", ev);
  c.es().emit("pre_sla", ev);
  b.clock.advance(600);
  assert.equal(a.oscillators.length + c.oscillators.length, 3, "три ноты, а не шесть");
  assert.ok(a.doc.getElementById("asgn-sla-702"), "тост при этом в обеих вкладках");
  assert.ok(c.doc.getElementById("asgn-sla-702"));
});

test("на нуле отсчёта звука нет — сигнал один на цикл", () => {
  const b = makeBrowser();
  const a = b.open();
  b.clock.advance(400);
  a.es().emit("pre_sla", slaEvent(b.clock, { ticketId: "703", inSec: 20 }));
  b.clock.advance(600);
  const after = a.oscillators.length;
  b.clock.advance(21000);
  assert.match(a.toastHead(), /истёк/);
  assert.equal(a.oscillators.length, after, "сгорание видно цветом и текстом, звонить второй раз незачем");
});

test("системное уведомление pre-SLA — только при скрытой вкладке", () => {
  const b = makeBrowser();
  const hidden = b.open({ visible: false, notificationPermission: "granted" });
  b.clock.advance(400);
  hidden.es().emit("pre_sla", slaEvent(b.clock, { ticketId: "704", inSec: 180 }));
  b.clock.advance(600);
  assert.equal(hidden.notifications.length, 1);
  assert.match(hidden.notifications[0].title, /SLA по тикету #704/);

  const seen = b.open({ visible: true, notificationPermission: "granted" });
  b.clock.advance(400);
  seen.es().emit("pre_sla", slaEvent(b.clock, { ticketId: "705", inSec: 180 }));
  b.clock.advance(600);
  assert.equal(seen.notifications.length, 0);
});
```

- [ ] **Step 2: Запустить и убедиться, что падает**

Run: `cd backend && node --experimental-sqlite --test test/notify-client.test.js`
Expected: FAIL — у pre-SLA сейчас звучит тот же сигнал (2 ноты 880/1175, `sine`), системного уведомления нет.

- [ ] **Step 3: Реализовать второй звук**

В `panel/notify.html` заменить `beepTone` (добавлен параметр типа волны) и добавить `beepSla`:

```js
  function beepTone(ctx, startAt, freq, dur, wave) {
    var osc = ctx.createOscillator();
    var gain = ctx.createGain();
    osc.type = wave || "sine";
    osc.frequency.setValueAtTime(freq, startAt);
    // экспоненциальная огибающка — щелчок вместо резкого прямоугольника на границах
    gain.gain.setValueAtTime(0.0001, startAt);
    gain.gain.exponentialRampToValueAtTime(0.25, startAt + 0.015);
    gain.gain.exponentialRampToValueAtTime(0.0001, startAt + dur);
    osc.connect(gain);
    gain.connect(ctx.destination);
    osc.start(startAt);
    osc.stop(startAt + dur + 0.02);
  }
```

После функции `beep` добавить:

```js
  // Сигнал pre-SLA. Отличается от «назначено» по трём признакам сразу, чтобы агент
  // различал их на слух, не глядя на экран: ритм (три коротких ноты вместо двух),
  // высота (одна нота 1480 Гц без подъёма вместо восходящей пары 880 → 1175) и тембр
  // (triangle вместо sine). Итог: назначение — «дин-дон», сгорание — «пи-пи-пи».
  function beepSla(ctx) {
    try {
      var t0 = ctx.currentTime;
      beepTone(ctx, t0, 1480, 0.09, "triangle");
      beepTone(ctx, t0 + 0.17, 1480, 0.09, "triangle");
      beepTone(ctx, t0 + 0.34, 1480, 0.09, "triangle");
    } catch (e) {
      // звук — не критичный путь, тост всё равно покажется
    }
  }
```

Заменить заглушку `playSlaSoundOnce` (из Task 7) на настоящую реализацию — рядом с `playSoundOnce`:

```js
  // Тот же порядок, что у звука назначения: сначала убеждаемся, что сыграть можем, и
  // только потом берём claim. Обратный порядок оставлял браузер в тишине — вкладка с
  // suspended-контекстом забирала событие себе.
  var SLA_SOUND_CLAIM_KEY = "asgn_sla_sound_claim";
  function playSlaSoundOnce(key) {
    var delay = isVisible() ? 0 : 400;
    setTimeout(function () {
      var ctx = ensureAudioCtx();
      if (!ctx) return;
      if (ctx.state === "suspended") { try { ctx.resume(); } catch (e) {} }
      if (ctx.state !== "running") return;
      if (claimOnce(SLA_SOUND_CLAIM_KEY, key)) beepSla(ctx);
    }, delay);
  }
```

После `systemNotify` добавить системное уведомление отсчёта:

```js
  // Системное уведомление об отсчёте — тем же claim и тем же правилом «только скрытая
  // вкладка», что у назначения: иначе человек, который смотрит на страницу, получит
  // и тост, и всплывашку ОС об одном и том же.
  var SLA_NOTE_CLAIM_KEY = "asgn_sla_note_claim";
  function systemNotifySla(data, key, ticketUrlTpl) {
    try {
      if (typeof Notification === "undefined" || Notification.permission !== "granted") return;
      if (isVisible()) return;
      if (!claimOnce(SLA_NOTE_CLAIM_KEY, key)) return;
      var left = Number(data.deadlineTs) * 1000 - Date.now();
      var n = new Notification("⏳ SLA по тикету #" + data.ticketId + " через " + mmss(left), {
        body: data.title ? String(data.title) : "",
        tag: "asgn-sla-" + data.ticketId,
      });
      n.onclick = function () {
        try {
          window.top.focus();
          window.top.location.href = ticketUrlTpl.replace("{id}", encodeURIComponent(String(data.ticketId)));
        } catch (e) {}
        n.close();
      };
    } catch (e) {}
  }
```

В `main()` в обработчике `pre_sla` дополнить ветку создания:

```js
      var created = renderSlaToast(data, TICKET_URL);
      if (created) {
        var soundKey = data.ticketId + ":" + data.deadlineTs;
        playSlaSoundOnce(soundKey);
        systemNotifySla(data, soundKey, TICKET_URL);
      }
```

- [ ] **Step 4: Запустить тесты**

Run: `cd backend && node --experimental-sqlite --test test/notify-client.test.js`
Expected: PASS — все сценарии, включая прежние про звук назначения (у него `wave` не задан, значит `sine`, как раньше).

- [ ] **Step 5: Прогнать весь набор**

Run: `cd backend && npm test`
Expected: PASS.

- [ ] **Step 6: Коммит**

```bash
git add panel/notify.html backend/test/notify-client.test.js
git commit -m "feat(notify.html): отдельный звук pre-SLA и системное уведомление отсчёта

Co-Authored-By: Claude Fable 5.1 <noreply@anthropic.com>"
```

---

### Task 10: Тестовая страница как производный артефакт

**Files:**
- Create: `panel/notify-demo.tpl.html`, `panel/build-demo.mjs`, `backend/test/notify-demo.test.js`
- Modify: `panel/notify-demo.html` (перестаёт быть источником — генерируется)

**Interfaces:**
- Consumes: `panel/notify.html` (боевой скрипт).
- Produces: `buildDemo(tplSrc, notifySrc)` → `string` (экспортируется из `panel/build-demo.mjs` для теста); файл `panel/notify-demo.html`.

- [ ] **Step 1: Написать падающий тест сборки**

Создать `backend/test/notify-demo.test.js`:

```js
// Демка panel/notify-demo.html — производный артефакт: в неё вклеивается РЕАЛЬНЫЙ скрипт
// боевого panel/notify.html. Тест ловит «правили боевой файл, а демку не пересобрали» —
// тот же класс ошибки, что у panel/plugin.plain.html, только там его ловит глаз ревьюера.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildDemo } from "../../panel/build-demo.mjs";

const tpl = readFileSync(new URL("../../panel/notify-demo.tpl.html", import.meta.url), "utf8");
const notify = readFileSync(new URL("../../panel/notify.html", import.meta.url), "utf8");
const built = readFileSync(new URL("../../panel/notify-demo.html", import.meta.url), "utf8");

test("panel/notify-demo.html пересобран из текущего notify.html", () => {
  assert.equal(
    buildDemo(tpl, notify), built,
    "запустите: node panel/build-demo.mjs — демка отстала от боевого файла"
  );
});

test("в демке лежит боевой код, а не копия", () => {
  const out = buildDemo(tpl, notify);
  assert.ok(out.includes("renderSlaToast"), "функции боевого плагина на месте");
  assert.ok(out.includes("beepSla"));
  assert.ok(!out.includes("<!-- NOTIFY_SCRIPT -->"), "маркер заменён");
});

test("шим окружения HDE на месте — иначе боевой bootstrap не стартует", () => {
  const out = buildDemo(tpl, notify);
  assert.ok(/"currentUser"\s*:\s*\{[^}]*"userId"/.test(out), "id агента, который ищет плагин");
  assert.ok(out.includes("function EventSource"), "фейковый поток, которым кнопки подают события");
  assert.ok(out.includes("API_BASE"), "переменные плагина");
});

test("собранная демка синтаксически валидна", () => {
  const out = buildDemo(tpl, notify);
  const dir = mkdtempSync(join(tmpdir(), "hde-demo-"));
  try {
    const re = /<script>([\s\S]*?)<\/script>/g;
    let m, n = 0;
    while ((m = re.exec(out))) {
      const f = join(dir, `blk${++n}.js`);
      writeFileSync(f, m[1]);
      execFileSync(process.execPath, ["--check", f], { stdio: "pipe" });
    }
    assert.ok(n >= 2, "как минимум шим и боевой скрипт");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
```

- [ ] **Step 2: Запустить и убедиться, что падает**

Run: `cd backend && node --experimental-sqlite --test test/notify-demo.test.js`
Expected: FAIL — `Cannot find module '../../panel/build-demo.mjs'`.

- [ ] **Step 3: Написать генератор**

Создать `panel/build-demo.mjs`:

```js
// Генератор panel/notify-demo.html — автономной тестовой страницы уведомлений.
//
// Запуск (из любой директории):  node panel/build-demo.mjs
//
// Править нужно ТОЛЬКО panel/notify-demo.tpl.html (панель кнопок и шим окружения HDE).
// Сам код уведомлений в демку не копируется, а вклеивается из боевого panel/notify.html:
// пока демка несла копию, она расходилась с боевым файлом при каждой правке, а именно
// на ней проверяют глазами и ушами то, чего не видит node:test (вёрстка, звук, анимация).
//
// Результат производный и перезаписывается целиком; правка в нём потеряется. Сверку
// «демка не отстала» держит backend/test/notify-demo.test.js.

import { readFileSync, writeFileSync, mkdtempSync, rmSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";

const MARKER = "<!-- NOTIFY_SCRIPT -->";

// Вырезаем ПОСЛЕДНИЙ <script> боевого файла: это и есть весь плагин (в notify.html он
// один, но жадный поиск последнего устойчив к появлению вспомогательных блоков выше).
export function extractScript(notifySrc) {
  const re = /<script>([\s\S]*?)<\/script>/g;
  let m, last = null;
  while ((m = re.exec(notifySrc))) last = m[1];
  if (last === null) throw new Error("в panel/notify.html не найден <script> — сборка сломана");
  return last;
}

export function buildDemo(tplSrc, notifySrc) {
  if (!tplSrc.includes(MARKER)) throw new Error(`в шаблоне нет маркера ${MARKER}`);
  return tplSrc.replace(MARKER, `<script>\n${extractScript(notifySrc)}\n</script>`);
}

function checkScripts(html) {
  const dir = mkdtempSync(join(tmpdir(), "hde-demo-"));
  try {
    const re = /<script>([\s\S]*?)<\/script>/g;
    let m, n = 0;
    while ((m = re.exec(html))) {
      const file = join(dir, `blk${++n}.js`);
      writeFileSync(file, m[1]);
      execFileSync(process.execPath, ["--check", file], { stdio: "pipe" });
    }
    if (n < 2) throw new Error("в результате меньше двух <script> — шим или боевой код потерян");
    return n;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

// Прямой запуск, а не импорт из теста: при импорте argv[1] — путь тест-раннера.
// Сравнение по имени файла, а не по URL: на Windows разделители путей расходятся.
if (String(process.argv[1] || "").replace(/\\/g, "/").endsWith("/build-demo.mjs")) {
  const TPL = new URL("notify-demo.tpl.html", import.meta.url);
  const SRC = new URL("notify.html", import.meta.url);
  const OUT = new URL("notify-demo.html", import.meta.url);
  const out = buildDemo(readFileSync(TPL, "utf8"), readFileSync(SRC, "utf8"));
  const blocks = checkScripts(out);
  writeFileSync(OUT, out);
  console.log(`panel/notify-demo.html: ${(out.length / 1024).toFixed(1)} КБ, блоков <script>: ${blocks}`);
}
```

- [ ] **Step 4: Написать шаблон демки**

Создать `panel/notify-demo.tpl.html`. Шапка, стили и панель кнопок — свои; ниже маркер, куда генератор вклеит боевой скрипт. Полный файл:

```html
<!DOCTYPE html>
<!-- ШАБЛОН тестовой страницы уведомлений. Правится ТОЛЬКО он; собранный
     panel/notify-demo.html — производный артефакт (node panel/build-demo.mjs).
     Ниже маркера вклеивается РЕАЛЬНЫЙ скрипт panel/notify.html, поэтому страница
     показывает и озвучивает ровно то, что увидит агент в HDE. Всё, что здесь
     объявлено выше маркера, — шим окружения: мост HDE, id агента в инлайн-скрипте
     и фейковый EventSource, которым кнопки подают события в боевой код. -->
<html lang="ru">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Тест уведомлений — HDE Assign</title>
<style>
  body { margin: 0; min-height: 100vh; font: 14px/1.5 system-ui, -apple-system, "Segoe UI", Roboto, sans-serif; color: #2c3338; background: #f0f3f5; }
  .demo-wrap { max-width: 720px; margin: 0 auto; padding: 40px 20px 160px; }
  h1 { font-size: 20px; font-weight: 650; margin: 0 0 6px; }
  .demo-sub { color: #6a757b; margin: 0 0 24px; }
  .demo-card { background: #fff; border: 1px solid #e4e9ec; border-radius: 10px; box-shadow: 0 1px 2px rgba(16,32,39,.05), 0 2px 8px rgba(16,32,39,.06); padding: 20px; margin-bottom: 16px; }
  .demo-card h2 { font-size: 14px; font-weight: 650; margin: 0 0 14px; }
  .demo-row { display: flex; flex-wrap: wrap; gap: 10px; }
  button.demo-btn { cursor: pointer; border: 1px solid #007985; border-radius: 8px; background: #00a5b5; color: #fff; font: 600 13px/1.3 system-ui, sans-serif; padding: 9px 16px; transition: background .18s; }
  button.demo-btn:hover { background: #0093a2; }
  button.demo-btn.secondary { background: #fff; color: #2c3338; border-color: #d5dce0; }
  button.demo-btn.secondary:hover { background: #f7f9fa; }
  .demo-facts { font-size: 13px; color: #6a757b; }
  .demo-facts b { color: #2c3338; font-weight: 600; }
  .demo-facts li { margin: 4px 0; }
  code { background: #eef1f3; padding: 1px 6px; border-radius: 5px; font-size: 12px; }
</style>
</head>
<body>
  <div class="demo-wrap">
    <h1>Тестовая страница уведомлений</h1>
    <p class="demo-sub">Здесь работает тот же код, что у сотрудника в HDE: страница вклеивает боевой <code>panel/notify.html</code> целиком. HDE и бекенд не нужны — события подаёт фейковый поток.</p>

    <div class="demo-card">
      <h2>Назначение тикета</h2>
      <div class="demo-row">
        <button class="demo-btn" id="btn-show">С темой</button>
        <button class="demo-btn secondary" id="btn-notitle">Без темы</button>
        <button class="demo-btn secondary" id="btn-long">Длинная тема</button>
        <button class="demo-btn secondary" id="btn-burst">3 подряд</button>
        <button class="demo-btn secondary" id="btn-call">📞 Звонок</button>
        <button class="demo-btn secondary" id="btn-catchup">Пачка догона</button>
        <button class="demo-btn secondary" id="btn-catchup1">Один пропущенный</button>
      </div>
      <p class="demo-facts" style="margin:14px 0 0">Тост висит 11 секунд, под курсором отсчёт встаёт на паузу, крестик закрывает. Тост звонка не гаснет сам.</p>
    </div>

    <div class="demo-card">
      <h2>Pre-SLA: отсчёт до сгорания</h2>
      <div class="demo-row">
        <button class="demo-btn" id="btn-sla">Отсчёт 3:00</button>
        <button class="demo-btn secondary" id="btn-sla-fast">Отсчёт 20 сек (весь цикл)</button>
        <button class="demo-btn secondary" id="btn-sla-second">Второй тикет параллельно</button>
        <button class="demo-btn secondary" id="btn-sla-catchup">Догон живого отсчёта</button>
        <button class="demo-btn secondary" id="btn-sla-collapse">Свернуть все</button>
        <button class="demo-btn secondary" id="btn-sla-stop">Ответ сотрудника (стоп)</button>
      </div>
      <p class="demo-facts" style="margin:14px 0 0">Жёлтый, на последней минуте красный, на нуле «истёк» и через минуту снимается. Крестик <b>сворачивает отсчёт в чип</b> над тостами, клик по чипу разворачивает обратно. Снять отсчёт могут только ответ сотрудника и истечение.</p>
    </div>

    <div class="demo-card">
      <h2>Звуки</h2>
      <div class="demo-row">
        <button class="demo-btn secondary" id="btn-sound-assign">▶ Звук назначения</button>
        <button class="demo-btn secondary" id="btn-sound-sla">▶ Звук pre-SLA</button>
        <button class="demo-btn secondary" id="btn-reset">Сбросить активацию и дедуп</button>
      </div>
      <p class="demo-facts" style="margin:14px 0 0">Кнопки играют звук напрямую, минуя дедуп «один на браузер», — чтобы сравнить подряд. Назначение: <b>две восходящие ноты</b> 880 → 1175 Гц, синус, «дин-дон». Pre-SLA: <b>три коротких ноты</b> 1480 Гц, треугольная волна, «пи-пи-пи».</p>
    </div>

    <div class="demo-card">
      <h2>Служебное</h2>
      <div class="demo-row">
        <button class="demo-btn secondary" id="btn-hidden-note">Системное уведомление через 5 сек</button>
        <button class="demo-btn secondary" id="btn-offline">Обрыв потока</button>
        <button class="demo-btn secondary" id="btn-online">Восстановление</button>
        <button class="demo-btn secondary" id="btn-reboot">Перезапуск плагина</button>
      </div>
      <p class="demo-facts" style="margin:14px 0 0">«Системное уведомление» — нажмите и переключитесь на другую вкладку: всплывашка ОС показывается только скрытой странице. «Перезапуск плагина» заново исполняет его код при живых узлах на странице — так HDE ведёт себя на каждой навигации; уборщик обязан подхватить отсчёт, а не бросить его. Проверка приблизительная: в демке таймеры прежнего экземпляра не умирают, потому что realm тот же. Точный сценарий держит <code>backend/test/notify-client.test.js</code>.</p>
    </div>
  </div>

<!-- Шим окружения HDE: мост, id агента и фейковый поток. Боевой скрипт ниже видит их
     ровно там же, где ищет в браузере (window.top === window на автономной странице). -->
<script type="application/json" id="demo-hydration">{"currentUser":{"userType":"staff","userId":98}}</script>
<script>
(function () {
  var lastEs = null;
  // Мост HDE: боевой bootstrap подписывается на ready и параллельно опрашивает
  // готовность HDE.request — здесь есть и то, и другое.
  window.HDE = {
    vars: { API_BASE: "https://demo.example/assign", NOTIFY_SECRET: "demo", TICKET_URL: "#ticket-{id}" },
    on: function (ev, cb) { if (ev === "ready") setTimeout(cb, 0); },
    request: function () {},
  };
  // Фейковый EventSource: конструктор запоминает экземпляр, кнопки подают в него события.
  // Именованные (pre_sla) идут только через addEventListener — как в браузере.
  window.EventSource = function EventSource(url) {
    this.url = url; this.readyState = 1; this._named = {};
    this.addEventListener = function (n, f) { (this._named[n] = this._named[n] || []).push(f); };
    this.close = function () { this.readyState = 2; };
    lastEs = this;
    window.demoBus = this;
  };
  window.demoEmit = function (name, data) {
    var es = window.demoBus;
    if (!es) return;
    var ev = { data: JSON.stringify(data) };
    if (!name) { if (es.onmessage) es.onmessage(ev); return; }
    (es._named[name] || []).forEach(function (f) { f(ev); });
  };
  window.demoStream = function () { return lastEs; };
  window.demoNow = function () { return Math.floor(Date.now() / 1000); };
})();
</script>

<!-- NOTIFY_SCRIPT -->

<script>
// Кнопки. Ниже боевого скрипта: к этому моменту он уже подписан на поток.
(function () {
  function on(id, fn) { var el = document.getElementById(id); if (el) el.addEventListener("click", fn); }
  function assigned(over) {
    return Object.assign({ ticketId: "48213", userId: "98", title: "Не приходит чек после оплаты", kind: "", ts: window.demoNow() }, over || {});
  }
  function sla(over) {
    return Object.assign({ ticketId: "48213", userId: "98", title: "Клиент ждёт ответа", deadlineTs: window.demoNow() + 180, ts: window.demoNow() }, over || {});
  }
  // Поток создаётся боевым кодом с задержкой (bootstrap ждёт ready) — дождёмся его.
  function ready(fn) { if (window.demoBus) fn(); else setTimeout(function () { ready(fn); }, 100); }

  ready(function () {
    on("btn-show", function () { window.demoEmit(null, assigned()); });
    on("btn-notitle", function () { window.demoEmit(null, assigned({ ticketId: "70001", title: "" })); });
    on("btn-long", function () { window.demoEmit(null, assigned({ ticketId: "48990", title: "Принтер чеков не печатает после обновления прошивки — очень длинная тема для проверки обрезки" })); });
    on("btn-burst", function () {
      ["48213", "48990", "70001"].forEach(function (id, i) {
        setTimeout(function () { window.demoEmit(null, assigned({ ticketId: id, title: "Тестовое назначение " + (i + 1), ts: window.demoNow() + i })); }, i * 700);
      });
    });
    on("btn-call", function () { window.demoEmit(null, assigned({ ticketId: "51402", kind: "call", title: "Пропущенный звонок — просят перезвонить" })); });
    on("btn-catchup", function () {
      ["48213", "48990", "70001", "70002"].forEach(function (id, i) {
        window.demoEmit(null, Object.assign(assigned({ ticketId: id, ts: window.demoNow() + i }), { catchup: true }));
      });
    });
    on("btn-catchup1", function () { window.demoEmit(null, Object.assign(assigned({ ticketId: "70009" }), { catchup: true })); });

    on("btn-sla", function () { window.demoEmit("pre_sla", sla({ ticketId: "48213" })); });
    on("btn-sla-fast", function () { window.demoEmit("pre_sla", sla({ ticketId: "48214", deadlineTs: window.demoNow() + 20 })); });
    on("btn-sla-second", function () { window.demoEmit("pre_sla", sla({ ticketId: "48215", title: "Второй тикет", deadlineTs: window.demoNow() + 150 })); });
    on("btn-sla-catchup", function () { window.demoEmit("pre_sla", Object.assign(sla({ ticketId: "48216" }), { catchup: true })); });
    on("btn-sla-collapse", function () {
      var box = document.getElementById("asgn-toasts");
      if (!box) return;
      var kids = [];
      for (var i = 0; i < box.children.length; i++) kids.push(box.children[i]);
      kids.forEach(function (n) {
        if (!n.getAttribute("data-asgn-sla-deadline")) return;
        var btn = n.querySelector("button");
        if (btn) btn.click();
      });
    });
    on("btn-sla-stop", function () {
      ["48213", "48214", "48215", "48216", "48299"].forEach(function (id) { window.demoEmit("pre_sla_clear", { ticketId: id, userId: "98", ts: window.demoNow() }); });
    });

    // Звуки — напрямую, минуя claim: сравнивать надо подряд, а дедуп «один на браузер»
    // проглотил бы второй клик.
    function ctx() { window.__demoCtx = window.__demoCtx || new (window.AudioContext || window.webkitAudioContext)(); return window.__demoCtx; }
    on("btn-sound-assign", function () { var c = ctx(); if (c.state === "suspended") c.resume(); window.demoBeep && window.demoBeep(c); });
    on("btn-sound-sla", function () { var c = ctx(); if (c.state === "suspended") c.resume(); window.demoBeepSla && window.demoBeepSla(c); });
    on("btn-reset", function () {
      try {
        ["asgn_sound_on", "asgn_sound_claim", "asgn_sla_sound_claim", "asgn_note_claim", "asgn_sla_note_claim", "asgn_last_seen_ts"].forEach(function (k) { localStorage.removeItem(k); });
        sessionStorage.removeItem("asgn_seen_tab");
      } catch (e) {}
      location.reload();
    });

    on("btn-hidden-note", function () {
      if (typeof Notification !== "undefined" && Notification.permission === "default") Notification.requestPermission();
      setTimeout(function () { window.demoEmit("pre_sla", sla({ ticketId: "48299", deadlineTs: window.demoNow() + 170 })); }, 5000);
    });
    on("btn-offline", function () { var es = window.demoStream(); if (es) { es.readyState = 2; es.onerror && es.onerror(); } });
    on("btn-online", function () { var es = window.demoStream(); if (es) { es.readyState = 1; es.onopen && es.onopen(); } });
    // Перезапуск плагина: заново исполняем его <script> при живых узлах на странице.
    // Так HDE пересоздаёт iframe при навигации SPA — уборщик нового экземпляра должен
    // подхватить отсчёт. Ищем блок по коду, а не по индексу: порядок скриптов меняется.
    on("btn-reboot", function () {
      var blocks = document.querySelectorAll("script:not([src])");
      for (var i = 0; i < blocks.length; i++) {
        if (blocks[i].textContent.indexOf("renderSlaToast") === -1) continue;
        var s = document.createElement("script");
        s.textContent = blocks[i].textContent;
        document.body.appendChild(s);
        return;
      }
    });
  });
})();
</script>
</body>
</html>
```

Чтобы кнопки звука могли вызвать боевые функции, в `panel/notify.html` в конце IIFE (перед закрывающей строкой `})();`) добавить экспорт для демки:

```js
  // Ручки для тестовой страницы (panel/notify-demo.html): она вклеивает этот скрипт
  // целиком и должна уметь проиграть оба сигнала подряд, минуя дедуп «один на браузер».
  // В HDE эти присваивания безвредны — их никто не вызывает.
  try {
    window.demoBeep = beep;
    window.demoBeepSla = beepSla;
  } catch (e) {}
```

- [ ] **Step 5: Собрать демку и проверить тестами**

Run:
```bash
cd d:/hde-assign-plugin && node panel/build-demo.mjs && cd backend && node --experimental-sqlite --test test/notify-demo.test.js
```
Expected: генератор печатает размер и число блоков; тесты PASS.

- [ ] **Step 6: Открыть страницу и пройти кнопки глазами и ушами**

Открыть `panel/notify-demo.html` в браузере. Проверить: нажать «🔔 Включить уведомления», затем по очереди все кнопки. Убедиться, что отсчёт идёт, краснеет, сворачивается в чип и разворачивается, стоп снимает, а два звука различимы на слух.

- [ ] **Step 7: Прогнать весь набор и закоммитить**

```bash
cd backend && npm test
cd .. && git add panel/notify.html panel/notify-demo.tpl.html panel/build-demo.mjs panel/notify-demo.html backend/test/notify-demo.test.js
git commit -m "feat(panel): тестовая страница уведомлений собирается из боевого notify.html

Co-Authored-By: Claude Fable 5.1 <noreply@anthropic.com>"
```

---

### Task 11: Документация

**Files:**
- Modify: `README.md` (раздел «Правила в диспетчере HDE», таблица env, раздел «Уведомления о назначении»), `CLAUDE.md` (новый инвариант, правка пункта про тесты клиентского плагина)

**Interfaces:** нет кода.

- [ ] **Step 1: Добавить правила в README**

В `README.md` в раздел «Правила в диспетчере HDE», после описания правила 5 («Страховка»), добавить:

```markdown
#### Правила 6–7 — «Pre-SLA: ответ» и «Pre-SLA: стоп»

Предупреждение исполнителю за 3 минуты до сгорания SLA на ответ. Своего таймера у
плагина нет — отсчёт времени отдан диспетчеру, обратный отсчёт рисует браузер агента.
Порог правила связан с длиной SLA: **порог = SLA на ответ − 3 мин**. В инсталляции
SLA на ответ сотрудника после ответа клиента = 10 минут (оба SLA-плана), значит порог
= 7. Меняя SLA-план, поправьте и порог, и `PRE_SLA_WARN_SEC` в `.env`.

**Правило 6 «Pre-SLA: ответ»**

- **Обязательное условие (событие):** `Минут от последнего ответа` = **7**.
- **Дополнительные условия:** `Автор последнего ответа` `Равно` `Клиент` **и**
  `Исполнитель заявки` `Не равно` `Неприсвоенный` **и** `Департамент` `Равно`
  `Отдел поддержки` **и** `Статус заявки` `Не равно` `Выполнено`.
- **Действие:** «Отправить вебхук», асинхронный режим, POST, JSON, без авторизации,
  тот же URL, тело `{"ticket_id": "{ticket_id}", "event": "pre_sla", "owner_id": "{owner_id}"}`.

Условие по автору обязательно по той же причине, что у правила 5: событие считает паузу
после ответа ЛЮБОГО автора, включая бота и самого сотрудника. Условие по исполнителю тоже:
неназначенные заявки — забота правила 5, а не этого.

`{owner_id}` — попытка сэкономить вызов: если диспетчер подставляет id исполнителя, плагин
не ходит в HDE вовсе. Если не подставляет, плагин берёт владельца одним `getTicket`, а в
«Проблемах» появляется строка «правило не подставило owner_id» — тогда плейсхолдер из тела
можно убрать, поведение от этого не изменится.

**Правило 7 «Pre-SLA: стоп»**

- **Обязательное условие (событие):** `Новый ответ в заявке`.
- **Дополнительные условия:** `Группа автора последнего ответа` `Равно` `<группа
  сотрудников>` (живой образец обратного условия — выключенное №44 `Группа автора
  последнего ответа ≠ Администратор`; если групп несколько, перечислить через ИЛИ;
  запасной вариант — `Автор последнего ответа` `Не равно` `Клиент`) **и** `Департамент`
  `Равно` `Отдел поддержки`.
- **Действие:** тело `{"ticket_id": "{ticket_id}", "event": "staff_reply"}`.

Отсчёт снимает ответ **любого** сотрудника, не только исполнителя. Этот вебхук приходит на
каждый ответ в отделе (десятки в день) и стоит одного локального UPDATE — ни одного вызова
HDE. Включать первым: без живых алярмов он ничего не делает.
```

- [ ] **Step 2: Добавить env в таблицу README**

В `README.md` в таблицу «Переменные .env» добавить две строки:

```markdown
| `PRE_SLA_WARN_SEC` | Нет | За сколько секунд до сгорания SLA на ответ предупреждать исполнителя. Связано с порогом правила «Pre-SLA: ответ»: порог = SLA − это значение | `180` |
| `PRE_SLA_DEDUP_SEC` | Нет | Окно, внутри которого повторный сигнал по тому же тикету считается тем же срабатыванием. Держать равным длине SLA на ответ | `600` |
```

- [ ] **Step 3: Дописать раздел про уведомления в README**

В `README.md` в раздел «Уведомления о назначении (второй плагин)», перед абзацем «Если уведомления не приходят», добавить:

```markdown
**Предупреждение о сгорании SLA (pre-SLA).** Тот же плагин показывает исполнителю тост с
обратным отсчётом за 3 минуты до сгорания SLA на ответ: «⏳ SLA по тикету #N через 2:41»,
на последней минуте красный, на нуле «истёк». Звук у него свой — три коротких высоких ноты
против «дин-дон» назначения, чтобы различать на слух. Крестик не снимает отсчёт, а
сворачивает его в компактный чип над тостами; клик по чипу разворачивает обратно. Гаснет
отсчёт, когда любой сотрудник ответил клиенту. Таймер держит диспетчер HDE (правила 6–7
выше), плагин не опрашивает HDE и не заводит таймеров на сервере.

Тестовая страница для проверки глазами и ушами — `panel/notify-demo.html`: автономная,
открывается двойным кликом, без HDE и бекенда, показывает все состояния и играет оба звука.
Это **производный файл**: правится шаблон `panel/notify-demo.tpl.html`, затем
`node panel/build-demo.mjs` вклеивает в него боевой код `notify.html`. Тест
`backend/test/notify-demo.test.js` падает, если демку забыли пересобрать.
```

- [ ] **Step 4: Добавить инвариант в CLAUDE.md**

В `CLAUDE.md` в список инвариантов, сразу после пункта «**У клиентского плагина есть тесты**», добавить:

```markdown
- **Pre-SLA: таймер держит HDE, отсчёт рисует браузер, стоп приходит вебхуком.** Предупреждение исполнителю за `PRE_SLA_WARN_SEC` (180 сек) до сгорания SLA на ответ. Своего таймера у бекенда нет и быть не должно: отложенный триггер даёт правило диспетчера «Минут от последнего ответа» = SLA − warnSec (при SLA 10 мин порог 7; связь порога и env обязана держаться, см. README). Порт из Telegram-бота 1:1 невозможен — там тик шедулера каждые 30 сек с запросом в HDE на каждый активный тикет, то есть ровно тот фоновый опрос, за который HDE ранее блокировал инсталляцию. Вебхуки различаются полем `event` в теле (`pre_sla` / `staff_reply`; пусто = прежняя раздача), маршрутизация — в `/webhook` (`app.js`), логика — в `sla.js`, состояние — таблица `sla_alerts`. **Цена в вызовах HDE:** ноль, если правило подставило `owner_id`, ровно один `getTicket`, если нет (и тогда факт неподстановки идёт в «Проблемы» с троттлом), и **всегда ноль у стоп-сигнала** — он приходит на каждый ответ сотрудника в отделе, это десятки раз в день, и стоит одного локального UPDATE. Ошибка HDE при разрешении владельца → алярм отброшен без ретраев: жить ему три минуты, откладывать некуда. Дедуп по живому алярму (`PRE_SLA_DEDUP_SEC` = длина SLA) делает нас нечувствительными к тому, срабатывает ли событие диспетчера повторно каждую минуту — семантика живьём не проверена. Стоп-сигнал гасит отсчёт по ответу ЛЮБОГО сотрудника, не только исполнителя (решение заказчика 2026-09-10). Автосообщение клиенту перед сгоранием остаётся в боте: два источника дали бы клиенту два одинаковых сообщения.
- **Новые события SSE — именованные (`event: <type>`), и это обратная совместимость, а не стиль.** `EventSource.onmessage` получает ТОЛЬКО безымянные сообщения, поэтому прежняя версия `notify.html`, ещё загруженная у агентов в момент обновления файла в админке HDE, `pre_sla` не увидит вовсе — вместо того чтобы показать его как «Тикет #N назначен вам». Фрейм назначения остаётся безымянным и не меняется ни на байт. Отсюда же: выкат бекенда и обновление плагина можно не синхронизировать. Replay буфера пропускает `pre_sla` с прошедшим дедлайном (просроченный отсчёт показывать нечего), `pre_sla_clear` реплеится всегда — он идемпотентен. Живые алярмы отдаются при КАЖДОМ подключении к `/events`, независимо от `Last-Event-ID` и `since`: отсчёт актуален сам по себе, перезагрузил страницу — счётчик обязан вернуться.
- **Крестик на тосте pre-SLA сворачивает отсчёт в чип, а не снимает его.** Снять отсчёт могут только ответ сотрудника и истечение. Без чипа выбор был бы плохим в обе стороны: снимать насовсем — человек теряет единственный носитель номера горящего тикета, а просто прятать — догон при каждой навигации по HDE (iframe пересоздаётся десятки раз в час) возвращал бы закрытый тост. Тост и чип — ОДИН узел тикета: пока жив любой, повторное событие только двигает дедлайн на узле. Дедлайн отсчёта живёт на узле в `data-asgn-sla-deadline` по той же причине, что и `data-asgn-expire` у обычных тостов: секундный тик принадлежит realm'у iframe и умирает вместе с ним, поэтому `rearmToast` следующего экземпляра ПЕРЕЗАПУСКАЕТ тик, а не просто ставит таймер снятия — иначе цифра замирает на значении момента смерти. SLA-узлы вытесняются потолком `TOAST_MAX` в последнюю очередь: цена их потери — пропущенное сгорание.
- **Звук pre-SLA отличается от звука назначения по трём признакам сразу** — ритм (три ноты против двух), высота (1480 Гц без подъёма против восходящей пары 880 → 1175) и тембр (`triangle` против `sine`). Одного признака мало: агент слышит сигнал, не глядя на экран, и должен понимать, назначили ему заявку или горит ответ. На нуле отсчёта звука нет — один сигнал на цикл, сгорание видно цветом и текстом.
- **`panel/notify-demo.html` — производный артефакт, как `plugin.plain.html`.** Правится шаблон `panel/notify-demo.tpl.html` (панель кнопок + шим окружения HDE: мост, `currentUser` в инлайн-скрипте, фейковый `EventSource`), затем `node panel/build-demo.mjs` вклеивает в него РЕАЛЬНЫЙ скрипт `notify.html`. Пока демка несла копию кода, она расходилась с боевым файлом при каждой правке — а именно на ней проверяют то, чего не видит `node:test`: вёрстку, анимацию, звучание и autoplay-политику. Сверку «демку не пересобрали» держит `backend/test/notify-demo.test.js`.
```

Плюс в существующем пункте «**У клиентского плагина есть тесты**» заменить хвост про демку — фразу «для глаз и ушей `panel/notify-demo.html` (автономная демка, визуал 1-в-1, правится вместе с боевым файлом)» на:

```markdown
для глаз и ушей `panel/notify-demo.html` (автономная тестовая страница; **производный файл** — правится `panel/notify-demo.tpl.html` + `node panel/build-demo.mjs`)
```

- [ ] **Step 5: Проверить, что тесты и сборки не сломаны**

Run:
```bash
cd d:/hde-assign-plugin && node panel/build-demo.mjs && cd backend && npm test
```
Expected: PASS.

- [ ] **Step 6: Коммит**

```bash
git add README.md CLAUDE.md
git commit -m "docs: правила pre-SLA в диспетчере, env и инварианты отсчёта

Co-Authored-By: Claude Fable 5.1 <noreply@anthropic.com>"
```

---

## Выкат на прод (после всех задач; выполняется человеком)

Не входит в задачи плана — это ручные шаги с доступом к проду и админке HDE.

1. Выложить бекенд (ручной scp, прод не git-репозиторий), добавить в прод `.env`:
   `PRE_SLA_WARN_SEC=180`, `PRE_SLA_DEDUP_SEC=600`. Рестарт. Раздача не меняется: без `event`
   в теле новый код не задействован.
2. Открыть `panel/notify-demo.html`, пройти все кнопки. Затем обновить содержимое
   плагина-уведомителя в админке HDE содержимым `panel/notify.html`.
3. Создать правила 6 и 7 **выключенными** (форма диспетчера или тот же HTTP-роут
   `create_dispatcher_rule`, которым создавалось №82).
4. Включить «Pre-SLA: стоп» (безвреден без живых алярмов), затем «Pre-SLA: ответ».
5. Проверка на тестовой заявке: сообщение от клиента, назначенный исполнитель с открытым HDE,
   ждать 7-ю минуту → тост с отсчётом; ответ сотрудника → тост снят. В `journalctl` — строки
   `pre_sla` / `pre_sla_clear`. В «Проблемах» посмотреть, появилась ли запись про
   неподставленный `owner_id`.
6. Через сутки посмотреть `problems.preSlaLastDay` и решить, нужна ли строка в панели.

## Что осталось за рамками плана (из спеки, осознанно)

- Отображение `preSlaLastDay` в UI панели — после первых живых цифр.
- Правило на «Нарушен SLA на ответ» → тост «сгорел»: ноль в отсчёте и так виден.
- Автосообщение клиенту — остаётся в Telegram-боте.
- Pre-SLA для неназначенных заявок — их раздаёт страховка №82.
