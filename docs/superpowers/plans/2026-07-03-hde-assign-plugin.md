# HDE Assign Plugin — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Плагин авто-распределения эскалированных тикетов HDE на сотрудников первой линии «В сети» — round-robin или least-loaded, с очередью ожидания, бюджетами запросов и явной индикацией отказов.

**Architecture:** Событийный бекенд (Node Express + SQLite): вебхук диспетчера HDE → persist-first задача → последовательная обработка → назначение через HDE API. Очередь с экспоненциальным backoff при отсутствии онлайн-сотрудников. Мини-панель — отдельный HDE-плагин, ходит только на наш бекенд.

**Tech Stack:** Node.js (node:sqlite, node:test), Express, cors, dotenv, supertest (dev). Панель — vanilla JS через `HDE.request`.

**Spec:** `docs/superpowers/specs/2026-07-03-hde-assign-plugin-design.md`

## Global Constraints

- Кодовая база: `d:\hde-assign-plugin` — отдельный репозиторий, файлы таймера (`d:\hde-timer-plugin`) НЕ трогать.
- Node с флагом `--experimental-sqlite` (как в таймере), ES modules (`"type": "module"`).
- Никакого polling'а HDE: исходящие вызовы только по вебхуку и при разборе непустой очереди.
- Бюджеты исходящих: 30 вызовов/мин, 1000/сутки; 429 → cooldown 300 сек. Превышение → тикет в очередь.
- Вебхук отвечает `200` только ПОСЛЕ записи задачи в SQLite (persist-first).
- Дедуп-окно 10 мин; разбор очереди: 2 мин → ×2 → потолок 15 мин; `attempts > 5` → `failed`.
- Каждое решение — строка журнала `assignments` с `result` и `reason` (по-русски).
- Комментарии в коде — по-русски, в стиле кодовой базы таймера (объясняют «почему», не «что»).
- Все вызовы HDE API — только через `src/hde.js`. Маппинги ответов HDE — только в `parse*`-функциях `hde.js`.
- Секреты в `.env`, в git не коммитятся (`.gitignore`).

---

### Task 0: Спайк HDE API (ручной, блокирующий)

**Files:**
- Create: `docs/spike-results.md`

**Interfaces:**
- Produces: подтверждённые значения для `.env` (`HDE_BASE_URL`, `HDE_AUTH_USER`, `HDE_AUTH_TOKEN`, `HDE_DEPARTMENT_ID`, `HDE_IN_WORK_STATUSES`) и фактические формы ответов для `parseStaff` / `parseLoad` / `parseTicket` (Task 4).

Спайк ручной: нужны реальный аккаунт HDE и админский API-токен от пользователя. Все вызовы разовые, лимиты не задевают.

- [ ] **Step 1: Собрать доступы**

Спросить у пользователя: URL аккаунта HDE (`https://<acc>.helpdeskeddy.com`), email админа, API-токен. Записать в локальный `.env` (не коммитить).

- [ ] **Step 2: Проверка 1 — сотрудники, департамент, онлайн-статус**

```bash
curl -s -u "$HDE_EMAIL:$HDE_TOKEN" "https://<acc>.helpdeskeddy.com/api/v2/users/" | head -c 3000
```

Записать в `docs/spike-results.md`: каким endpoint'ом получить сотрудников департамента «Отдел поддержки»; есть ли поле онлайн-статуса («В сети») и как оно называется/кодируется; `department_id` отдела; состав и статусы — одним вызовом или двумя. **Если статуса нет ни в одном endpoint'е — СТОП, эскалация пользователю: переход на fallback heartbeat-presence (подход B), пересмотр спеки.**

- [ ] **Step 3: Проверка 2 — фильтр тикетов «в работе» для least-loaded**

```bash
curl -s -u "$HDE_EMAIL:$HDE_TOKEN" "https://<acc>.helpdeskeddy.com/api/v2/tickets/?statuses=open,waiting,on_hold" | head -c 3000
```

Записать: точные идентификаторы статусов «открыт / в ожидании / на удержании»; можно ли фильтровать по департаменту/владельцу; как устроена пагинация (поля `pagination`, параметр страницы); есть ли у тикета поле владельца (`owner_id` / `owner`).

- [ ] **Step 4: Проверка 3 — вебхук диспетчера**

В админке HDE: Диспетчер → новое правило «поле НЕ ОК = Назначение на исполнителя» → действие «Отправить вебхук» на `https://hde-bot.duckdns.org:8443/assign/webhook?key=<секрет>` (или временно на webhook.site). Ботом (не человеком) выставить поле в тестовом тикете. Записать: срабатывает ли правило на изменение поля ботом/через API; тело вебхука (есть ли `ticket_id`, формат); ретраит ли HDE при не-200 и с каким таймаутом.

- [ ] **Step 5: Проверка 4 — назначение исполнителя**

```bash
curl -s -X PUT -u "$HDE_EMAIL:$HDE_TOKEN" -H "Content-Type: application/json" \
  -d '{"owner_id": <id_тестового_сотрудника>}' \
  "https://<acc>.helpdeskeddy.com/api/v2/tickets/<тестовый_id>/"
```

Записать: точное имя поля владельца, метод (PUT/PATCH), достаточно ли прав токена. Проверить в UI HDE, что исполнитель встал.

- [ ] **Step 6: Зафиксировать результаты и скорректировать план**

`docs/spike-results.md`: итоговые значения `.env`, JSON-примеры ответов (обрезанные, без ПД), выводы по каждой проверке. Если реальные endpoint'ы/поля отличаются от предположений Task 4 — поправить `parse*`-функции и пути в Task 4 при его выполнении, опираясь на этот файл.

```bash
git add docs/spike-results.md && git commit -m "docs: spike results for HDE API"
```

---

### Task 1: Каркас backend + db.js

**Files:**
- Create: `backend/package.json`, `backend/.env.example`, `.gitignore`, `backend/src/db.js`
- Test: `backend/test/db.test.js`

**Interfaces:**
- Produces (все функции принимают `db` первым аргументом):
  - `openDb(path) -> DatabaseSync`
  - `getSetting(db, key, def) -> string`, `setSetting(db, key, value)`
  - `addTask(db, ticketId, ts) -> taskId`, `pendingTasks(db) -> [{id, ticket_id, received_ts, state}]`, `finishTask(db, id)`
  - `touchOperator(db, userId, name, ts)`, `lastAssignedMap(db) -> {userId: ts}`
  - `logResult(db, {ticketId, userId?, userName?, algorithm?, result, reason?}, ts)`, `recentResults(db, limit) -> rows DESC`, `handledRecently(db, ticketId, sinceTs) -> bool`
  - `queuePush(db, ticketId, ts)`, `queueList(db) -> rows ASC`, `queueRemove(db, ticketId)`, `queueInc(db, ticketId)`, `inQueue(db, ticketId) -> bool`
  - `logError(db, kind, message, ts)`, `recentErrors(db, limit) -> rows DESC`

- [ ] **Step 1: Каркас**

`.gitignore` (в корне репозитория):

```
node_modules/
.env
*.db
*.db-journal
*.db-wal
*.db-shm
```

`backend/package.json`:

```json
{
  "name": "hde-assign-backend",
  "version": "0.1.0",
  "type": "module",
  "scripts": {
    "start": "node --experimental-sqlite src/server.js",
    "test": "node --experimental-sqlite --test"
  },
  "dependencies": {
    "cors": "^2.8.5",
    "dotenv": "^16.4.5",
    "express": "^4.19.2"
  },
  "devDependencies": {
    "supertest": "^7.0.0"
  }
}
```

`backend/.env.example`:

```
PORT=3001
DB_PATH=./assign.db
PLUGIN_SECRET=change-me
HDE_ORIGIN=https://<acc>.helpdeskeddy.com
HDE_BASE_URL=https://<acc>.helpdeskeddy.com/api/v2
HDE_AUTH_USER=admin@example.com
HDE_AUTH_TOKEN=change-me
HDE_DEPARTMENT_ID=1
HDE_IN_WORK_STATUSES=open,waiting,on_hold
```

Run: `cd backend && npm install`
Expected: node_modules появился, ошибок нет.

- [ ] **Step 2: Failing-тест db.js**

`backend/test/db.test.js`:

```js
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  openDb, getSetting, setSetting, addTask, pendingTasks, finishTask,
  touchOperator, lastAssignedMap, logResult, recentResults, handledRecently,
  queuePush, queueList, queueRemove, queueInc, inQueue, logError, recentErrors,
} from "../src/db.js";

test("settings: дефолт и запись", () => {
  const db = openDb(":memory:");
  assert.equal(getSetting(db, "algorithm", "round_robin"), "round_robin");
  setSetting(db, "algorithm", "least_loaded");
  assert.equal(getSetting(db, "algorithm", "round_robin"), "least_loaded");
});

test("tasks: persist-first жизненный цикл", () => {
  const db = openDb(":memory:");
  const id = addTask(db, "42", 100);
  assert.equal(pendingTasks(db).length, 1);
  finishTask(db, id);
  assert.equal(pendingTasks(db).length, 0);
});

test("operators: touch и карта последних назначений", () => {
  const db = openDb(":memory:");
  touchOperator(db, "7", "Иван", 100);
  touchOperator(db, "7", "Иван", 200);
  assert.deepEqual(lastAssignedMap(db), { "7": 200 });
});

test("журнал: запись, чтение DESC, дедуп-окно", () => {
  const db = openDb(":memory:");
  logResult(db, { ticketId: "1", result: "queued" }, 100);
  logResult(db, { ticketId: "1", userId: "7", userName: "Иван", algorithm: "round_robin", result: "assigned" }, 200);
  const rows = recentResults(db, 10);
  assert.equal(rows[0].result, "assigned");
  assert.equal(rows[0].reason, "");
  assert.ok(handledRecently(db, "1", 150));
  assert.ok(!handledRecently(db, "1", 250));
  assert.ok(!handledRecently(db, "2", 0));
});

test("журнал: skipped_* не считается обработкой для дедупа", () => {
  const db = openDb(":memory:");
  logResult(db, { ticketId: "3", result: "skipped_disabled" }, 100);
  assert.ok(!handledRecently(db, "3", 0));
});

test("очередь: FIFO, уникальность, attempts", () => {
  const db = openDb(":memory:");
  queuePush(db, "1", 100);
  queuePush(db, "2", 200);
  queuePush(db, "1", 300); // дубль игнорируется
  assert.deepEqual(queueList(db).map((r) => r.ticket_id), ["1", "2"]);
  assert.ok(inQueue(db, "1"));
  queueInc(db, "1");
  assert.equal(queueList(db)[0].attempts, 1);
  queueRemove(db, "1");
  assert.ok(!inQueue(db, "1"));
});

test("errors: журнал последних ошибок", () => {
  const db = openDb(":memory:");
  logError(db, "hde", "HTTP 500", 100);
  assert.equal(recentErrors(db, 5)[0].message, "HTTP 500");
});
```

