# Вариант 3 «fair_daily» — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Добавить третий алгоритм распределения `fair_daily` — выбор по числу назначений за день/окно + давности + мягкому кулдауну, с отдельным блоком гибких настроек, НЕ трогая Варианты 1 и 2.

**Architecture:** Новая чистая функция `pickFairDaily` (picker.js) + запрос `assignedCountsSince` (db.js). Engine получает ветку `algorithm === "fair_daily"`: жёсткий порог «в работе» переиспользует существующую логику фильтра/очереди (источник лимита — `fair_max_in_work`), мягкий кулдаун живёт внутри `pickFairDaily`. Настройки Варианта 3 (`fair_max_in_work`, `fair_cooldown_sec`, `fair_window_sec`) — ключи `settings`, дефолты как inline-fallback в `getSetting` (без миграций/посева, как у `max_in_work`). Панель получает третью опцию и блок из трёх полей.

**Tech Stack:** Node.js ≥ 22.5 (`node:sqlite`, `--experimental-sqlite`), `node:test` + `node:assert/strict`, supertest, vanilla JS панель.

## Global Constraints

- **Никогда не опрашивать HDE фоном.** Новых таймеров/вызовов HDE не добавлять. `fair_daily` при `fair_max_in_work = 0` НЕ зовёт `countInWork` (ноль вызовов HDE на выбор).
- **Варианты 1 (`round_robin`) и 2 (`least_loaded`) не меняются** — существующие тесты остаются зелёными без правок.
- **Обработка строго последовательная** (`chain`) — не нарушать; серийная корректность дневного счётчика держится на том, что `logResult(assigned)` и `touchOperator` пишутся до обработки следующего тикета.
- **Никаких новых env-переменных.** Настройки — только `settings` в SQLite, правка через `PATCH /panel/settings`.
- **Все команды из `backend/`.** Тесты: `npm test`. Один файл: `node --experimental-sqlite --test test/<файл>.test.js`.
- **Детерминизм тестов** — инъекция `now` в `createEngine`/`createApp`. Календарный день (`fair_window_sec=0`) TZ-зависим → в wiring-тестах календарного пути использовать записи, однозначно «сегодня»/«2 дня назад» при любой TZ; точную арифметику проверять на скользящем окне.
- **После правок `panel/plugin.html`** содержимое плагина в админке HDE обновляется вручную (вне кода).

---

### Task 1: `pickFairDaily` — чистая функция выбора

**Files:**
- Modify: `backend/src/picker.js`
- Test: `backend/test/picker.test.js`

**Interfaces:**
- Produces: `pickFairDaily(candidates, dayCounts, lastMap, opts) → candidate|null`, где
  `candidates: [{id, name}]`, `dayCounts: {id: number}`, `lastMap: {id: ts}`,
  `opts: { cooldownSec?: number, now?: number }`. Сортировка: `dayCounts` ↑ → `lastMap` ↑ → `id`.
  Кулдаун — мягкий: исключает `now - lastMap[id] < cooldownSec`, но если после исключения пусто — берёт всех.

- [ ] **Step 1: Написать падающие тесты**

Добавить в конец `backend/test/picker.test.js`, и обновить строку импорта (строка 3) на:

```js
import { pickRoundRobin, pickLeastLoaded, pickFairDaily } from "../src/picker.js";
```

Тесты (в конец файла):

```js
test("fair_daily: меньше назначено за день → тот и выбран", () => {
  assert.equal(pickFairDaily([A, B, C], { 1: 5, 2: 2, 3: 9 }, {}, {}).id, "2");
});

test("fair_daily: равные дневные счётчики → тай-брейк по давности", () => {
  assert.equal(pickFairDaily([A, B], { 1: 3, 2: 3 }, { 1: 100, 2: 50 }, {}).id, "2");
});

test("fair_daily: кулдаун исключает недавно получившего", () => {
  // now=100, B получил на 90 (10с назад) < cooldown 60 → B в кулдауне, берём A
  assert.equal(pickFairDaily([A, B], { 1: 5, 2: 0 }, { 1: 0, 2: 90 }, { cooldownSec: 60, now: 100 }).id, "1");
});

test("fair_daily: все в кулдауне → мягко игнорируется, выбор по счётчику", () => {
  assert.equal(pickFairDaily([A, B], { 1: 5, 2: 0 }, { 1: 95, 2: 90 }, { cooldownSec: 60, now: 100 }).id, "2");
});

test("fair_daily: пустой список — null", () => {
  assert.equal(pickFairDaily([], {}, {}, {}), null);
});

test("fair_daily: полный тай — по id, стабильно", () => {
  assert.equal(pickFairDaily([B, A], {}, {}, {}).id, "1");
});
```