- [ ] **Step 3: Убедиться, что тест падает**

Run: `cd backend && npm test`
Expected: FAIL — `Cannot find module '../src/db.js'`.

- [ ] **Step 4: Реализация db.js**

`backend/src/db.js`:

```js
import { DatabaseSync } from "node:sqlite";

export function openDb(path) {
  const db = new DatabaseSync(path);
  if (path !== ":memory:") db.exec("PRAGMA journal_mode = WAL;");
  db.exec(`
    CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS operators (
      user_id TEXT PRIMARY KEY,
      name TEXT NOT NULL DEFAULT '',
      last_assigned_ts INTEGER NOT NULL DEFAULT 0
    );
    CREATE TABLE IF NOT EXISTS tasks (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      ticket_id TEXT NOT NULL,
      received_ts INTEGER NOT NULL,
      state TEXT NOT NULL DEFAULT 'pending'
    );
    CREATE INDEX IF NOT EXISTS idx_tasks_state ON tasks(state);
    CREATE TABLE IF NOT EXISTS assignments (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      ticket_id TEXT NOT NULL,
      user_id TEXT NOT NULL DEFAULT '',
      user_name TEXT NOT NULL DEFAULT '',
      algorithm TEXT NOT NULL DEFAULT '',
      result TEXT NOT NULL,
      reason TEXT NOT NULL DEFAULT '',
      ts INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_assign_ticket_ts ON assignments(ticket_id, ts);
    CREATE TABLE IF NOT EXISTS queue (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      ticket_id TEXT NOT NULL UNIQUE,
      enqueued_ts INTEGER NOT NULL,
      attempts INTEGER NOT NULL DEFAULT 0
    );
    CREATE TABLE IF NOT EXISTS errors (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      ts INTEGER NOT NULL,
      kind TEXT NOT NULL,
      message TEXT NOT NULL
    );
  `);
  return db;
}

export function getSetting(db, key, def) {
  const r = db.prepare("SELECT value FROM settings WHERE key = ?").get(key);
  return r ? r.value : def;
}
export function setSetting(db, key, value) {
  db.prepare("INSERT INTO settings(key, value) VALUES(?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(key, String(value));
}

export function addTask(db, ticketId, ts) {
  return db.prepare("INSERT INTO tasks(ticket_id, received_ts) VALUES(?, ?)").run(ticketId, ts).lastInsertRowid;
}
export function pendingTasks(db) {
  return db.prepare("SELECT * FROM tasks WHERE state = 'pending' ORDER BY id").all();
}
export function finishTask(db, id) {
  db.prepare("UPDATE tasks SET state = 'done' WHERE id = ?").run(id);
}

export function touchOperator(db, userId, name, ts) {
  db.prepare("INSERT INTO operators(user_id, name, last_assigned_ts) VALUES(?, ?, ?) ON CONFLICT(user_id) DO UPDATE SET name = excluded.name, last_assigned_ts = excluded.last_assigned_ts").run(String(userId), name || "", ts);
}
export function lastAssignedMap(db) {
  const m = {};
  for (const r of db.prepare("SELECT user_id, last_assigned_ts FROM operators").all()) m[r.user_id] = r.last_assigned_ts;
  return m;
}

export function logResult(db, { ticketId, userId = "", userName = "", algorithm = "", result, reason = "" }, ts) {
  db.prepare("INSERT INTO assignments(ticket_id, user_id, user_name, algorithm, result, reason, ts) VALUES(?, ?, ?, ?, ?, ?, ?)")
    .run(String(ticketId), String(userId), userName, algorithm, result, reason, ts);
}
export function recentResults(db, limit = 50) {
  return db.prepare("SELECT * FROM assignments ORDER BY id DESC LIMIT ?").all(limit);
}
// Дедуп смотрит только на реальные исходы (assigned/queued): скипы не «обработка» —
// повторный вебхук после skipped_disabled должен пройти заново.
export function handledRecently(db, ticketId, sinceTs) {
  return !!db.prepare("SELECT 1 FROM assignments WHERE ticket_id = ? AND ts >= ? AND result IN ('assigned', 'queued') LIMIT 1").get(String(ticketId), sinceTs);
}

export function queuePush(db, ticketId, ts) {
  db.prepare("INSERT OR IGNORE INTO queue(ticket_id, enqueued_ts) VALUES(?, ?)").run(String(ticketId), ts);
}
export function queueList(db) {
  return db.prepare("SELECT * FROM queue ORDER BY id").all();
}
export function queueRemove(db, ticketId) {
  db.prepare("DELETE FROM queue WHERE ticket_id = ?").run(String(ticketId));
}
export function queueInc(db, ticketId) {
  db.prepare("UPDATE queue SET attempts = attempts + 1 WHERE ticket_id = ?").run(String(ticketId));
}
export function inQueue(db, ticketId) {
  return !!db.prepare("SELECT 1 FROM queue WHERE ticket_id = ?").get(String(ticketId));
}

export function logError(db, kind, message, ts) {
  db.prepare("INSERT INTO errors(ts, kind, message) VALUES(?, ?, ?)").run(ts, kind, String(message).slice(0, 500));
}
export function recentErrors(db, limit = 10) {
  return db.prepare("SELECT * FROM errors ORDER BY id DESC LIMIT ?").all(limit);
}
```

- [ ] **Step 5: Тесты зелёные**

Run: `cd backend && npm test`
Expected: PASS, все тесты db.

- [ ] **Step 6: Commit**

```bash
git add .gitignore backend/package.json backend/package-lock.json backend/.env.example backend/src/db.js backend/test/db.test.js
git commit -m "feat(backend): scaffold + SQLite schema and accessors"
```

---

### Task 2: picker.js — выбор кандидата

**Files:**
- Create: `backend/src/picker.js`
- Test: `backend/test/picker.test.js`

**Interfaces:**
- Consumes: `lastAssignedMap` из Task 1 (форма `{userId: ts}`).
- Produces:
  - `pickRoundRobin(candidates, lastMap) -> {id, name} | null` — `candidates: [{id, name}]`
  - `pickLeastLoaded(candidates, counts, lastMap) -> {id, name} | null` — `counts: {userId: n}`

- [ ] **Step 1: Failing-тест**

`backend/test/picker.test.js`:

```js
import { test } from "node:test";
import assert from "node:assert/strict";
import { pickRoundRobin, pickLeastLoaded } from "../src/picker.js";

const A = { id: "1", name: "Анна" }, B = { id: "2", name: "Борис" }, C = { id: "3", name: "Вера" };

test("round_robin: берёт самого давнего по last_assigned_ts", () => {
  assert.equal(pickRoundRobin([A, B, C], { 1: 300, 2: 100, 3: 200 }).id, "2");
});

test("round_robin: новичок без истории (ts=0) — первый в очереди", () => {
  assert.equal(pickRoundRobin([A, B], { 1: 300 }).id, "2");
});

test("round_robin: пустой список — null", () => {
  assert.equal(pickRoundRobin([], {}), null);
});

test("least_loaded: минимум тикетов в работе", () => {
  assert.equal(pickLeastLoaded([A, B, C], { 1: 5, 2: 2, 3: 9 }, {}).id, "2");
});

test("least_loaded: при равной нагрузке — тай-брейк по last_assigned_ts", () => {
  assert.equal(pickLeastLoaded([A, B], { 1: 3, 2: 3 }, { 1: 100, 2: 50 }).id, "2");
});

test("least_loaded: без записей о нагрузке считается 0", () => {
  assert.equal(pickLeastLoaded([A, B], { 1: 1 }, {}).id, "2");
});

test("детерминизм: полный тай — по id, стабильно", () => {
  assert.equal(pickRoundRobin([B, A], {}).id, "1");
  assert.equal(pickLeastLoaded([B, A], {}, {}).id, "1");
});
```

- [ ] **Step 2: Убедиться, что падает**

Run: `cd backend && npm test`
Expected: FAIL — `Cannot find module '../src/picker.js'`.

- [ ] **Step 3: Реализация**

`backend/src/picker.js`:

```js
// Оба алгоритма — чистые функции над списком онлайн-кандидатов.
// Финальный тай-брейк по id — чтобы выбор был детерминированным в тестах и в проде.

export function pickRoundRobin(candidates, lastMap) {
  if (!candidates.length) return null;
  return [...candidates].sort(
    (a, b) => (lastMap[a.id] || 0) - (lastMap[b.id] || 0) || String(a.id).localeCompare(String(b.id))
  )[0];
}

export function pickLeastLoaded(candidates, counts, lastMap) {
  if (!candidates.length) return null;
  return [...candidates].sort(
    (a, b) =>
      (counts[a.id] || 0) - (counts[b.id] || 0) ||
      (lastMap[a.id] || 0) - (lastMap[b.id] || 0) ||
      String(a.id).localeCompare(String(b.id))
  )[0];
}
```

- [ ] **Step 4: Тесты зелёные**

Run: `cd backend && npm test`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add backend/src/picker.js backend/test/picker.test.js
git commit -m "feat(backend): candidate picker — round_robin and least_loaded"
```

---

### Task 3: stats.js — счётчики входящих запросов

**Files:**
- Create: `backend/src/stats.js`
- Test: `backend/test/stats.test.js`

**Interfaces:**
- Produces:
  - `createStats(now?) -> {record(cat), snapshot() -> {totals, hour, day, startedTs}}`
  - `classifyRequest(method, path) -> 'webhook'|'panel'|'health'|'other'`
  - `renderStatsHtml(snap, hdeSnap) -> string` — `hdeSnap` это `hde.snapshot()` из Task 4

- [ ] **Step 1: Failing-тест**

`backend/test/stats.test.js`:

```js
import { test } from "node:test";
import assert from "node:assert/strict";
import { createStats, classifyRequest, renderStatsHtml } from "../src/stats.js";

test("classifyRequest: категории", () => {
  assert.equal(classifyRequest("POST", "/assign/webhook"), "webhook");
  assert.equal(classifyRequest("GET", "/panel/state"), "panel");
  assert.equal(classifyRequest("PATCH", "/panel/settings"), "panel");
  assert.equal(classifyRequest("GET", "/health"), "health");
  assert.equal(classifyRequest("GET", "/nope"), "other");
});

test("stats: totals и скользящие окна час/сутки", () => {
  let t = 1000;
  const s = createStats(() => t);
  s.record("webhook");
  t += 3700; // вылетает из часового окна
  s.record("webhook");
  s.record("panel");
  const snap = s.snapshot();
  assert.equal(snap.totals.webhook, 2);
  assert.equal(snap.hour.webhook, 1);
  assert.equal(snap.day.webhook, 2);
  assert.equal(snap.hour.panel, 1);
});

test("renderStatsHtml: отдаёт html с бюджетом HDE", () => {
  const s = createStats(() => 1000);
  const html = renderStatsHtml(s.snapshot(), {
    counters: { ticket: 1, staff: 2, load: 0, assign: 1, denied: 0 },
    minuteWindow: 0, dayCount: 4, cooldownUntil: 0, lastOkTs: 999, lastError: null,
    budget: { perMin: 30, perDay: 1000 },
  });
  assert.ok(html.includes("4"));
  assert.ok(html.toLowerCase().includes("<html") || html.includes("<table"));
});
```

- [ ] **Step 2: Убедиться, что падает**

Run: `cd backend && npm test`
Expected: FAIL — модуль не найден.

- [ ] **Step 3: Реализация**

`backend/src/stats.js`:

```js
// Счётчики входящих запросов к нашему бекенду + html-страница /stats.
// Тот же формат «за час/за сутки», каким доказывали HDE безопасность таймера.

export function createStats(now = () => Math.floor(Date.now() / 1000)) {
  const startedTs = now();
  const events = []; // {ts, cat}, храним сутки
  const totals = {};
  return {
    record(cat) {
      const ts = now();
      events.push({ ts, cat });
      totals[cat] = (totals[cat] || 0) + 1;
      while (events.length && events[0].ts <= ts - 86400) events.shift();
    },
    snapshot() {
      const ts = now();
      const hour = {}, day = {};
      for (const e of events) {
        if (e.ts > ts - 86400) day[e.cat] = (day[e.cat] || 0) + 1;
        if (e.ts > ts - 3600) hour[e.cat] = (hour[e.cat] || 0) + 1;
      }
      return { totals: { ...totals }, hour, day, startedTs };
    },
  };
}

export function classifyRequest(method, path) {
  if (path.startsWith("/assign/webhook")) return "webhook";
  if (path.startsWith("/panel")) return "panel";
  if (path === "/health") return "health";
  return "other";
}

export function renderStatsHtml(snap, hdeSnap) {
  const cats = [...new Set([...Object.keys(snap.totals), "webhook", "panel", "health"])].sort();
  const row = (c) => `<tr><td>${c}</td><td>${snap.hour[c] || 0}</td><td>${snap.day[c] || 0}</td><td>${snap.totals[c] || 0}</td></tr>`;
  const h = hdeSnap || {};
  const hc = h.counters || {};
  const err = h.lastError ? `${new Date(h.lastError.ts * 1000).toISOString()} [${h.lastError.kind}] ${h.lastError.message}` : "—";
  return `<!doctype html><html><head><meta charset="utf-8"><title>hde-assign stats</title>
<style>body{font:14px/1.5 system-ui;margin:2em}table{border-collapse:collapse}td,th{border:1px solid #ccc;padding:4px 10px}</style></head><body>
<h2>Входящие (наш бекенд)</h2>
<table><tr><th>категория</th><th>час</th><th>сутки</th><th>всего</th></tr>${cats.map(row).join("")}</table>
<h2>Исходящие в HDE API</h2>
<table>
<tr><th>ticket</th><th>staff</th><th>load</th><th>assign</th><th>отказано (бюджет)</th></tr>
<tr><td>${hc.ticket || 0}</td><td>${hc.staff || 0}</td><td>${hc.load || 0}</td><td>${hc.assign || 0}</td><td>${hc.denied || 0}</td></tr>
</table>
<p>за минуту: ${h.minuteWindow || 0} / ${h.budget ? h.budget.perMin : "?"} · за сутки: ${h.dayCount || 0} / ${h.budget ? h.budget.perDay : "?"}</p>
<p>cooldown до: ${h.cooldownUntil ? new Date(h.cooldownUntil * 1000).toISOString() : "нет"} · последний успешный вызов: ${h.lastOkTs ? new Date(h.lastOkTs * 1000).toISOString() : "не было"}</p>
<p>последняя ошибка HDE: ${err}</p>
<p>аптайм с: ${new Date(snap.startedTs * 1000).toISOString()}</p>
</body></html>`;
}
```

- [ ] **Step 4: Тесты зелёные**

Run: `cd backend && npm test`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add backend/src/stats.js backend/test/stats.test.js
git commit -m "feat(backend): request stats and /stats html"
```

---

### Task 4: hde.js — клиент HDE API с бюджетами

**Files:**
- Create: `backend/src/hde.js`
- Test: `backend/test/hde.test.js`

**Interfaces:**
- Consumes: `docs/spike-results.md` (Task 0) — если фактические endpoint'ы/поля отличаются, правятся ТОЛЬКО `parse*`-функции и пути в `call(...)`, сигнатуры ниже неизменны.
- Produces: `createHde(opts) -> hde`, где `hde`:
  - `getTicket(id) -> Promise<{id, ownerId: string|null}>`
  - `listSupportStaff() -> Promise<[{id, name, online: bool}]>`
  - `countInWork() -> Promise<{userId: n}>`
  - `assignTicket(ticketId, userId) -> Promise<void>`
  - `snapshot() -> {counters, minuteWindow, dayCount, cooldownUntil, lastOkTs, lastError, budget}`
  - Ошибки: `Error` с `e.code = 'budget' | 'cooldown' | 'http'`.

- [ ] **Step 1: Failing-тест**

`backend/test/hde.test.js`:

```js
import { test } from "node:test";
import assert from "node:assert/strict";
import { createHde } from "../src/hde.js";

function fakeFetch(responses) {
  const calls = [];
  const fn = async (url, opts = {}) => {
    calls.push({ url, opts });
    const r = responses.shift() || { status: 200, body: {} };
    return { ok: r.status < 400, status: r.status, json: async () => r.body };
  };
  fn.calls = calls;
  return fn;
}

const base = {
  baseUrl: "https://acc.example/api/v2",
  authUser: "a@b.c", authToken: "tok", departmentId: "1", inWorkStatuses: "open,waiting,on_hold",
};

test("getTicket: парсит владельца", async () => {
  const f = fakeFetch([{ status: 200, body: { data: { id: 42, owner: { id: 7 } } } }]);
  const hde = createHde({ ...base, fetchImpl: f, now: () => 1000 });
  assert.deepEqual(await hde.getTicket("42"), { id: "42", ownerId: "7" });
  assert.ok(f.calls[0].url.includes("/tickets/42"));
  assert.ok(f.calls[0].opts.headers.Authorization.startsWith("Basic "));
});

test("getTicket: без владельца ownerId=null", async () => {
  const f = fakeFetch([{ status: 200, body: { data: { id: 42, owner: null } } }]);
  const hde = createHde({ ...base, fetchImpl: f, now: () => 1000 });
  assert.equal((await hde.getTicket("42")).ownerId, null);
});

test("listSupportStaff: маппинг онлайн-статуса", async () => {
  const f = fakeFetch([{ status: 200, body: { data: [
    { id: 1, name: "Анна", status: "online" },
    { id: 2, name: "Борис", status: "offline" },
  ] } }]);
  const hde = createHde({ ...base, fetchImpl: f, now: () => 1000 });
  assert.deepEqual(await hde.listSupportStaff(), [
    { id: "1", name: "Анна", online: true },
    { id: "2", name: "Борис", online: false },
  ]);
});

test("countInWork: группирует по владельцу, ходит по страницам", async () => {
  const f = fakeFetch([
    { status: 200, body: { data: [{ owner: { id: 1 } }, { owner: { id: 1 } }, { owner: { id: 2 } }], pagination: { current_page: 1, total_pages: 2 } } },
    { status: 200, body: { data: [{ owner: { id: 2 } }, { owner: null }], pagination: { current_page: 2, total_pages: 2 } } },
  ]);
  const hde = createHde({ ...base, fetchImpl: f, now: () => 1000 });
  assert.deepEqual(await hde.countInWork(), { 1: 2, 2: 2 });
  assert.equal(f.calls.length, 2);
});

test("бюджет минуты: сверх perMin вызов не уходит, e.code=budget", async () => {
  const f = fakeFetch(Array.from({ length: 10 }, () => ({ status: 200, body: { data: {} } })));
  const hde = createHde({ ...base, fetchImpl: f, now: () => 1000, perMin: 2 });
  await hde.getTicket("1");
  await hde.getTicket("2");
  await assert.rejects(() => hde.getTicket("3"), (e) => e.code === "budget");
  assert.equal(f.calls.length, 2);
  assert.equal(hde.snapshot().counters.denied, 1);
});

test("бюджет минуты: окно скользит — через 60 сек можно снова", async () => {
  let t = 1000;
  const f = fakeFetch(Array.from({ length: 5 }, () => ({ status: 200, body: { data: {} } })));
  const hde = createHde({ ...base, fetchImpl: f, now: () => t, perMin: 1 });
  await hde.getTicket("1");
  t += 61;
  await hde.getTicket("2"); // не бросает
  assert.equal(f.calls.length, 2);
});

test("суточный бюджет: e.code=budget", async () => {
  const f = fakeFetch(Array.from({ length: 5 }, () => ({ status: 200, body: { data: {} } })));
  let t = 1000;
  const hde = createHde({ ...base, fetchImpl: f, now: () => { t += 100; return t; }, perDay: 2 });
  await hde.getTicket("1");
  await hde.getTicket("2");
  await assert.rejects(() => hde.getTicket("3"), (e) => e.code === "budget");
});

test("429 → cooldown 300 сек, потом отпускает", async () => {
  let t = 1000;
  const f = fakeFetch([
    { status: 429, body: {} },
    { status: 200, body: { data: {} } },
  ]);
  const hde = createHde({ ...base, fetchImpl: f, now: () => t });
  await assert.rejects(() => hde.getTicket("1"), (e) => e.code === "cooldown");
  await assert.rejects(() => hde.getTicket("1"), (e) => e.code === "budget"); // ещё в cooldown, fetch не вызван
  assert.equal(f.calls.length, 1);
  t += 301;
  await hde.getTicket("1");
  assert.equal(f.calls.length, 2);
});

test("HTTP 500 → e.code=http, lastError заполнен", async () => {
  const f = fakeFetch([{ status: 500, body: {} }]);
  const hde = createHde({ ...base, fetchImpl: f, now: () => 1000 });
  await assert.rejects(() => hde.getTicket("1"), (e) => e.code === "http" && e.status === 500);
  assert.equal(hde.snapshot().lastError.message, "HTTP 500");
});

test("assignTicket: PUT с owner_id", async () => {
  const f = fakeFetch([{ status: 200, body: { data: {} } }]);
  const hde = createHde({ ...base, fetchImpl: f, now: () => 1000 });
  await hde.assignTicket("42", "7");
  assert.equal(f.calls[0].opts.method, "PUT");
  assert.deepEqual(JSON.parse(f.calls[0].opts.body), { owner_id: 7 });
});
```

- [ ] **Step 2: Убедиться, что падает**

Run: `cd backend && npm test`
Expected: FAIL — модуль не найден.

- [ ] **Step 3: Реализация**

`backend/src/hde.js`:

```js
// Единственная точка исходящих вызовов HDE API. HDE уже блокировал систему за
// избыточные запросы — бюджеты здесь жёсткие: превышение = вызов НЕ уходит
// (e.code='budget'), вызывающий обязан положить тикет в очередь.
//
// Пути endpoint'ов и parse*-маппинги — единственное место, которое правится по
// результатам спайка (docs/spike-results.md). Сигнатуры методов не меняются.

const MAX_PAGES = 10; // страховка от бесконечной пагинации countInWork

export function createHde({
  fetchImpl = fetch, baseUrl, authUser, authToken, departmentId, inWorkStatuses,
  now = () => Math.floor(Date.now() / 1000),
  perMin = 30, perDay = 1000, cooldownSec = 300,
}) {
  const minuteCalls = []; // ts вызовов за последние 60 сек
  let dayStart = now(), dayCount = 0, cooldownUntil = 0, lastOkTs = 0, lastError = null;
  const counters = { ticket: 0, staff: 0, load: 0, assign: 0, denied: 0 };

  function budgetCheck() {
    const n = now();
    if (n < cooldownUntil) return `cooldown после 429 ещё ${cooldownUntil - n} сек`;
    if (n - dayStart >= 86400) { dayStart = n; dayCount = 0; }
    while (minuteCalls.length && minuteCalls[0] <= n - 60) minuteCalls.shift();
    if (minuteCalls.length >= perMin) return `превышен лимит ${perMin}/мин`;
    if (dayCount >= perDay) return `превышен лимит ${perDay}/сутки`;
    return null;
  }

  async function call(kind, path, opts = {}) {
    const denied = budgetCheck();
    if (denied) {
      counters.denied++;
      const e = new Error(denied); e.code = "budget"; throw e;
    }
    minuteCalls.push(now()); dayCount++; counters[kind]++;
    const res = await fetchImpl(baseUrl + path, {
      ...opts,
      headers: {
        Authorization: "Basic " + Buffer.from(`${authUser}:${authToken}`).toString("base64"),
        "Content-Type": "application/json",
        ...(opts.headers || {}),
      },
    });
    if (res.status === 429) {
      cooldownUntil = now() + cooldownSec;
      lastError = { ts: now(), kind, message: "429 Too Many Requests" };
      const e = new Error("429: пауза исходящих на cooldown"); e.code = "cooldown"; throw e;
    }
    if (!res.ok) {
      lastError = { ts: now(), kind, message: `HTTP ${res.status}` };
      const e = new Error(`HTTP ${res.status}`); e.code = "http"; e.status = res.status; throw e;
    }
    lastOkTs = now();
    return res.json();
  }

  return {
    async getTicket(id) {
      return parseTicket(await call("ticket", `/tickets/${encodeURIComponent(id)}/`));
    },
    async listSupportStaff() {
      return parseStaff(await call("staff", `/users/?department_id=${encodeURIComponent(departmentId)}`));
    },
    async countInWork() {
      const counts = {};
      for (let page = 1; page <= MAX_PAGES; page++) {
        const json = await call("load", `/tickets/?department_id=${encodeURIComponent(departmentId)}&statuses=${encodeURIComponent(inWorkStatuses)}&page=${page}`);
        mergeLoad(counts, json);
        const p = json.pagination || {};
        if (!p.total_pages || p.current_page >= p.total_pages) break;
      }
      return counts;
    },
    async assignTicket(ticketId, userId) {
      await call("assign", `/tickets/${encodeURIComponent(ticketId)}/`, {
        method: "PUT",
        body: JSON.stringify({ owner_id: Number(userId) }),
      });
    },
    snapshot() {
      return {
        counters: { ...counters },
        minuteWindow: minuteCalls.length, dayCount, cooldownUntil, lastOkTs, lastError,
        budget: { perMin, perDay },
      };
    },
  };
}

// --- parse*: маппинги ответов HDE, правятся по спайку в одном месте ---

export function parseTicket(json) {
  const d = json.data || json;
  const owner = d.owner || null;
  return { id: String(d.id), ownerId: owner && owner.id != null ? String(owner.id) : null };
}

export function parseStaff(json) {
  const list = Array.isArray(json.data) ? json.data : [];
  return list.map((u) => ({
    id: String(u.id),
    name: u.name || "",
    online: u.status === "online",
  }));
}

function mergeLoad(counts, json) {
  const list = Array.isArray(json.data) ? json.data : [];
  for (const t of list) {
    const owner = t.owner || null;
    if (owner && owner.id != null) {
      const id = String(owner.id);
      counts[id] = (counts[id] || 0) + 1;
    }
  }
}
```

- [ ] **Step 4: Сверить с результатами спайка**

Открыть `docs/spike-results.md`. Если фактические пути/поля отличаются (например статус кодируется числом, владелец в `owner_id`, пагинация иная) — поправить пути в `call(...)` и `parse*`-функции + соответствующие фикстуры тестов. Сигнатуры методов не менять.

Особый случай из спеки: если состав департамента и онлайн-статусы отдаются ДВУМЯ разными вызовами — добавить в `listSupportStaff` кэш состава на 10 минут (поле `rosterCache = {ts, list}` внутри `createHde`; статусы запрашивать свежими на каждый вызов). Если одним вызовом (как предположено выше) — кэш не нужен, не добавлять.

- [ ] **Step 5: Тесты зелёные**

Run: `cd backend && npm test`
Expected: PASS.

- [ ] **Step 6: Commit**

```bash
git add backend/src/hde.js backend/test/hde.test.js
git commit -m "feat(backend): HDE API client with request budgets and cooldown"
```

---

### Task 5: engine.js — обработка задач и очередь

**Files:**
- Create: `backend/src/engine.js`
- Test: `backend/test/engine.test.js`

**Interfaces:**
- Consumes: все accessor'ы Task 1; `pickRoundRobin`/`pickLeastLoaded` Task 2; `hde` Task 4 (в тестах — мок с теми же сигнатурами).
- Produces: `createEngine({db, hde, now?, dedupSec?, maxAttempts?, retries?, baseIntervalMs?, maxIntervalMs?, setTimeoutImpl?, clearTimeoutImpl?}) -> engine`:
  - `engine.submit(ticketId) -> taskId` — persist-first: задача в SQLite синхронно, обработка асинхронно
  - `engine.recover()` — подхват pending-задач и очереди после рестарта
  - `engine.runQueueNow() -> Promise` — принудительный проход очереди (для тестов)
  - `engine.idle() -> Promise` — дождаться конца цепочки обработки (для тестов)
  - `engine.queueIntervalMs() -> number` — текущий интервал backoff (для панели)

- [ ] **Step 1: Failing-тест**

`backend/test/engine.test.js`:

```js
import { test } from "node:test";
import assert from "node:assert/strict";
import { openDb, setSetting, queueList, queuePush, recentResults, pendingTasks, addTask, lastAssignedMap, inQueue } from "../src/db.js";
import { createEngine } from "../src/engine.js";

// Мок hde: программируемые ответы, счётчик вызовов.
function mockHde({ ticketOwner = null, staff = [], counts = {}, assignError = null } = {}) {
  const calls = { getTicket: 0, listSupportStaff: 0, countInWork: 0, assignTicket: [] };
  return {
    calls,
    async getTicket(id) { calls.getTicket++; return { id: String(id), ownerId: typeof ticketOwner === "function" ? ticketOwner(id) : ticketOwner }; },
    async listSupportStaff() { calls.listSupportStaff++; return staff; },
    async countInWork() { calls.countInWork++; return counts; },
    async assignTicket(tid, uid) {
      if (assignError) { const e = new Error(assignError.msg); e.code = assignError.code; throw e; }
      calls.assignTicket.push([String(tid), String(uid)]);
    },
    snapshot() { return { counters: {}, minuteWindow: 0, dayCount: 0, cooldownUntil: 0, lastOkTs: 0, lastError: null, budget: { perMin: 30, perDay: 1000 } }; },
  };
}

const ONLINE = [{ id: "1", name: "Анна", online: true }, { id: "2", name: "Борис", online: true }];
function makeEngine(db, hde, extra = {}) {
  return createEngine({ db, hde, now: () => 1000, setTimeoutImpl: () => 0, clearTimeoutImpl: () => {}, ...extra });
}

test("submit: persist-first — задача в БД синхронно, до начала обработки", async () => {
  const db = openDb(":memory:");
  const e = makeEngine(db, mockHde({ staff: ONLINE }));
  e.submit("42");
  assert.equal(pendingTasks(db).length, 1); // записана до асинхронной обработки
  await e.idle();
  assert.equal(pendingTasks(db).length, 0); // после обработки закрыта
});

test("назначение: round_robin выбирает самого давнего и зовёт assignTicket", async () => {
  const db = openDb(":memory:");
  const hde = mockHde({ staff: ONLINE });
  const e = makeEngine(db, hde);
  e.submit("42");
  await e.idle();
  assert.deepEqual(hde.calls.assignTicket, [["42", "1"]]);
  const r = recentResults(db, 1)[0];
  assert.equal(r.result, "assigned");
  assert.equal(r.user_id, "1");
  assert.equal(lastAssignedMap(db)["1"], 1000);
});

test("least_loaded: берёт наименее нагруженного", async () => {
  const db = openDb(":memory:");
  setSetting(db, "algorithm", "least_loaded");
  const hde = mockHde({ staff: ONLINE, counts: { 1: 5, 2: 1 } });
  const e = makeEngine(db, hde);
  e.submit("42");
  await e.idle();
  assert.deepEqual(hde.calls.assignTicket, [["42", "2"]]);
  assert.equal(hde.calls.countInWork, 1);
});

test("skipped_has_owner: исполнитель уже стоит", async () => {
  const db = openDb(":memory:");
  const hde = mockHde({ ticketOwner: "9", staff: ONLINE });
  const e = makeEngine(db, hde);
  e.submit("42");
  await e.idle();
  assert.equal(hde.calls.assignTicket.length, 0);
  assert.equal(recentResults(db, 1)[0].result, "skipped_has_owner");
});

test("skipped_disabled: распределение выключено, HDE не дёргаем", async () => {
  const db = openDb(":memory:");
  setSetting(db, "enabled", "0");
  const hde = mockHde({ staff: ONLINE });
  const e = makeEngine(db, hde);
  e.submit("42");
  await e.idle();
  assert.equal(hde.calls.getTicket, 0);
  assert.equal(recentResults(db, 1)[0].result, "skipped_disabled");
});

test("skipped_duplicate: повтор в дедуп-окне", async () => {
  const db = openDb(":memory:");
  const hde = mockHde({ staff: ONLINE });
  const e = makeEngine(db, hde);
  e.submit("42");
  await e.idle();
  e.submit("42");
  await e.idle();
  assert.equal(hde.calls.assignTicket.length, 1);
  assert.equal(recentResults(db, 1)[0].result, "skipped_duplicate");
});

test("никого в сети → queued", async () => {
  const db = openDb(":memory:");
  const hde = mockHde({ staff: [{ id: "1", name: "Анна", online: false }] });
  const e = makeEngine(db, hde);
  e.submit("42");
  await e.idle();
  assert.equal(recentResults(db, 1)[0].result, "queued");
  assert.ok(inQueue(db, "42"));
});

test("ошибка HDE при обработке → тикет в очередь, ошибка в журнале", async () => {
  const db = openDb(":memory:");
  const hde = mockHde({ staff: ONLINE, assignError: { code: "http", msg: "HTTP 500" } });
  const e = makeEngine(db, hde, { retries: 1 });
  e.submit("42");
  await e.idle();
  assert.ok(inQueue(db, "42"));
  assert.equal(recentResults(db, 1)[0].result, "queued");
});

test("очередь: батчинг — один listSupportStaff на проход, все тикеты назначаются", async () => {
  const db = openDb(":memory:");
  queuePush(db, "10", 900);
  queuePush(db, "11", 901);
  const hde = mockHde({ staff: ONLINE });
  const e = makeEngine(db, hde);
  await e.runQueueNow();
  assert.equal(hde.calls.listSupportStaff, 1);
  assert.equal(hde.calls.assignTicket.length, 2);
  // ротация внутри прохода: второй тикет — другому сотруднику
  assert.notEqual(hde.calls.assignTicket[0][1], hde.calls.assignTicket[1][1]);
  assert.equal(queueList(db).length, 0);
});

test("очередь: тикет взяли вручную за время ожидания → skipped_has_owner, из очереди убран", async () => {
  const db = openDb(":memory:");
  queuePush(db, "10", 900);
  const hde = mockHde({ ticketOwner: "9", staff: ONLINE });
  const e = makeEngine(db, hde);
  await e.runQueueNow();
  assert.equal(queueList(db).length, 0);
  assert.equal(hde.calls.assignTicket.length, 0);
});

test("очередь: attempts > 5 → failed, из очереди убран", async () => {
  const db = openDb(":memory:");
  queuePush(db, "10", 900);
  db.prepare("UPDATE queue SET attempts = 5 WHERE ticket_id = '10'").run();
  const hde = mockHde({ staff: ONLINE, assignError: { code: "http", msg: "HTTP 500" } });
  const e = makeEngine(db, hde, { retries: 1 });
  await e.runQueueNow();
  assert.equal(queueList(db).length, 0);
  const r = recentResults(db, 1)[0];
  assert.equal(r.result, "failed");
  assert.ok(r.reason.includes("HTTP 500"));
});

test("backoff: интервал удваивается до потолка, сбрасывается при назначении", async () => {
  const db = openDb(":memory:");
  queuePush(db, "10", 900);
  const offline = [{ id: "1", name: "Анна", online: false }];
  const hde = mockHde({ staff: offline });
  const e = makeEngine(db, hde, { baseIntervalMs: 120000, maxIntervalMs: 900000 });
  await e.runQueueNow();
  assert.equal(e.queueIntervalMs(), 240000);
  await e.runQueueNow();
  await e.runQueueNow();
  await e.runQueueNow();
  assert.equal(e.queueIntervalMs(), 900000); // потолок
  hde.listSupportStaff = async () => { hde.calls.listSupportStaff++; return ONLINE; };
  await e.runQueueNow();
  assert.equal(e.queueIntervalMs(), 120000); // сброс после успеха
});

test("recover: pending-задачи обрабатываются после «рестарта»", async () => {
  const db = openDb(":memory:");
  addTask(db, "42", 900); // осталась с прошлой жизни процесса
  const hde = mockHde({ staff: ONLINE });
  const e = makeEngine(db, hde);
  e.recover();
  await e.idle();
  assert.equal(pendingTasks(db).length, 0);
  assert.equal(recentResults(db, 1)[0].result, "assigned");
});
```

- [ ] **Step 2: Убедиться, что падает**

Run: `cd backend && npm test`
Expected: FAIL — модуль не найден.

- [ ] **Step 3: Реализация**

`backend/src/engine.js`:

```js
import {
  getSetting, addTask, pendingTasks, finishTask, touchOperator, lastAssignedMap,
  logResult, handledRecently, queuePush, queueList, queueRemove, queueInc, inQueue, logError,
} from "./db.js";
import { pickRoundRobin, pickLeastLoaded } from "./picker.js";

// Вся обработка — последовательная цепочка promise'ов: одновременные вебхуки не
// гоняются за одним кандидатом. Persist-first: submit пишет задачу в SQLite синхронно
// и только потом ставит её в цепочку — падение процесса не теряет тикет (recover()).
export function createEngine({
  db, hde, now = () => Math.floor(Date.now() / 1000),
  dedupSec = 600, maxAttempts = 5, retries = 3,
  baseIntervalMs = 120000, maxIntervalMs = 900000,
  setTimeoutImpl = setTimeout, clearTimeoutImpl = clearTimeout,
}) {
  let chain = Promise.resolve();
  let queueTimer = null;
  let intervalMs = baseIntervalMs;

  function submit(ticketId) {
    const taskId = addTask(db, ticketId, now());
    chain = chain.then(() => processTask(taskId, ticketId)).catch(() => {});
    return taskId;
  }

  async function processTask(taskId, ticketId) {
    try {
      if (inQueue(db, ticketId) || handledRecently(db, ticketId, now() - dedupSec)) {
        logResult(db, { ticketId, result: "skipped_duplicate", reason: "уже в очереди или обработан недавно" }, now());
      } else if (getSetting(db, "enabled", "1") !== "1") {
        logResult(db, { ticketId, result: "skipped_disabled", reason: "распределение выключено" }, now());
      } else {
        await tryAssign(ticketId, { fromQueue: false });
      }
    } catch (e) {
      // Любой сбой (HDE недоступен, бюджет, cooldown) → тикет в очередь, не теряем.
      logError(db, "task", `#${ticketId}: ${e.message}`, now());
      queuePush(db, ticketId, now());
      logResult(db, { ticketId, result: "queued", reason: e.message }, now());
      scheduleQueue();
    } finally {
      finishTask(db, taskId);
    }
  }

  // Общий путь вебхука и очереди. ctx.staff/ctx.counts переиспользуются в батче очереди.
  // Возвращает {status: 'assigned'|'skipped_has_owner'|'no_candidates', picked?}.
  async function tryAssign(ticketId, ctx) {
    const ticket = await hde.getTicket(ticketId);
    if (ticket.ownerId) {
      logResult(db, { ticketId, result: "skipped_has_owner", reason: `исполнитель уже назначен (id ${ticket.ownerId})` }, now());
      queueRemove(db, ticketId);
      return { status: "skipped_has_owner" };
    }
    const staff = ctx.staff || (await hde.listSupportStaff());
    const online = staff.filter((s) => s.online);
    if (!online.length) {
      if (!ctx.fromQueue) {
        queuePush(db, ticketId, now());
        logResult(db, { ticketId, result: "queued", reason: "никого «В сети» в отделе поддержки" }, now());
        scheduleQueue();
      }
      return { status: "no_candidates" };
    }
    const algorithm = getSetting(db, "algorithm", "round_robin");
    const lastMap = lastAssignedMap(db);
    let picked;
    if (algorithm === "least_loaded") {
      const counts = ctx.counts || (await hde.countInWork());
      picked = pickLeastLoaded(online, counts, lastMap);
    } else {
      picked = pickRoundRobin(online, lastMap);
    }
    await assignWithRetry(ticketId, picked.id);
    touchOperator(db, picked.id, picked.name, now());
    logResult(db, { ticketId, userId: picked.id, userName: picked.name, algorithm, result: "assigned" }, now());
    queueRemove(db, ticketId);
    return { status: "assigned", picked };
  }

  async function assignWithRetry(ticketId, userId) {
    let lastErr;
    for (let i = 0; i < retries; i++) {
      try {
        await hde.assignTicket(ticketId, userId);
        return;
      } catch (e) {
        lastErr = e;
        if (e.code === "budget" || e.code === "cooldown") throw e; // ретраить бессмысленно — бюджет не откроется мгновенно
        if (i < retries - 1) await new Promise((r) => setTimeoutImpl(r, 1000 * (i + 1)));
      }
    }
    throw lastErr;
  }

  function scheduleQueue() {
    if (queueTimer !== null || !queueList(db).length) return;
    queueTimer = setTimeoutImpl(() => { queueTimer = null; runQueue().catch(() => {}); }, intervalMs);
  }

  // Один проход очереди: один запрос сотрудников (+один запрос нагрузки для
  // least_loaded) — назначаем все возможные тикеты FIFO за этот набор данных.
  async function runQueue() {
    let assignedAny = false;
    try {
      const items = queueList(db);
      if (!items.length) return;
      const staff = await hde.listSupportStaff();
      const online = staff.filter((s) => s.online);
      if (online.length) {
        const algorithm = getSetting(db, "algorithm", "round_robin");
        const counts = algorithm === "least_loaded" ? await hde.countInWork() : null;
        for (const item of items) {
          try {
            const r = await tryAssign(item.ticket_id, { fromQueue: true, staff, counts });
            if (r.status === "assigned") {
              assignedAny = true;
              if (counts) counts[r.picked.id] = (counts[r.picked.id] || 0) + 1; // батч остаётся честным
            }
            if (r.status === "no_candidates") break;
          } catch (e) {
            queueInc(db, item.ticket_id);
            logError(db, "queue", `#${item.ticket_id}: ${e.message}`, now());
            if (item.attempts + 1 > maxAttempts) {
              queueRemove(db, item.ticket_id);
              logResult(db, { ticketId: item.ticket_id, result: "failed", reason: `${e.message} (попыток: ${item.attempts + 1})` }, now());
            }
            if (e.code === "budget" || e.code === "cooldown") break; // бюджета нет — дальше в проходе делать нечего
          }
        }
      }
    } catch (e) {
      logError(db, "queue", e.message, now());
    }
    intervalMs = assignedAny ? baseIntervalMs : Math.min(intervalMs * 2, maxIntervalMs);
    scheduleQueue();
  }

  function recover() {
    for (const t of pendingTasks(db)) {
      chain = chain.then(() => processTask(t.id, t.ticket_id)).catch(() => {});
    }
    scheduleQueue();
  }

  return {
    submit,
    recover,
    runQueueNow: () => { if (queueTimer !== null) { clearTimeoutImpl(queueTimer); queueTimer = null; } return runQueue(); },
    idle: () => chain,
    queueIntervalMs: () => intervalMs,
  };
}
```

- [ ] **Step 4: Тесты зелёные**

Run: `cd backend && npm test`
Expected: PASS все, включая engine.

- [ ] **Step 5: Commit**

```bash
git add backend/src/engine.js backend/test/engine.test.js
git commit -m "feat(backend): assignment engine — sequential tasks, queue with backoff"
```

---

### Task 6: app.js — HTTP-слой

**Files:**
- Create: `backend/src/app.js`
- Test: `backend/test/app.test.js`

**Interfaces:**
- Consumes: `engine.submit/queueIntervalMs`, `hde.snapshot()`, db-accessor'ы, `createStats/classifyRequest/renderStatsHtml`.
- Produces: `createApp({db, engine, hde, secret, hdeOrigin, now?, stats?}) -> express app`:
  - `POST /assign/webhook?key=SECRET` (или `key`/`ticket_id` в теле) → `{ok: true}` после persist
  - `GET /health` → `{ok: true, now}` без авторизации
  - `GET /stats?key=SECRET` (или `X-Plugin-Secret`) → html; `?format=json` → `{stats, hde}`
  - `GET /panel/state` (X-Plugin-Secret) → `{now, badge, settings, problems, queue, journal}`
  - `PATCH /panel/settings` (X-Plugin-Secret) → `{algorithm?, enabled?}` → `{ok, settings}`

- [ ] **Step 1: Failing-тест**

`backend/test/app.test.js`:

```js
import { test } from "node:test";
import assert from "node:assert/strict";
import request from "supertest";
import { openDb, queuePush, logResult, pendingTasks } from "../src/db.js";
import { createApp } from "../src/app.js";