- [ ] **Step 2: Запустить тесты — убедиться, что падают**

Run: `node --experimental-sqlite --test test/picker.test.js`
Expected: FAIL — `pickFairDaily is not a function` / `is not exported`.

- [ ] **Step 3: Реализовать `pickFairDaily`**

Добавить в конец `backend/src/picker.js`:

```js
// Вариант 3: справедливость по числу назначений за окно (не по «в работе»).
// Кулдаун — мягкий: недавно получивший уступает, но если в кулдауне все —
// не блокирует поток, берём из полного списка.
export function pickFairDaily(candidates, dayCounts, lastMap, opts = {}) {
  if (!candidates.length) return null;
  const { cooldownSec = 0, now = 0 } = opts;
  let pool = candidates;
  if (cooldownSec > 0) {
    const fresh = candidates.filter((c) => now - (lastMap[c.id] || 0) >= cooldownSec);
    if (fresh.length) pool = fresh;
  }
  return [...pool].sort(
    (a, b) =>
      (dayCounts[a.id] || 0) - (dayCounts[b.id] || 0) ||
      (lastMap[a.id] || 0) - (lastMap[b.id] || 0) ||
      String(a.id).localeCompare(String(b.id))
  )[0];
}
```

- [ ] **Step 4: Запустить тесты — убедиться, что проходят**

Run: `node --experimental-sqlite --test test/picker.test.js`
Expected: PASS (все, включая старые round_robin/least_loaded).

- [ ] **Step 5: Коммит**

```bash
git add backend/src/picker.js backend/test/picker.test.js
git commit -m "feat(picker): pickFairDaily — выбор по дневному счётчику + мягкий кулдаун"
```

---

### Task 2: `assignedCountsSince` — счётчик назначений за окно

**Files:**
- Modify: `backend/src/db.js`
- Test: `backend/test/db.test.js`

**Interfaces:**
- Produces: `assignedCountsSince(db, sinceTs) → {user_id: count}`. Считает только
  `result='assigned'` с `ts >= sinceTs`, группирует по `user_id`.

- [ ] **Step 1: Написать падающий тест**

Обновить импорт в `backend/test/db.test.js` (строки 6–11), добавив `assignedCountsSince` к списку из `../src/db.js`. Затем добавить тест:

```js
test("assignedCountsSince: считает только assigned в окне, группирует по user", () => {
  const db = openDb(":memory:");
  logResult(db, { ticketId: "1", userId: "7", result: "assigned" }, 100);
  logResult(db, { ticketId: "2", userId: "7", result: "assigned" }, 200);
  logResult(db, { ticketId: "3", userId: "8", result: "assigned" }, 150);
  logResult(db, { ticketId: "4", userId: "7", result: "queued" }, 250);   // не assigned — игнор
  logResult(db, { ticketId: "5", userId: "9", result: "assigned" }, 50);  // до окна — игнор
  assert.deepEqual(assignedCountsSince(db, 100), { "7": 2, "8": 1 });
});
```

- [ ] **Step 2: Запустить тест — убедиться, что падает**

Run: `node --experimental-sqlite --test test/db.test.js`
Expected: FAIL — `assignedCountsSince is not exported` / `is not a function`.

- [ ] **Step 3: Реализовать запрос**

Добавить в `backend/src/db.js` после `handledRecently` (после строки 110):

```js
// Вариант 3: число назначений (assigned) с ts >= sinceTs, по операторам.
// Только локальный SELECT — HDE не трогаем. Окно ≤ суток << ретенции (7 дней).
export function assignedCountsSince(db, sinceTs) {
  const m = {};
  for (const r of db.prepare(
    "SELECT user_id, COUNT(*) c FROM assignments WHERE result = 'assigned' AND ts >= ? GROUP BY user_id"
  ).all(sinceTs)) m[r.user_id] = r.c;
  return m;
}
```

- [ ] **Step 4: Запустить тест — убедиться, что проходит**

Run: `node --experimental-sqlite --test test/db.test.js`
Expected: PASS.

- [ ] **Step 5: Коммит**

```bash
git add backend/src/db.js backend/test/db.test.js
git commit -m "feat(db): assignedCountsSince — счётчик назначений за окно (Вариант 3)"
```

---

### Task 3: Engine — ветка `fair_daily`

**Files:**
- Modify: `backend/src/engine.js`
- Test: `backend/test/engine.test.js`

**Interfaces:**
- Consumes: `pickFairDaily` (Task 1), `assignedCountsSince` (Task 2), существующие
  `pickRoundRobin`/`pickLeastLoaded`, `lastAssignedMap`, `getSetting`.
- Produces: при `algorithm === "fair_daily"` engine выбирает через `pickFairDaily`;
  жёсткий порог берётся из `fair_max_in_work` (дефолт `10`); окно счётчика — из
  `fair_window_sec` (`0` = календарный день локального времени сервера); кулдаун — из `fair_cooldown_sec` (дефолт `120` — защита от «бурста на вернувшегося»).

- [ ] **Step 1: Написать падающие тесты**

Добавить в конец `backend/test/engine.test.js` (моки `mockHde`, `ONLINE`, `makeEngine` уже есть; `touchOperator` добавить в импорт из `../src/db.js` на строке 3, если его там нет — сейчас нет):

```js
test("fair_daily: раскладывает по дневному счётчику из журнала", async () => {
  const db = openDb(":memory:");
  setSetting(db, "algorithm", "fair_daily");
  // Анна уже получила 2 (ts=1000 = «сегодня» при now=1000), Борис — 0 → Борис
  logResult(db, { ticketId: "a", userId: "1", result: "assigned" }, 1000);
  logResult(db, { ticketId: "b", userId: "1", result: "assigned" }, 1000);
  const hde = mockHde({ staff: ONLINE });
  const e = makeEngine(db, hde); // now=1000, fair_window_sec=0 → календарный день
  e.submit("42");
  await e.idle();
  assert.deepEqual(hde.calls.assignTicket, [["42", "2"]]);
});

test("fair_daily: fair_max_in_work=0 → countInWork не зовётся", async () => {
  const db = openDb(":memory:");
  setSetting(db, "algorithm", "fair_daily");
  setSetting(db, "fair_max_in_work", "0"); // дефолт 10 → явно выключаем порог
  const hde = mockHde({ staff: ONLINE });
  const e = makeEngine(db, hde);
  e.submit("42");
  await e.idle();
  assert.equal(hde.calls.countInWork, 0);
  assert.equal(hde.calls.assignTicket.length, 1);
});

test("fair_daily: превысившие порог fair_max_in_work отфильтрованы", async () => {
  const db = openDb(":memory:");
  setSetting(db, "algorithm", "fair_daily");
  setSetting(db, "fair_max_in_work", "3");
  const hde = mockHde({ staff: ONLINE, counts: { 1: 3, 2: 1 } }); // Анна на пороге
  const e = makeEngine(db, hde);
  e.submit("42");
  await e.idle();
  assert.deepEqual(hde.calls.assignTicket, [["42", "2"]]);
  assert.equal(hde.calls.countInWork, 1);
});

test("fair_daily: все выше порога → queued", async () => {
  const db = openDb(":memory:");
  setSetting(db, "algorithm", "fair_daily");
  setSetting(db, "fair_max_in_work", "2");
  const hde = mockHde({ staff: ONLINE, counts: { 1: 2, 2: 5 } });
  const e = makeEngine(db, hde);
  e.submit("42");
  await e.idle();
  assert.equal(hde.calls.assignTicket.length, 0);
  assert.equal(recentResults(db, 1)[0].result, "queued");
  assert.equal(queueList(db).length, 1);
});

test("fair_daily: скользящее окно — старые назначения вне окна не считаются", async () => {
  const db = openDb(":memory:");
  setSetting(db, "algorithm", "fair_daily");
  setSetting(db, "fair_max_in_work", "0");   // без вызова HDE
  setSetting(db, "fair_window_sec", "100");  // now=1000 → since=900
  logResult(db, { ticketId: "o1", userId: "2", result: "assigned" }, 800); // Борис вне окна
  logResult(db, { ticketId: "o2", userId: "2", result: "assigned" }, 850); // Борис вне окна
  logResult(db, { ticketId: "n1", userId: "1", result: "assigned" }, 950); // Анна в окне
  const hde = mockHde({ staff: ONLINE });
  const e = makeEngine(db, hde);
  e.submit("42");
  await e.idle();
  // Борис: 0 в окне (старые не считаются), Анна: 1 → Борис. Старый round_robin-фолбэк
  // выбрал бы Анну (тай по id) — тест падает до реализации.
  assert.deepEqual(hde.calls.assignTicket, [["42", "2"]]);
});

test("fair_daily: кулдаун — недавно получивший уступает, поток не блокируется", async () => {
  const db = openDb(":memory:");
  setSetting(db, "algorithm", "fair_daily");
  setSetting(db, "fair_max_in_work", "0");
  setSetting(db, "fair_cooldown_sec", "300");
  touchOperator(db, "2", "Борис", 900); // now=1000, 100с назад < 300 → Борис в кулдауне
  const hde = mockHde({ staff: ONLINE });
  const e = makeEngine(db, hde);
  e.submit("42");
  await e.idle();
  assert.deepEqual(hde.calls.assignTicket, [["42", "1"]]); // Анна не в кулдауне
});
```