const SECRET = "s3cret";

function stubEngine() {
  const submitted = [];
  return { submitted, submit: (t) => { submitted.push(t); return 1; }, queueIntervalMs: () => 120000 };
}
function stubHde(over = {}) {
  return { snapshot: () => ({ counters: { ticket: 0, staff: 0, load: 0, assign: 0, denied: 0 }, minuteWindow: 0, dayCount: 0, cooldownUntil: 0, lastOkTs: 0, lastError: null, budget: { perMin: 30, perDay: 1000 }, ...over }) };
}
function makeApp(db, engine = stubEngine(), hde = stubHde()) {
  return createApp({ db, engine, hde, secret: SECRET, hdeOrigin: "https://acc.example", now: () => 1000 });
}

test("webhook: без секрета 401, engine не тронут", async () => {
  const db = openDb(":memory:");
  const engine = stubEngine();
  await request(makeApp(db, engine)).post("/assign/webhook").send({ ticket_id: "42" }).expect(401);
  assert.equal(engine.submitted.length, 0);
});

test("webhook: секрет в query, ticket_id в теле → submit", async () => {
  const db = openDb(":memory:");
  const engine = stubEngine();
  await request(makeApp(db, engine)).post(`/assign/webhook?key=${SECRET}`).send({ ticket_id: "42" }).expect(200);
  assert.deepEqual(engine.submitted, ["42"]);
});

test("webhook: form-urlencoded с key и id в теле", async () => {
  const db = openDb(":memory:");
  const engine = stubEngine();
  await request(makeApp(db, engine)).post("/assign/webhook").type("form").send(`key=${SECRET}&ticket_id=77`).expect(200);
  assert.deepEqual(engine.submitted, ["77"]);
});

test("webhook: без ticket_id → 400", async () => {
  const db = openDb(":memory:");
  await request(makeApp(db)).post(`/assign/webhook?key=${SECRET}`).send({}).expect(400);
});

test("health: без авторизации, ok:true", async () => {
  const db = openDb(":memory:");
  const res = await request(makeApp(db)).get("/health").expect(200);
  assert.equal(res.body.ok, true);
});

test("panel/state: 401 без секрета; с секретом отдаёт состояние и бейдж ok", async () => {
  const db = openDb(":memory:");
  await request(makeApp(db)).get("/panel/state").expect(401);
  const res = await request(makeApp(db)).get("/panel/state").set("X-Plugin-Secret", SECRET).expect(200);
  assert.equal(res.body.badge, "ok");
  assert.equal(res.body.settings.algorithm, "round_robin");
  assert.equal(res.body.settings.enabled, true);
  assert.deepEqual(res.body.queue, []);
});

test("panel/state: очередь непуста → badge warn", async () => {
  const db = openDb(":memory:");
  queuePush(db, "42", 900);
  const res = await request(makeApp(db)).get("/panel/state").set("X-Plugin-Secret", SECRET).expect(200);
  assert.equal(res.body.badge, "warn");
  assert.equal(res.body.queue.length, 1);
});