- [ ] **Step 2: Запустить тесты — убедиться, что падают**

Run: `node --experimental-sqlite --test test/engine.test.js`
Expected: FAIL — падают тесты «раскладывает по дневному счётчику», «превысившие порог отфильтрованы», «все выше порога → queued», «скользящее окно» (неизвестный алгоритм уходит в round_robin-фолбэк). Тесты «fair_max_in_work=0» и «кулдаун» до реализации совпадают с фолбэком и проходят — это guard-тесты, их ценность появляется после реализации. Старые тесты — PASS.

- [ ] **Step 3: Реализовать ветку `fair_daily` в engine**

3a. Обновить импорты (строки 1–5) `backend/src/engine.js`:

```js
import {
  getSetting, setSetting, addTask, pendingTasks, finishTask, touchOperator, lastAssignedMap,
  logResult, handledRecently, queuePush, queueList, queueRemove, queueInc, inQueue, logError, pruneOld,
  assignedCountsSince,
} from "./db.js";
import { pickRoundRobin, pickLeastLoaded, pickFairDaily } from "./picker.js";
import { parseSchedule, withinSchedule } from "./schedule.js";
```

3b. Добавить module-level хелпер перед `export function createEngine` (после строки 6, до строки 8):

```js
// Начало окна дневного счётчика Варианта 3. windowSec>0 → скользящее окно;
// 0 → полночь текущего дня в локальном времени сервера.
function windowStartTs(nowSec, windowSec) {
  if (windowSec > 0) return nowSec - windowSec;
  const d = new Date(nowSec * 1000);
  d.setHours(0, 0, 0, 0);
  return Math.floor(d.getTime() / 1000);
}
```

3c. Добавить два хелпера внутри `createEngine` рядом с `inWindow`/`maybePrune` (например, после `maybePrune`, перед `submit` — после строки 40):

```js
  // Источник жёсткого лимита «в работе» зависит от алгоритма: Вариант 3 использует
  // свой fair_max_in_work (дефолт 10), Варианты 1/2 — общий max_in_work (дефолт 0).
  function effectiveLimit(algorithm) {
    const key = algorithm === "fair_daily" ? "fair_max_in_work" : "max_in_work";
    const def = algorithm === "fair_daily" ? "10" : "0";
    return Math.max(0, Number(getSetting(db, key, def)) || 0);
  }

  // Выбор кандидата по алгоритму. counts (нагрузка HDE) нужен только Варианту 2
  // и порогу; Вариант 3 сортирует по дневному счётчику из локального журнала.
  function pickCandidate(algorithm, candidates, counts, lastMap) {
    if (algorithm === "fair_daily") {
      const windowSec = Math.max(0, Number(getSetting(db, "fair_window_sec", "0")) || 0);
      const cooldownSec = Math.max(0, Number(getSetting(db, "fair_cooldown_sec", "120")) || 0);
      const dayCounts = assignedCountsSince(db, windowStartTs(now(), windowSec));
      return pickFairDaily(candidates, dayCounts, lastMap, { cooldownSec, now: now() });
    }
    if (algorithm === "least_loaded") return pickLeastLoaded(candidates, counts, lastMap);
    return pickRoundRobin(candidates, lastMap);
  }
```