test("panel/state: failed в журнале → badge error, попадает в problems", async () => {
  const db = openDb(":memory:");
  logResult(db, { ticketId: "42", result: "failed", reason: "HTTP 500 (попыток: 6)" }, 990);
  const res = await request(makeApp(db)).get("/panel/state").set("X-Plugin-Secret", SECRET).expect(200);
  assert.equal(res.body.badge, "error");
  assert.equal(res.body.problems.failed[0].ticket_id, "42");
});

test("panel/settings: смена алгоритма и enabled, мусор отклоняется", async () => {
  const db = openDb(":memory:");
  const app = makeApp(db);
  const res = await request(app).patch("/panel/settings").set("X-Plugin-Secret", SECRET)
    .send({ algorithm: "least_loaded", enabled: false }).expect(200);
  assert.equal(res.body.settings.algorithm, "least_loaded");
  assert.equal(res.body.settings.enabled, false);
  await request(app).patch("/panel/settings").set("X-Plugin-Secret", SECRET)
    .send({ algorithm: "bogus" }).expect(400);
});

test("stats: авторизация ключом, json-формат содержит hde-бюджет", async () => {
  const db = openDb(":memory:");
  const app = makeApp(db);
  await request(app).get("/stats").expect(401);
  const res = await request(app).get(`/stats?key=${SECRET}&format=json`).expect(200);
  assert.equal(res.body.hde.budget.perMin, 30);
});
```

- [ ] **Step 2: Убедиться, что падает**

Run: `cd backend && npm test`
Expected: FAIL — модуль не найден.

- [ ] **Step 3: Реализация**

`backend/src/app.js`:

```js
import express from "express";
import cors from "cors";
import {
  getSetting, setSetting, queueList, recentResults, recentErrors,
} from "./db.js";
import { createStats, classifyRequest, renderStatsHtml } from "./stats.js";

export function createApp({ db, engine, hde, secret, hdeOrigin, now = () => Math.floor(Date.now() / 1000), stats = createStats() }) {
  const app = express();

  app.use(cors({
    origin: hdeOrigin,
    allowedHeaders: ["Content-Type", "X-Plugin-Secret"],
    methods: ["GET", "POST", "PATCH", "OPTIONS"],
  }));

  app.use((req, res, next) => {
    if (req.method !== "OPTIONS" && req.path !== "/stats") stats.record(classifyRequest(req.method, req.path));
    next();
  });

  // Health без авторизации — для внешнего uptime-мониторинга.
  app.get("/health", (req, res) => {
    try {
      db.prepare("SELECT 1").get();
      res.json({ ok: true, now: now() });
    } catch {
      res.status(500).json({ ok: false });
    }
  });

  app.get("/stats", (req, res) => {
    const ok = (req.query.key || "") === secret || req.get("X-Plugin-Secret") === secret;
    if (!ok) return res.status(401).json({ error: "unauthorized" });
    const snap = stats.snapshot();
    const hdeSnap = hde.snapshot();
    if (req.query.format === "json") return res.json({ now: now(), stats: snap, hde: hdeSnap });
    res.type("html").send(renderStatsHtml(snap, hdeSnap));
  });

  app.use(express.json());
  app.use(express.urlencoded({ extended: true })); // HDE-вебхук может слать form-urlencoded

  // Вебхук эскалации. До auth-middleware: HDE-вебхук свой заголовок не шлёт → секрет в key.
  // Persist-first: engine.submit пишет задачу в SQLite синхронно, 200 уходит после записи.
  app.post("/assign/webhook", (req, res) => {
    const b = req.body || {};
    if ((req.query.key || b.key) !== secret) return res.status(401).json({ error: "unauthorized" });
    const ticketId = String(b.ticket_id || b.ticketId || b.id || req.query.ticket_id || "").trim();
    if (!ticketId) return res.status(400).json({ error: "ticket_id required" });
    engine.submit(ticketId);
    res.json({ now: now(), ok: true });
  });

  app.use((req, res, next) => {
    if (req.get("X-Plugin-Secret") !== secret) return res.status(401).json({ error: "unauthorized" });
    next();
  });

  app.get("/panel/state", (req, res) => {
    const hdeSnap = hde.snapshot();
    const queue = queueList(db);
    const journal = recentResults(db, 50);
    const failed = journal.filter((r) => r.result === "failed");
    // Бейдж агрегирует здоровье: error > warn > ok.
    let badge = "ok";
    if (queue.length || hdeSnap.cooldownUntil > now() || hdeSnap.dayCount >= hdeSnap.budget.perDay * 0.9) badge = "warn";
    if (failed.length || (hdeSnap.lastError && hdeSnap.lastError.ts > now() - 3600)) badge = "error";
    res.json({
      now: now(),
      badge,
      settings: {
        algorithm: getSetting(db, "algorithm", "round_robin"),
        enabled: getSetting(db, "enabled", "1") === "1",
      },
      problems: {
        failed,
        lastError: hdeSnap.lastError,
        recentErrors: recentErrors(db, 10),
        budget: { minuteWindow: hdeSnap.minuteWindow, dayCount: hdeSnap.dayCount, ...hdeSnap.budget },
        cooldownUntil: hdeSnap.cooldownUntil,
        lastOkTs: hdeSnap.lastOkTs,
        oldestQueuedTs: queue.length ? queue[0].enqueued_ts : null,
        queueIntervalMs: engine.queueIntervalMs(),
      },
      queue,
      journal,
    });
  });

  app.patch("/panel/settings", (req, res) => {
    const { algorithm, enabled } = req.body || {};
    if (algorithm !== undefined) {
      if (algorithm !== "round_robin" && algorithm !== "least_loaded") return res.status(400).json({ error: "invalid algorithm" });
      setSetting(db, "algorithm", algorithm);
    }
    if (enabled !== undefined) setSetting(db, "enabled", enabled ? "1" : "0");
    res.json({
      now: now(),
      ok: true,
      settings: {
        algorithm: getSetting(db, "algorithm", "round_robin"),
        enabled: getSetting(db, "enabled", "1") === "1",
      },
    });
  });

  return app;
}
```

- [ ] **Step 4: Тесты зелёные**

Run: `cd backend && npm test`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add backend/src/app.js backend/test/app.test.js
git commit -m "feat(backend): HTTP layer — webhook, panel, health, stats"
```