3d. В `tryAssign` заменить вычисление `limit` и выбор `picked`.

Было (строки 92–114):

```js
    const algorithm = getSetting(db, "algorithm", "round_robin");
    // Лимит «в работе»: 0 = выключен. Нагрузка нужна и для лимита, и для least_loaded —
    // но round_robin без лимита не должен платить лишним вызовом HDE.
    const limit = Math.max(0, Number(getSetting(db, "max_in_work", "0")) || 0);
    const counts = (algorithm === "least_loaded" || limit > 0)
      ? (ctx.counts || (await hde.countInWork()))
      : null;
```

Стало:

```js
    const algorithm = getSetting(db, "algorithm", "round_robin");
    // Лимит «в работе»: 0 = выключен. Нагрузка нужна для лимита и least_loaded —
    // но round_robin/fair_daily без лимита не должны платить лишним вызовом HDE.
    const limit = effectiveLimit(algorithm);
    const counts = (algorithm === "least_loaded" || limit > 0)
      ? (ctx.counts || (await hde.countInWork()))
      : null;
```

Было (строки 111–114):

```js
    const lastMap = lastAssignedMap(db);
    const picked = algorithm === "least_loaded"
      ? pickLeastLoaded(candidates, counts, lastMap)
      : pickRoundRobin(candidates, lastMap);
```

Стало:

```js
    const lastMap = lastAssignedMap(db);
    const picked = pickCandidate(algorithm, candidates, counts, lastMap);
```

3e. В `runQueue` привести `limit` к тому же источнику.

Было (строки 163–165):

```js
        const algorithm = getSetting(db, "algorithm", "round_robin");
        const limit = Math.max(0, Number(getSetting(db, "max_in_work", "0")) || 0);
        const counts = (algorithm === "least_loaded" || limit > 0) ? await hde.countInWork() : null;
```

Стало:

```js
        const algorithm = getSetting(db, "algorithm", "round_robin");
        const limit = effectiveLimit(algorithm);
        const counts = (algorithm === "least_loaded" || limit > 0) ? await hde.countInWork() : null;
```

- [ ] **Step 4: Запустить тесты — убедиться, что проходят**

Run: `node --experimental-sqlite --test test/engine.test.js`
Expected: PASS — все новые `fair_daily` тесты и все существующие (Варианты 1/2, лимит, очередь, расписание, ретенция) зелёные.

- [ ] **Step 5: Коммит**

```bash
git add backend/src/engine.js backend/test/engine.test.js
git commit -m "feat(engine): ветка fair_daily — выбор по дневному счётчику, порог из fair_max_in_work"
```

---

### Task 4: app.js — валидация настроек и отдача в state

**Files:**
- Modify: `backend/src/app.js`
- Test: `backend/test/app.test.js`

**Interfaces:**
- Consumes: `getSetting`/`setSetting` (есть).
- Produces: `PATCH /panel/settings` принимает `algorithm: "fair_daily"` и целые
  `fair_max_in_work` (0..1000), `fair_cooldown_sec` (0..86400), `fair_window_sec` (0..604800);
  `GET /panel/state` возвращает эти ключи (дефолты 10/0/0).

- [ ] **Step 1: Написать падающие тесты**

Добавить в конец `backend/test/app.test.js`:

```js
test("panel/settings: algorithm fair_daily принимается", async () => {
  const db = openDb(":memory:");
  const app = makeApp(db);
  const res = await request(app).patch("/panel/settings").set("X-Plugin-Secret", SECRET)
    .send({ algorithm: "fair_daily" }).expect(200);
  assert.equal(res.body.settings.algorithm, "fair_daily");
});

test("panel/settings: state отдаёт дефолты fair_* при пустой БД", async () => {
  const db = openDb(":memory:");
  const app = makeApp(db);
  const st = await request(app).get("/panel/state").set("X-Plugin-Secret", SECRET).expect(200);
  assert.equal(st.body.settings.fair_max_in_work, 10);
  assert.equal(st.body.settings.fair_cooldown_sec, 120); // дефолт: защита от «бурста на вернувшегося»
  assert.equal(st.body.settings.fair_window_sec, 0);
});

test("panel/settings: fair_* — валидация, строки от прокси, отдача в state", async () => {
  const db = openDb(":memory:");
  const app = makeApp(db);
  const res = await request(app).patch("/panel/settings").set("X-Plugin-Secret", SECRET)
    .send({ fair_max_in_work: 8, fair_cooldown_sec: 120, fair_window_sec: 43200 }).expect(200);
  assert.equal(res.body.settings.fair_max_in_work, 8);
  assert.equal(res.body.settings.fair_cooldown_sec, 120);
  assert.equal(res.body.settings.fair_window_sec, 43200);
  await request(app).patch("/panel/settings").set("X-Plugin-Secret", SECRET)
    .type("form").send("fair_max_in_work=5&fair_cooldown_sec=0&fair_window_sec=0").expect(200); // строки прокси HDE
  const st = await request(app).get("/panel/state").set("X-Plugin-Secret", SECRET).expect(200);
  assert.equal(st.body.settings.fair_max_in_work, 5);
  for (const bad of [
    { fair_max_in_work: -1 }, { fair_max_in_work: 1001 }, { fair_max_in_work: "abc" },
    { fair_cooldown_sec: -1 }, { fair_cooldown_sec: 86401 },
    { fair_window_sec: -1 }, { fair_window_sec: 604801 }, { fair_window_sec: 1.5 },
  ]) {
    await request(app).patch("/panel/settings").set("X-Plugin-Secret", SECRET).send(bad).expect(400);
  }
});
```

- [ ] **Step 2: Запустить тесты — убедиться, что падают**

Run: `node --experimental-sqlite --test test/app.test.js`
Expected: FAIL — `fair_daily` даёт 400 (invalid algorithm); `fair_*` в state `undefined`; невалидные значения проходят как 200.

- [ ] **Step 3: Реализовать изменения в app.js**

3a. В `settingsPayload()` (после строки 119, `max_in_work: ...`) добавить:

```js
      fair_max_in_work: Number(getSetting(db, "fair_max_in_work", "10")),
      fair_cooldown_sec: Number(getSetting(db, "fair_cooldown_sec", "120")),
      fair_window_sec: Number(getSetting(db, "fair_window_sec", "0")),
```

3b. Расширить валидацию algorithm (строки 218–221). Было:

```js
    const { algorithm, enabled } = req.body || {};
    if (algorithm !== undefined && algorithm !== "round_robin" && algorithm !== "least_loaded") {
      return res.status(400).json({ error: "invalid algorithm" });
    }
```

Стало:

```js
    const { algorithm, enabled } = req.body || {};
    if (algorithm !== undefined
      && algorithm !== "round_robin" && algorithm !== "least_loaded" && algorithm !== "fair_daily") {
      return res.status(400).json({ error: "invalid algorithm" });
    }
```

3c. Добавить валидацию трёх настроек Варианта 3. Вставить ПОСЛЕ блока валидации `max_in_work` (после строки 241, перед `// Расписание`):

```js
    // Настройки Варианта 3: целые в своих диапазонах, 0 = выкл. Прокси HDE шлёт строки.
    // Валидируем до первой записи (как остальные ключи).
    const fair = {};
    for (const [key, max] of [["fair_max_in_work", 1000], ["fair_cooldown_sec", 86400], ["fair_window_sec", 604800]]) {
      if (req.body && req.body[key] !== undefined) {
        const n = Number(req.body[key]);
        if (!Number.isInteger(n) || n < 0 || n > max) return res.status(400).json({ error: `invalid ${key}` });
        fair[key] = n;
      }
    }
```

3d. Добавить запись после `if (maxInWork !== undefined) ...` (после строки 256):

```js
    for (const [key, value] of Object.entries(fair)) setSetting(db, key, String(value));
```

- [ ] **Step 4: Запустить тесты — убедиться, что проходят**

Run: `node --experimental-sqlite --test test/app.test.js`
Expected: PASS (новые и существующие).

- [ ] **Step 5: Коммит**

```bash
git add backend/src/app.js backend/test/app.test.js
git commit -m "feat(app): валидация fair_daily и настроек Варианта 3 в PATCH/state"
```

---

### Task 5: Панель — третья опция и блок настроек Варианта 3

**Files:**
- Modify: `panel/plugin.html`

Тестов нет (vanilla JS в админке HDE) — проверка ручная. После правок содержимое
плагина в админке HDE обновляется вручную (инвариант). Файл
`Расписание тикетов - standalone.html` НЕ трогаем — вне скоупа.

- [ ] **Step 1: Добавить третью кнопку сегмента**