---

### Task 7: server.js + деплой

**Files:**
- Create: `backend/src/server.js`, `deploy/hde-assign.service`, `deploy/nginx-assign.conf`, `README.md`

**Interfaces:**
- Consumes: `openDb` (Task 1), `createHde` (Task 4), `createEngine` (Task 5), `createApp` (Task 6), `createStats` (Task 3).
- Produces: рабочий процесс на VPS; путь плагина за nginx: `https://hde-bot.duckdns.org:8443/assign/*`.

- [ ] **Step 1: server.js**

`backend/src/server.js`:

```js
import "dotenv/config";
import { openDb } from "./db.js";
import { createHde } from "./hde.js";
import { createEngine } from "./engine.js";
import { createApp } from "./app.js";
import { createStats } from "./stats.js";

const REQUIRED = ["PLUGIN_SECRET", "HDE_ORIGIN", "HDE_BASE_URL", "HDE_AUTH_USER", "HDE_AUTH_TOKEN", "HDE_DEPARTMENT_ID", "HDE_IN_WORK_STATUSES"];
const missing = REQUIRED.filter((k) => !process.env[k]);
if (missing.length) {
  console.error(`FATAL: не заданы ${missing.join(", ")} (см. .env.example)`);
  process.exit(1);
}

const db = openDb(process.env.DB_PATH || "./assign.db");
const stats = createStats();
const hde = createHde({
  baseUrl: process.env.HDE_BASE_URL,
  authUser: process.env.HDE_AUTH_USER,
  authToken: process.env.HDE_AUTH_TOKEN,
  departmentId: process.env.HDE_DEPARTMENT_ID,
  inWorkStatuses: process.env.HDE_IN_WORK_STATUSES,
});
const engine = createEngine({ db, hde });
const app = createApp({ db, engine, hde, secret: process.env.PLUGIN_SECRET, hdeOrigin: process.env.HDE_ORIGIN, stats });

// Отказоустойчивость: подхватываем задачи и очередь, пережившие рестарт.
engine.recover();

const port = Number(process.env.PORT || 3001);
app.listen(port, () => console.log(`HDE assign backend on :${port}`));
```

- [ ] **Step 2: Ручная проверка запуска**

```bash
cd backend && cp .env.example .env  # заполнить реальными значениями из спайка
npm start
```

Expected: `HDE assign backend on :3001`. Проверка: `curl -s localhost:3001/health` → `{"ok":true,...}`; `curl -s "localhost:3001/stats?key=<секрет>"` → html.

- [ ] **Step 3: Деплой-файлы**

`deploy/hde-assign.service`:

```ini
[Unit]
Description=HDE assign plugin backend
After=network.target

[Service]
Type=simple
WorkingDirectory=/opt/hde-assign/backend
ExecStart=/usr/bin/node --experimental-sqlite src/server.js
Restart=always
RestartSec=3
EnvironmentFile=/opt/hde-assign/backend/.env

[Install]
WantedBy=multi-user.target
```

`deploy/nginx-assign.conf` (location-блок в существующий server 8443; сверить с фактическим конфигом таймера на VPS — паттерн `/timer`):

```nginx
    location /assign/ {
        proxy_pass http://127.0.0.1:3001/;
        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
    }
```

- [ ] **Step 4: README**

`README.md` — краткий: назначение плагина, схема (вебхук → бекенд → HDE API), таблица endpoint'ов, переменные `.env`, команды деплоя:

```bash
# на VPS
sudo mkdir -p /opt/hde-assign && sudo chown $USER /opt/hde-assign
rsync -a --exclude node_modules --exclude .env backend/ <vps>:/opt/hde-assign/backend/
ssh <vps> "cd /opt/hde-assign/backend && npm install --omit=dev"
scp deploy/hde-assign.service <vps>:/tmp/ && ssh <vps> "sudo mv /tmp/hde-assign.service /etc/systemd/system/ && sudo systemctl daemon-reload && sudo systemctl enable --now hde-assign"
# nginx: добавить location из deploy/nginx-assign.conf, sudo nginx -t && sudo systemctl reload nginx
```

Плюс раздел «Диспетчер HDE»: правило «поле НЕ ОК = Назначение на исполнителя → вебхук `https://hde-bot.duckdns.org:8443/assign/webhook?key=<PLUGIN_SECRET>`».

- [ ] **Step 5: Тесты всё ещё зелёные + commit**

Run: `cd backend && npm test`
Expected: PASS.

```bash
git add backend/src/server.js deploy/ README.md
git commit -m "feat: server wiring, systemd unit, nginx location, README"
```

---

### Task 8: Мини-панель (HDE-плагин)

**Files:**
- Create: `panel/plugin.html`