В `panel/plugin.html` после строки 248 (кнопка `least_loaded`) добавить:

```html
        <button type="button" role="radio" data-alg="fair_daily"><span class="asg-seg-t">Вариант 3</span><span class="asg-seg-sub">поровну за день</span></button>
```

- [ ] **Step 2: Дать id строке лимита и добавить блок настроек Варианта 3**

Заменить открывающий тег строки лимита (строка 250):

```html
      <div class="asg-inline asg-limit-row">
```

на:

```html
      <div class="asg-inline asg-limit-row" id="asg-limit-row">
```

Затем сразу после закрывающего `</div>` этой строки лимита (после строки 254) добавить блок:

```html
      <div id="asg-fair-block" style="display:none;">
        <div class="asg-inline asg-limit-row">
          <label class="asg-flabel" for="asg-fair-max">Лимит «в работе»</label>
          <input type="number" id="asg-fair-max" min="0" max="1000">
          <span class="asg-dim" style="font-size:12px;">0 — без лимита</span>
        </div>
        <div class="asg-inline asg-limit-row">
          <label class="asg-flabel" for="asg-fair-cooldown">Пауза после выдачи, сек</label>
          <input type="number" id="asg-fair-cooldown" min="0" max="86400">
          <span class="asg-dim" style="font-size:12px;">0 — выкл</span>
        </div>
        <div class="asg-inline asg-limit-row">
          <label class="asg-flabel" for="asg-fair-window">Окно счётчика, сек</label>
          <input type="number" id="asg-fair-window" min="0" max="604800">
          <span class="asg-dim" style="font-size:12px;">0 — календарный день</span>
        </div>
      </div>
```

- [ ] **Step 3: Добавить перевод алгоритма в журнале**

Заменить строку 474:

```js
  var ALG_RU = { round_robin: "Вариант 1", least_loaded: "Вариант 2" };
```

на:

```js
  var ALG_RU = { round_robin: "Вариант 1", least_loaded: "Вариант 2", fair_daily: "Вариант 3" };
```

- [ ] **Step 4: Заполнять поля Варианта 3 в render и переключать секции**

После строки 763 (`$("asg-limit").value = st.settings.max_in_work;`) добавить:

```js
    $("asg-fair-max").value = st.settings.fair_max_in_work;
    $("asg-fair-cooldown").value = st.settings.fair_cooldown_sec;
    $("asg-fair-window").value = st.settings.fair_window_sec;
    updateAlgSections(st.settings.algorithm);
```

Объявить `updateAlgSections` как функцию верхнего уровня модуля, сразу после объявления `CAND` (после строки 476):

```js
  function updateAlgSections(alg) {
    var fair = alg === "fair_daily";
    $("asg-fair-block").style.display = fair ? "" : "none";
    $("asg-limit-row").style.display = fair ? "none" : "";
  }
```

- [ ] **Step 5: Переключать секции при клике по сегменту**

В обработчике клика сегмента (после строки 880, `var alg = btn.getAttribute("data-alg");`) добавить строку `updateAlgSections(alg);` перед вызовом `saveSettings`:

Было (строки 879–882):

```js
        setSegActive(btn);
        var alg = btn.getAttribute("data-alg");
        saveSettings({ algorithm: alg }, "Режим: " + segLabel(btn), [$("asg-seg")],
          alg === "least_loaded" ? loadCounts : null);
```

Стало:

```js
        setSegActive(btn);
        var alg = btn.getAttribute("data-alg");
        updateAlgSections(alg);
        saveSettings({ algorithm: alg }, "Режим: " + segLabel(btn), [$("asg-seg")],
          alg === "least_loaded" ? loadCounts : null);
```

- [ ] **Step 6: Обработчики сохранения трёх полей**

После обработчика `$("asg-limit").addEventListener("change", ...)` (после его закрывающих `});` около строки 936) добавить:

```js
  $("asg-fair-max").addEventListener("change", function () {
    var el = $("asg-fair-max");
    if (inFlight) return;
    saveSettings({ fair_max_in_work: el.value },
      "Лимит В3: " + (String(el.value) === "0" ? "без лимита" : el.value), [el]);
  });
  $("asg-fair-cooldown").addEventListener("change", function () {
    var el = $("asg-fair-cooldown");
    if (inFlight) return;
    saveSettings({ fair_cooldown_sec: el.value }, "Пауза В3: " + el.value + "с", [el]);
  });
  $("asg-fair-window").addEventListener("change", function () {
    var el = $("asg-fair-window");
    if (inFlight) return;
    saveSettings({ fair_window_sec: el.value },
      "Окно В3: " + (String(el.value) === "0" ? "день" : el.value + "с"), [el]);
  });
```

- [ ] **Step 7: Ручная проверка**

Запустить бекенд локально (`npm start` с заполненным `.env`), открыть панель:
1. Появилась кнопка «Вариант 3 / поровну за день».
2. Клик по «Вариант 3» → блок max_in_work скрывается, показываются 3 поля (лимит/пауза/окно).
3. Клик по «Вариант 1»/«Вариант 2» → 3 поля скрываются, возвращается общий лимит.
4. Изменение любого из 3 полей → зелёная вспышка, `PATCH` уходит; после перезагрузки панели значения сохранены.
5. В журнале назначение под Вариантом 3 показывается как «Вариант 3».

- [ ] **Step 8: Коммит**

```bash
git add panel/plugin.html
git commit -m "feat(panel): Вариант 3 fair_daily — опция и блок настроек (лимит/пауза/окно)"
```

---

### Task 6: Финальная проверка и документация

**Files:**
- Modify: `CLAUDE.md`, `README.md` (инвариант/описание Варианта 3)

- [ ] **Step 1: Прогнать весь набор тестов**

Run: `npm test`
Expected: PASS — все файлы (picker, db, engine, app, stats, schedule, hde) зелёные.

- [ ] **Step 2: Обновить CLAUDE.md**

В разделе «Инварианты» добавить пункт про Вариант 3 (кратко): третий алгоритм
`fair_daily`, выбор по числу назначений за окно (`fair_window_sec`, 0=календарный
день) + давность + мягкий кулдаун (`fair_cooldown_sec`); жёсткий порог из
`fair_max_in_work` (дефолт 10, 0=выкл и тогда 0 вызовов `countInWork`); кулдаун
дефолт 120с (анти-бурст на догоняющего); дневной счётчик — локальный
`assignedCountsSince`, ноль новых вызовов HDE; Варианты 1/2 не тронуты.

- [ ] **Step 3: Обновить README.md**

В описании алгоритмов добавить Вариант 3 и три его настройки (диапазоны: лимит
0..1000, пауза 0..86400, окно 0..604800), с пометкой, что настройки Варианта 3
правятся только через панель (UI Варианта 3 есть, в отличие от `department_ids`).

- [ ] **Step 4: Коммит**

```bash
git add CLAUDE.md README.md
git commit -m "docs: Вариант 3 fair_daily — инвариант и описание настроек"
```

---

## Self-Review

**Spec coverage:**
- Выбор `pickFairDaily` (сортировка + мягкий кулдаун) → Task 1. ✅
- Данные из SQLite (`assignedCountsSince`, окно/давность) → Task 2 + Task 3 (windowStartTs, pickCandidate). ✅
- Порог «в работе» строгий, `fair_max_in_work`, 0=без вызова HDE → Task 3 (effectiveLimit + существующий фильтр→очередь). ✅
- Три настройки `fair_*` с валидацией → Task 4. ✅
- Engine wiring (ветка + очередь) → Task 3. ✅
- Панель: третья опция + блок настроек → Task 5. ✅
- Крайние случаи (все выше порога→очередь, все в кулдауне→не блок, скользящее vs календарь, рестарт) → покрыты тестами Task 1/3. ✅
- Варианты 1/2 не тронуты → существующие тесты зелёные (Task 3/4/6). ✅

**Placeholder scan:** плейсхолдеров нет — весь код приведён дословно.

**Type consistency:** `pickFairDaily(candidates, dayCounts, lastMap, opts)` — одинаково в Task 1 (определение), Task 3 (вызов через `pickCandidate`). `assignedCountsSince(db, sinceTs)` — Task 2 (определение), Task 3 (вызов). `effectiveLimit(algorithm)` и `pickCandidate(algorithm, candidates, counts, lastMap)` используются согласованно в `tryAssign` и `runQueue`. Ключи настроек (`fair_max_in_work`/`fair_cooldown_sec`/`fair_window_sec`) и дефолты (10/120/0) одинаковы в engine (Task 3), app payload и валидации (Task 4), панели (Task 5).