**Interfaces:**
- Consumes: `GET /panel/state`, `PATCH /panel/settings` (Task 6) через `HDE.request` (серверный прокси HDE — секрет остаётся на сервере HDE, паттерн таймера).
- Produces: HTML-плагин для вставки в админку HDE. Переменные плагина: server `PLUGIN_SECRET`, client `API_BASE` (= `https://hde-bot.duckdns.org:8443/assign`), client `AUTH_ID` (опц.).

- [ ] **Step 1: plugin.html**

`panel/plugin.html`:

```html
<!-- Плагин «Распределение тикетов» для админки HDE.
     Переменные плагина:
       server  PLUGIN_SECRET = секрет бекенда
       client  API_BASE      = https://hde-bot.duckdns.org:8443/assign
       (опц.)  client AUTH_ID = id записи "Доступы для авторизации" -->
<div id="asg-root" style="font:13px/1.5 system-ui;max-width:860px">
  <div style="display:flex;align-items:center;gap:10px;margin-bottom:10px">
    <span id="asg-badge" style="font-size:18px">⚪</span>
    <b>Распределение тикетов</b>
    <button id="asg-refresh" title="Обновить">⟳</button>
    <span id="asg-updated" style="color:#888"></span>
  </div>
  <div style="margin-bottom:10px">
    Режим:
    <label><input type="radio" name="asg-alg" value="round_robin"> Вариант 1 — очередь</label>
    <label style="margin-left:10px"><input type="radio" name="asg-alg" value="least_loaded"> Вариант 2 — справедливость</label>
    <label style="margin-left:20px"><input type="checkbox" id="asg-enabled"> Распределение включено</label>
  </div>
  <div id="asg-problems" style="display:none;border:1px solid #e0a0a0;background:#fff5f5;padding:8px;margin-bottom:10px"></div>
  <div id="asg-queue" style="margin-bottom:10px"></div>
  <table id="asg-journal" style="border-collapse:collapse;width:100%">
    <thead><tr>
      <th style="border:1px solid #ddd;padding:3px 8px">Время</th>
      <th style="border:1px solid #ddd;padding:3px 8px">Тикет</th>
      <th style="border:1px solid #ddd;padding:3px 8px">Кому</th>
      <th style="border:1px solid #ddd;padding:3px 8px">Алгоритм</th>
      <th style="border:1px solid #ddd;padding:3px 8px">Результат</th>
      <th style="border:1px solid #ddd;padding:3px 8px">Причина</th>
    </tr></thead>
    <tbody></tbody>
  </table>
</div>
<script>
HDE.on("ready", function () {
  var API = HDE.vars.API_BASE;
  var AUTH = HDE.vars.AUTH_ID || null;

  function req(method, url, data) {
    var opts = { url: API + url, method: method, contentType: "application/json",
                 headers: { "X-Plugin-Secret": "{{PLUGIN_SECRET}}" } };
    if (AUTH) opts.auth = AUTH;
    if (data !== undefined) opts.data = data;
    return HDE.request(opts).then(unwrap);
  }
  // HDE.request оборачивает тело по-разному — разворачиваем до объекта с полем now.
  function unwrap(res) {
    var b = res;
    for (var i = 0; i < 5 && b && typeof b === "object"; i++) {
      if (typeof b.now === "number") return b;
      var next = b.data !== undefined ? b.data : (b.body !== undefined ? b.body : b.response);
      if (next === undefined) break;
      if (typeof next === "string") { try { next = JSON.parse(next); } catch (e) {} }
      b = next;
    }
    if (typeof b === "string") { try { b = JSON.parse(b); } catch (e) {} }
    return b;
  }

  var $ = function (id) { return document.getElementById(id); };
  function esc(s) { var d = document.createElement("div"); d.textContent = String(s == null ? "" : s); return d.innerHTML; }
  function fmt(ts) { return ts ? new Date(ts * 1000).toLocaleString() : "—"; }

  var RESULT_RU = {
    assigned: "назначен", queued: "в очереди", failed: "ОТКАЗ",
    skipped_has_owner: "скип: уже есть исполнитель",
    skipped_disabled: "скип: выключено",
    skipped_duplicate: "скип: дубль",
  };

  function render(st) {
    $("asg-badge").textContent = st.badge === "ok" ? "🟢" : st.badge === "warn" ? "🟡" : "🔴";
    $("asg-updated").textContent = "обновлено " + new Date().toLocaleTimeString();
    var alg = document.querySelector('input[name="asg-alg"][value="' + st.settings.algorithm + '"]');
    if (alg) alg.checked = true;
    $("asg-enabled").checked = st.settings.enabled;

    var p = st.problems, parts = [];
    if (p.failed.length) parts.push("<b>Отказы:</b> " + p.failed.map(function (f) { return "#" + esc(f.ticket_id) + " — " + esc(f.reason); }).join("; "));
    if (p.lastError) parts.push("<b>Последняя ошибка HDE:</b> " + esc(p.lastError.message) + " (" + fmt(p.lastError.ts) + ")");
    if (p.cooldownUntil * 1000 > Date.now()) parts.push("<b>Cooldown после 429 до:</b> " + fmt(p.cooldownUntil));
    parts.push("Бюджет: " + p.budget.minuteWindow + "/" + p.budget.perMin + " в мин, " + p.budget.dayCount + "/" + p.budget.perDay + " в сутки. Последний успешный вызов HDE: " + fmt(p.lastOkTs));
    var probBox = $("asg-problems");
    probBox.innerHTML = parts.join("<br>");
    probBox.style.display = (p.failed.length || p.lastError) ? "block" : "none";

    $("asg-queue").innerHTML = st.queue.length
      ? "<b>Очередь ожидания (" + st.queue.length + "):</b> " + st.queue.map(function (q) { return "#" + esc(q.ticket_id) + " (с " + fmt(q.enqueued_ts) + ", попыток " + q.attempts + ")"; }).join(", ")
      : "Очередь пуста.";

    var tb = $("asg-journal").querySelector("tbody");
    tb.innerHTML = st.journal.map(function (r) {
      var color = r.result === "failed" ? "#c00" : r.result === "assigned" ? "#080" : "#555";
      return "<tr>" +
        "<td style='border:1px solid #ddd;padding:3px 8px'>" + fmt(r.ts) + "</td>" +
        "<td style='border:1px solid #ddd;padding:3px 8px'>#" + esc(r.ticket_id) + "</td>" +
        "<td style='border:1px solid #ddd;padding:3px 8px'>" + esc(r.user_name || "—") + "</td>" +
        "<td style='border:1px solid #ddd;padding:3px 8px'>" + esc(r.algorithm || "—") + "</td>" +
        "<td style='border:1px solid #ddd;padding:3px 8px;color:" + color + "'>" + esc(RESULT_RU[r.result] || r.result) + "</td>" +
        "<td style='border:1px solid #ddd;padding:3px 8px'>" + esc(r.reason || "") + "</td>" +
        "</tr>";
    }).join("");
  }

  function load() {
    req("GET", "/panel/state").then(render).catch(function (e) {
      $("asg-badge").textContent = "🔴";
      $("asg-updated").textContent = "бекенд недоступен: " + (e && e.message || e);
    });
  }

  // Только ручное обновление и явные действия — никакого фонового опроса (урок таймера).
  $("asg-refresh").addEventListener("click", load);
  document.querySelectorAll('input[name="asg-alg"]').forEach(function (el) {
    el.addEventListener("change", function () { req("PATCH", "/panel/settings", { algorithm: el.value }).then(render).catch(load); });
  });
  $("asg-enabled").addEventListener("change", function () {
    req("PATCH", "/panel/settings", { enabled: $("asg-enabled").checked }).then(render).catch(load);
  });

  load(); // одна загрузка при открытии страницы плагина
});
</script>
```

- [ ] **Step 2: Ручная проверка в HDE**

Вставить `panel/plugin.html` в админку HDE (плагин, тип «Страница»/«Глобально» — как таймер), задать переменные `PLUGIN_SECRET` (server), `API_BASE` (client). Проверить: бейдж и настройки грузятся; переключение алгоритма сохраняется (перезагрузить страницу — состояние то же); ⟳ обновляет; при выключенном бекенде — 🔴 «бекенд недоступен».

- [ ] **Step 3: Commit**

```bash
git add panel/plugin.html
git commit -m "feat(panel): admin mini-panel — algorithm toggle, queue, journal, problems"
```

---

### Task 9: E2E-прогон и включение

**Files:** нет новых (проверочный чек-лист).

- [ ] **Step 1: Все тесты зелёные локально**

Run: `cd backend && npm test`
Expected: PASS, полный набор.

- [ ] **Step 2: Деплой на VPS по README (Task 7), sanity-проверки**

```bash
curl -s https://hde-bot.duckdns.org:8443/assign/health
curl -s "https://hde-bot.duckdns.org:8443/assign/stats?key=<секрет>"
```

Expected: `{"ok":true}` и html-страница.

- [ ] **Step 3: Боевой сценарий на тестовом тикете**

1. В диспетчере HDE включить правило-вебхук (URL из README).
2. Ботом выставить «НЕ ОК = Назначение на исполнителя» на тестовом тикете.
3. Проверить: исполнитель назначен в HDE; в панели журнал показывает `назначен`; `/stats` показывает 1 webhook и 2–3 исходящих вызова.
4. Повторить с выключенным распределением (панель) → журнал `скип: выключено`, исполнитель не тронут.
5. Всем сотрудникам уйти в «Не в сети» (тест-стенд) → эскалация → журнал `в очереди`; вернуть одного «В сети» → в течение 2 мин тикет назначен.

- [ ] **Step 4: Мониторинг суток**

Через 24 часа посмотреть `/stats`: суммарные исходящие вызовы к HDE должны быть на 1-2 порядка ниже бюджета (ожидаемо: единицы-десятки в сутки). Если аномалия — стоп, разбор по журналу `errors`.

- [ ] **Step 5: Commit финальных правок (если были) и тег**

```bash
git add -A && git commit -m "chore: production hardening after e2e" || true
git tag v0.1.0
```
