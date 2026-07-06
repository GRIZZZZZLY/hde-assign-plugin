# Управление exclude/pilot списками из панели — план реализации

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Списки «не назначать» и «пилот» редактируются из панели HDE, применяются без рестарта; посев из `.env` однократный.

**Architecture:** Списки хранятся JSON-массивом `[{id, name}]` в существующей таблице `settings`. `createHde()` получает инжектируемый геттер `getFilters` и вычисляет фильтры на каждый вызов `listSupportStaff`. Новый `GET /panel/staff` (через новый метод `hde.listAllStaff()`) отдаёт полный список сотрудников для выбора в панели — только по явному клику.

**Tech Stack:** Node.js ≥ 22.5 (`node:sqlite`), Express, vanilla JS панель через `HDE.request`, тесты `node:test` + `supertest`.

**Спека:** `docs/superpowers/specs/2026-07-06-panel-candidate-lists-design.md`

## Global Constraints

- Все команды из `backend/`; тесты: `node --experimental-sqlite --test` (зашито в `npm test`).
- **Никогда не опрашивать HDE фоном** — новые вызовы HDE только по явному действию пользователя в панели.
- Сигнатуры существующих методов `hde.js` не меняются; новые методы добавлять можно.
- Все id пользователей — строки цифр; валидация `/^\d{1,20}$/`.
- `name` в списках обрезается до 100 символов.
- Пустой список в БД — валидное состояние, посев из env только при полном отсутствии ключа.
- Семантика: пустой `pilot_users` = пилот выключен; exclude применяется раньше pilot.
- Комментарии в коде — по-русски, в стиле проекта (объясняют «почему», не «что»).

---

### Task 1: db.js — getListSetting / seedListSetting

**Files:**
- Modify: `backend/src/db.js` (после `setSetting`, строка ~53)
- Test: `backend/test/db.test.js`

**Interfaces:**
- Produces: `getListSetting(db, key)` → `Array<{id: string, name: string}>` (`[]`, если ключа нет или JSON битый); `seedListSetting(db, key, csv)` → `void` (пишет только при отсутствии ключа).

- [ ] **Step 1: Написать падающие тесты**

Добавить в конец `backend/test/db.test.js` (импорты дополнить `getListSetting, seedListSetting`):

```js
test("listSetting: посев из csv только при отсутствии ключа", () => {
  const db = openDb(":memory:");
  seedListSetting(db, "exclude_users", "10, 20,");
  assert.deepEqual(getListSetting(db, "exclude_users"), [
    { id: "10", name: "" }, { id: "20", name: "" },
  ]);
  // пустой список — валидное состояние: повторный посев не должен его перетереть
  setSetting(db, "exclude_users", "[]");
  seedListSetting(db, "exclude_users", "10,20");
  assert.deepEqual(getListSetting(db, "exclude_users"), []);
});

test("listSetting: нет ключа или битый JSON → []", () => {
  const db = openDb(":memory:");
  assert.deepEqual(getListSetting(db, "pilot_users"), []);
  setSetting(db, "pilot_users", "{oops");
  assert.deepEqual(getListSetting(db, "pilot_users"), []);
});
```

- [ ] **Step 2: Убедиться, что тесты падают**

Run: `node --experimental-sqlite --test --test-name-pattern="listSetting" test/db.test.js`
Expected: FAIL — `getListSetting is not a function` (SyntaxError импорта).

- [ ] **Step 3: Минимальная реализация**

В `backend/src/db.js` после `setSetting`:

```js
// Списки кандидатов (exclude/pilot) — JSON-массив [{id, name}] в settings.
// Нет ключа или битый JSON → [] (панель и фильтры не должны падать из-за данных).
export function getListSetting(db, key) {
  const raw = getSetting(db, key, null);
  if (raw === null) return [];
  try {
    const v = JSON.parse(raw);
    return Array.isArray(v) ? v : [];
  } catch {
    return [];
  }
}

// Однократный посев из env-csv: только если ключа нет ВООБЩЕ.
// Пустой список — валидное состояние (админ всё удалил), пересеивать нельзя.
export function seedListSetting(db, key, csv) {
  if (getSetting(db, key, null) !== null) return;
  const items = String(csv || "").split(",").map((s) => s.trim()).filter(Boolean)
    .map((id) => ({ id, name: "" }));
  setSetting(db, key, JSON.stringify(items));
}
```

- [ ] **Step 4: Тесты зелёные**

Run: `node --experimental-sqlite --test test/db.test.js`
Expected: PASS, все тесты файла.

- [ ] **Step 5: Commit**

```bash
git add src/db.js test/db.test.js
git commit -m "feat(db): getListSetting/seedListSetting — списки кандидатов в settings"
```

---

### Task 2: hde.js — динамический getFilters + listAllStaff

**Files:**
- Modify: `backend/src/hde.js` (фабрика `createHde`, строки ~11-27, ~102-113)
- Test: `backend/test/hde.test.js`

**Interfaces:**
- Consumes: ничего из Task 1 (геттер инжектится извне).
- Produces: опция `createHde({ ..., getFilters })`, где `getFilters()` → `{excludeSet: Set<string>, pilotSet: Set<string>}`; метод `hde.listAllStaff()` → `Array<{id, name, online}>` без exclude/pilot-фильтра.

- [ ] **Step 1: Написать падающие тесты**

Добавить в `backend/test/hde.test.js` (данные staff копируют формат существующих тестов файла):

```js
test("listSupportStaff: getFilters читается на каждый вызов (динамика без рестарта)", async () => {
  const staffPage = { status: 200, body: { data: [
    { id: 1, name: "Анна", lastname: "И", status: "active", user_status: "online", group: { type: "staff" }, department: [1] },
    { id: 2, name: "Борис", lastname: "П", status: "active", user_status: "online", group: { type: "staff" }, department: [1] },
  ] } };
  const f = fakeFetch([staffPage, staffPage]);
  let exclude = new Set(["2"]);
  const hde = createHde({ ...base, excludeUsers: "", fetchImpl: f, now: () => 1000,
    getFilters: () => ({ excludeSet: exclude, pilotSet: new Set() }) });
  assert.deepEqual((await hde.listSupportStaff()).map((u) => u.id), ["1"]);
  exclude = new Set(["1"]); // фильтр сменился между вызовами — рестарта нет
  assert.deepEqual((await hde.listSupportStaff()).map((u) => u.id), ["2"]);
});

test("listSupportStaff: getFilters с pilotSet оставляет только пилотных", async () => {
  const f = fakeFetch([{ status: 200, body: { data: [
    { id: 1, name: "Анна", lastname: "И", status: "active", user_status: "online", group: { type: "staff" }, department: [1] },
    { id: 2, name: "Борис", lastname: "П", status: "active", user_status: "online", group: { type: "staff" }, department: [1] },
  ] } }]);
  const hde = createHde({ ...base, excludeUsers: "", fetchImpl: f, now: () => 1000,
    getFilters: () => ({ excludeSet: new Set(), pilotSet: new Set(["2"]) }) });
  assert.deepEqual((await hde.listSupportStaff()).map((u) => u.id), ["2"]);
});

test("listAllStaff: без exclude/pilot-фильтра, но с фильтрами staff/active/department", async () => {
  const f = fakeFetch([{ status: 200, body: { data: [
    { id: 999, name: "Бот", lastname: "", status: "active", user_status: "offline", group: { type: "staff" }, department: [1] }, // 999 в base.excludeUsers
    { id: 2, name: "Пилот", lastname: "Нет", status: "active", user_status: "online", group: { type: "staff" }, department: [1] },
    { id: 3, name: "Клиент", lastname: "", status: "active", user_status: "online", group: { type: "user" }, department: [1] }, // не staff — отсекается
  ] } }]);
  const hde = createHde({ ...base, pilotUsers: "2", fetchImpl: f, now: () => 1000 });
  assert.deepEqual((await hde.listAllStaff()).map((u) => u.id), ["999", "2"]);
});

test("listAllStaff: бюджет действует (perMin=0 → e.code=budget)", async () => {
  const hde = createHde({ ...base, fetchImpl: fakeFetch([]), now: () => 1000, perMin: 0 });
  await assert.rejects(() => hde.listAllStaff(), (e) => e.code === "budget");
});
```

- [ ] **Step 2: Убедиться, что тесты падают**

Run: `node --experimental-sqlite --test --test-name-pattern="getFilters|listAllStaff" test/hde.test.js`
Expected: FAIL — первые два: `AssertionError` (фильтр не применился динамически); listAllStaff: `hde.listAllStaff is not a function`.

- [ ] **Step 3: Реализация**

В `backend/src/hde.js`:

1. Сигнатура фабрики — добавить `getFilters = null`:

```js
export function createHde({
  fetchImpl = fetch, baseUrl, authUser, authToken, departmentId, inWorkStatuses,
  staffGroups = "2", excludeUsers = "", pilotUsers = "", getFilters = null,
  now = () => Math.floor(Date.now() / 1000),
  perMin = 30, perDay = 1000, cooldownSec = 300,
}) {
```

2. Существующие `excludeSet`/`pilotSet` переименовать в `envExcludeSet`/`envPilotSet` и добавить резолвер (сразу после них):

```js
  // Фильтры резолвятся на КАЖДЫЙ вызов: getFilters (панель, живёт в SQLite)
  // имеет приоритет, env-значения — fallback для тестов и запуска без панели.
  function resolveFilters() {
    if (getFilters) {
      const f = getFilters() || {};
      return { excludeSet: f.excludeSet || new Set(), pilotSet: f.pilotSet || new Set() };
    }
    return { excludeSet: envExcludeSet, pilotSet: envPilotSet };
  }
```

3. `listSupportStaff` — использовать резолвер (заменить тело целиком):

```js
    async listSupportStaff() {
      const { excludeSet, pilotSet } = resolveFilters();
      let staff = [];
      for (let page = 1; page <= MAX_PAGES; page++) {
        const json = await call("staff", `/users/?group_list=${encodeURIComponent(staffGroups)}&page=${page}`);
        staff.push(...parseStaff(json, { departmentId, excludeSet }));
        const p = json.pagination || {};
        if (!p.total_pages || p.current_page >= p.total_pages) break;
      }
      // Пилотный режим: если задан allowlist — назначаем только перечисленным (тихая обкатка в проде).
      if (pilotSet.size) staff = staff.filter(function (u) { return pilotSet.has(u.id); });
      return staff;
    },
    // Полный список сотрудников для выбора в панели: БЕЗ exclude/pilot-фильтра
    // (иначе исключённого нельзя вернуть — его нет в списке). Вызывается только
    // по явному клику в панели; бюджеты и cooldown общего call() действуют.
    async listAllStaff() {
      const staff = [];
      for (let page = 1; page <= MAX_PAGES; page++) {
        const json = await call("staff", `/users/?group_list=${encodeURIComponent(staffGroups)}&page=${page}`);
        staff.push(...parseStaff(json, { departmentId, excludeSet: new Set() }));
        const p = json.pagination || {};
        if (!p.total_pages || p.current_page >= p.total_pages) break;
      }
      return staff;
    },
```

- [ ] **Step 4: Тесты зелёные**

Run: `node --experimental-sqlite --test test/hde.test.js`
Expected: PASS все (существующие env-тесты работают через fallback-ветку).

- [ ] **Step 5: Commit**

```bash
git add src/hde.js test/hde.test.js
git commit -m "feat(hde): динамический getFilters + listAllStaff для панели"
```

---

### Task 3: app.js — списки в PATCH /panel/settings и GET /panel/state

**Files:**
- Modify: `backend/src/app.js` (импорты; `/panel/state` строка ~74; `/panel/settings` строка ~93)
- Test: `backend/test/app.test.js`

**Interfaces:**
- Consumes: `getListSetting`, `setSetting` из Task 1.
- Produces: `PATCH /panel/settings` принимает `exclude_users`/`pilot_users` (массив `{id, name}`); `settings` в ответах PATCH и `/panel/state` содержит оба списка.

- [ ] **Step 1: Написать падающие тесты**

В `backend/test/app.test.js`:

```js
test("panel/settings: списки exclude/pilot сохраняются и отдаются в state", async () => {
  const db = openDb(":memory:");
  const app = makeApp(db);
  const res = await request(app).patch("/panel/settings").set("X-Plugin-Secret", SECRET)
    .send({ exclude_users: [{ id: "10", name: "Бот" }], pilot_users: [] }).expect(200);
  assert.deepEqual(res.body.settings.exclude_users, [{ id: "10", name: "Бот" }]);
  assert.deepEqual(res.body.settings.pilot_users, []);
  const st = await request(app).get("/panel/state").set("X-Plugin-Secret", SECRET).expect(200);
  assert.deepEqual(st.body.settings.exclude_users, [{ id: "10", name: "Бот" }]);
});

test("panel/settings: мусор в списках → 400, ничего не записано", async () => {
  const db = openDb(":memory:");
  const app = makeApp(db);
  await request(app).patch("/panel/settings").set("X-Plugin-Secret", SECRET)
    .send({ exclude_users: "10,20" }).expect(400); // не массив
  await request(app).patch("/panel/settings").set("X-Plugin-Secret", SECRET)
    .send({ exclude_users: [{ id: "abc" }] }).expect(400); // id не цифры
  await request(app).patch("/panel/settings").set("X-Plugin-Secret", SECRET)
    .send({ pilot_users: [{ name: "без id" }] }).expect(400);
  const st = await request(app).get("/panel/state").set("X-Plugin-Secret", SECRET).expect(200);
  assert.deepEqual(st.body.settings.exclude_users, []);
});

test("panel/settings: name обрезается до 100 символов, id нормализуется в строку", async () => {
  const db = openDb(":memory:");
  const app = makeApp(db);
  const res = await request(app).patch("/panel/settings").set("X-Plugin-Secret", SECRET)
    .send({ pilot_users: [{ id: 7, name: "x".repeat(150) }] }).expect(200);
  assert.equal(res.body.settings.pilot_users[0].id, "7");
  assert.equal(res.body.settings.pilot_users[0].name.length, 100);
});
```

- [ ] **Step 2: Убедиться, что тесты падают**

Run: `node --experimental-sqlite --test --test-name-pattern="списки|мусор в списках|обрезается" test/app.test.js`
Expected: FAIL — `settings.exclude_users` undefined; мусор проходит с 200.

- [ ] **Step 3: Реализация**

В `backend/src/app.js`:

1. Импорт дополнить: `getListSetting` из `./db.js`.
2. Перед `createApp` — валидатор:

```js
// Список кандидатов из панели: массив {id, name}. id — строка цифр (как ticket_id),
// name обрезается до 100 симв. null = невалидный ввод, вызывающий отвечает 400.
function normalizeUserList(v) {
  if (!Array.isArray(v)) return null;
  const out = [];
  for (const item of v) {
    if (!item || typeof item !== "object") return null;
    const id = String(item.id ?? "").trim();
    if (!/^\d{1,20}$/.test(id)) return null;
    out.push({ id, name: String(item.name ?? "").slice(0, 100) });
  }
  return out;
}
```

3. Вынести сборку настроек в хелпер внутри `createApp` (используется в двух местах):

```js
  function settingsPayload() {
    return {
      algorithm: getSetting(db, "algorithm", "round_robin"),
      enabled: getSetting(db, "enabled", "1") === "1",
      exclude_users: getListSetting(db, "exclude_users"),
      pilot_users: getListSetting(db, "pilot_users"),
    };
  }
```

В `/panel/state` и в ответе PATCH заменить инлайновый объект `settings` на `settingsPayload()`.

4. В `PATCH /panel/settings` (после обработки `enabled`):

```js
    // Валидируем ОБА списка до записи: частичная запись при мусоре во втором
    // ключе оставила бы настройки в неожиданном состоянии.
    const lists = {};
    for (const key of ["exclude_users", "pilot_users"]) {
      if (req.body && req.body[key] !== undefined) {
        const norm = normalizeUserList(req.body[key]);
        if (norm === null) return res.status(400).json({ error: `invalid ${key}` });
        lists[key] = norm;
      }
    }
    for (const [key, value] of Object.entries(lists)) setSetting(db, key, JSON.stringify(value));
```

Внимание: блок валидации ставить ДО `setSetting` алгоритма/enabled нельзя оставлять как есть — перенести обе существующие записи (`algorithm`, `enabled`) ПОСЛЕ валидации списков, чтобы 400 не записывал ничего:

```js
  app.patch("/panel/settings", (req, res) => {
    const { algorithm, enabled } = req.body || {};
    if (algorithm !== undefined && algorithm !== "round_robin" && algorithm !== "least_loaded") {
      return res.status(400).json({ error: "invalid algorithm" });
    }
    const lists = {};
    for (const key of ["exclude_users", "pilot_users"]) {
      if (req.body && req.body[key] !== undefined) {
        const norm = normalizeUserList(req.body[key]);
        if (norm === null) return res.status(400).json({ error: `invalid ${key}` });
        lists[key] = norm;
      }
    }
    if (algorithm !== undefined) setSetting(db, "algorithm", algorithm);
    // Прокси HDE.request может доставить тело form-urlencoded → enabled приходит строкой,
    // а "false"/"0" в JS truthy — без нормализации выключение молча включало бы обратно.
    if (enabled !== undefined) {
      const on = enabled === true || enabled === "1" || enabled === "true";
      setSetting(db, "enabled", on ? "1" : "0");
    }
    for (const [key, value] of Object.entries(lists)) setSetting(db, key, JSON.stringify(value));
    res.json({ now: now(), ok: true, settings: settingsPayload() });
  });
```

- [ ] **Step 4: Тесты зелёные**

Run: `node --experimental-sqlite --test test/app.test.js`
Expected: PASS все (существующие тесты settings не меняются — ответ лишь дополнен ключами).

- [ ] **Step 5: Commit**

```bash
git add src/app.js test/app.test.js
git commit -m "feat(app): exclude/pilot списки в panel/settings и panel/state"
```

---

### Task 4: app.js — GET /panel/staff

**Files:**
- Modify: `backend/src/app.js` (после `/panel/state`)
- Test: `backend/test/app.test.js`

**Interfaces:**
- Consumes: `hde.listAllStaff()` из Task 2.
- Produces: `GET /panel/staff` → `{now, staff: [{id, name, online}]}`; 503 `{error:"budget"}` при бюджете/cooldown; 502 при прочих ошибках HDE.

- [ ] **Step 1: Написать падающие тесты**

В `backend/test/app.test.js` — `stubHde` дополнить методом (сигнатура как у настоящего):

```js
function stubHde(over = {}) {
  return {
    listAllStaff: async () => [{ id: "1", name: "Анна И", online: true }],
    snapshot: () => ({ counters: { ticket: 0, staff: 0, load: 0, assign: 0, denied: 0 }, minuteWindow: 0, dayCount: 0, cooldownUntil: 0, lastOkTs: 0, lastError: null, budget: { perMin: 30, perDay: 1000 }, ...over }),
  };
}
```

Тесты:

```js
test("panel/staff: отдаёт полный список сотрудников", async () => {
  const db = openDb(":memory:");
  const res = await request(makeApp(db)).get("/panel/staff").set("X-Plugin-Secret", SECRET).expect(200);
  assert.deepEqual(res.body.staff, [{ id: "1", name: "Анна И", online: true }]);
  await request(makeApp(db)).get("/panel/staff").expect(401); // без секрета
});

test("panel/staff: budget → 503, прочая ошибка HDE → 502", async () => {
  const db = openDb(":memory:");
  const budgetHde = { ...stubHde(), listAllStaff: async () => { const e = new Error("лимит"); e.code = "budget"; throw e; } };
  const res1 = await request(makeApp(db, stubEngine(), budgetHde)).get("/panel/staff").set("X-Plugin-Secret", SECRET).expect(503);
  assert.equal(res1.body.error, "budget");
  const brokenHde = { ...stubHde(), listAllStaff: async () => { const e = new Error("HTTP 500"); e.code = "http"; throw e; } };
  await request(makeApp(db, stubEngine(), brokenHde)).get("/panel/staff").set("X-Plugin-Secret", SECRET).expect(502);
});
```

- [ ] **Step 2: Убедиться, что тесты падают**

Run: `node --experimental-sqlite --test --test-name-pattern="panel/staff" test/app.test.js`
Expected: FAIL — 404 вместо 200/503/502.

- [ ] **Step 3: Реализация**

В `backend/src/app.js` после `/panel/state`:

```js
  // Полный список сотрудников для выбора в панели. Вызов HDE происходит ТОЛЬКО
  // здесь, по явному клику в панели — фонового опроса нет (инвариант проекта).
  app.get("/panel/staff", async (req, res) => {
    try {
      const staff = await hde.listAllStaff();
      res.json({ now: now(), staff });
    } catch (e) {
      if (e.code === "budget" || e.code === "cooldown") return res.status(503).json({ error: "budget" });
      res.status(502).json({ error: String((e && e.message) || e) });
    }
  });
```

- [ ] **Step 4: Тесты зелёные**

Run: `node --experimental-sqlite --test test/app.test.js`
Expected: PASS все.

- [ ] **Step 5: Commit**

```bash
git add src/app.js test/app.test.js
git commit -m "feat(app): GET /panel/staff — список сотрудников для выбора в панели"
```

---

### Task 5: server.js — посев из env и проводка getFilters

**Files:**
- Modify: `backend/src/server.js` (строки 15-26)

**Interfaces:**
- Consumes: `seedListSetting`, `getListSetting` (Task 1), опция `getFilters` (Task 2).
- Produces: рабочая сборка; env `HDE_EXCLUDE_USERS`/`HDE_PILOT_USERS` теперь только посев.

Точечная проводка без собственной юнит-логики — вся логика покрыта тестами Task 1/2; проверка здесь — полный прогон и ручной smoke на VPS (Task 7).

- [ ] **Step 1: Реализация**

```js
import { openDb, getListSetting, seedListSetting } from "./db.js";
```

После `const db = openDb(...)`:

```js
// Однократный перенос списков из env в SQLite: дальше источник истины — БД
// (правится из панели). Пустой список в БД валиден и не пересеивается.
seedListSetting(db, "exclude_users", process.env.HDE_EXCLUDE_USERS || "");
seedListSetting(db, "pilot_users", process.env.HDE_PILOT_USERS || "");
```

В `createHde({...})` заменить строки `excludeUsers:`/`pilotUsers:` на:

```js
  getFilters: () => ({
    excludeSet: new Set(getListSetting(db, "exclude_users").map((u) => u.id)),
    pilotSet: new Set(getListSetting(db, "pilot_users").map((u) => u.id)),
  }),
```

- [ ] **Step 2: Полный прогон тестов**

Run: `npm test`
Expected: PASS все.

- [ ] **Step 3: Commit**

```bash
git add src/server.js
git commit -m "feat(server): посев списков из env в SQLite, фильтры hde из БД"
```

---

### Task 6: Панель — карточка «Кандидаты»

**Files:**
- Modify: `panel/plugin.html` (стили в `<style>`; разметка после карточки настроек, строка ~71; JS в `main()`)

**Interfaces:**
- Consumes: `st.settings.exclude_users` / `pilot_users` из `/panel/state` (Task 3); `GET /panel/staff` (Task 4); `PATCH /panel/settings` (Task 3).
- Produces: UI. Автотестов нет (vanilla JS в HDE-песочнице) — проверка ручная (Task 7).

- [ ] **Step 1: Стили** — добавить в конец `<style>`:

```css
  .asg-cand-row { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; margin: 6px 0; }
  .asg-chip-x { cursor: pointer; color: #94a0a6; margin-left: 5px; font-weight: 600; }
  .asg-chip-x:hover { color: #c0392b; }
  .asg-add { width: 26px; height: 26px; border: 1px solid #d5dce0; border-radius: 8px; background: #fff; color: #3a4a52; cursor: pointer; }
  .asg-add:hover { border-color: #00a5b5; color: #00a5b5; }
  #asg-picker { border-top: 1px solid #eef1f2; margin-top: 10px; padding-top: 10px; }
  .asg-pick-list { max-height: 220px; overflow-y: auto; margin: 8px 0; }
  .asg-pick-list label { display: flex; align-items: center; gap: 7px; padding: 3px 2px; cursor: pointer; }
  .asg-online { width: 8px; height: 8px; border-radius: 50%; background: #2eae4e; display: inline-block; }
  .asg-offline { width: 8px; height: 8px; border-radius: 50%; background: #ccd4d8; display: inline-block; }
  .asg-btn { border: 1px solid #d5dce0; border-radius: 8px; background: #fff; padding: 6px 14px; font: inherit; cursor: pointer; }
  .asg-btn-primary { background: #00a5b5; border-color: #00a5b5; color: #fff; }
```

- [ ] **Step 2: Разметка** — после карточки с `.asg-settings` (перед `#asg-problems`):

```html
  <div class="asg-card">
    <div class="asg-card-title">Кандидаты</div>
    <div class="asg-cand-row"><span class="asg-label">Не назначать:</span><span id="asg-exclude-chips"></span><button type="button" class="asg-add" id="asg-add-exclude" title="Добавить">+</button></div>
    <div class="asg-cand-row"><span class="asg-label">Пилот:</span><span id="asg-pilot-chips"></span><button type="button" class="asg-add" id="asg-add-pilot" title="Добавить">+</button><span id="asg-pilot-hint" class="asg-dim"></span></div>
    <div id="asg-picker" style="display:none"></div>
  </div>
```

- [ ] **Step 3: JS** — внутри `main()`, после объявления `render` дополнить, а обработчики повесить рядом с существующими:

В `render(st)` перед закрывающей скобкой добавить вызов `renderCand(st.settings);`, а рядом с `RESULT_RU` объявить состояние:

```js
  var CAND = { exclude_users: [], pilot_users: [] }; // текущие списки (последний state)
  var CAND_RU = { exclude_users: "Не назначать", pilot_users: "Пилот" };

  function renderCand(settings) {
    CAND.exclude_users = settings.exclude_users || [];
    CAND.pilot_users = settings.pilot_users || [];
    ["exclude_users", "pilot_users"].forEach(function (key) {
      var box = $(key === "exclude_users" ? "asg-exclude-chips" : "asg-pilot-chips");
      box.innerHTML = "";
      CAND[key].forEach(function (u) {
        var chip = document.createElement("span");
        chip.className = "asg-chip";
        chip.appendChild(document.createTextNode(u.name || ("id " + u.id)));
        var x = document.createElement("span");
        x.className = "asg-chip-x"; x.textContent = "×"; x.title = "Убрать";
        x.addEventListener("click", function () { removeCand(key, u.id); });
        chip.appendChild(x);
        box.appendChild(chip);
      });
    });
    $("asg-pilot-hint").textContent = CAND.pilot_users.length ? "" : "пилот выключен — назначаются все";
  }

  function patchCand(key, list) {
    var body = {}; body[key] = list;
    req("PATCH", "/panel/settings", body).then(load).catch(load);
  }
  function removeCand(key, id) {
    patchCand(key, CAND[key].filter(function (u) { return u.id !== id; }));
  }

  function openPicker(key) {
    var box = $("asg-picker");
    box.style.display = "block";
    box.textContent = "загрузка сотрудников…";
    req("GET", "/panel/staff").then(function (r) {
      var chosen = {};
      CAND[key].forEach(function (u) { chosen[u.id] = true; });
      box.innerHTML = '<div class="asg-card-title">' + esc(CAND_RU[key]) + ': выбор сотрудников</div>' +
        '<div class="asg-pick-list"></div>' +
        '<button type="button" class="asg-btn asg-btn-primary" id="asg-pick-save">Сохранить</button> ' +
        '<button type="button" class="asg-btn" id="asg-pick-cancel">Отмена</button>';
      var listEl = box.querySelector(".asg-pick-list");
      var staff = r.staff || [];
      // Люди из списка, которых нет в свежем staff (уволены/сменили группу) —
      // показываем тоже, иначе их нельзя снять галочкой.
      var known = {};
      staff.forEach(function (u) { known[u.id] = true; });
      var extra = CAND[key].filter(function (u) { return !known[u.id]; })
        .map(function (u) { return { id: u.id, name: u.name || ("id " + u.id), online: false }; });
      staff.concat(extra).forEach(function (u) {
        var label = document.createElement("label");
        var cb = document.createElement("input");
        cb.type = "checkbox"; cb.value = u.id; cb.checked = !!chosen[u.id];
        cb.setAttribute("data-name", u.name);
        label.appendChild(cb);
        var dot = document.createElement("span");
        dot.className = u.online ? "asg-online" : "asg-offline";
        label.appendChild(dot);
        label.appendChild(document.createTextNode(" " + (u.name || ("id " + u.id))));
        listEl.appendChild(label);
      });
      box.querySelector("#asg-pick-save").addEventListener("click", function () {
        var next = [];
        listEl.querySelectorAll("input:checked").forEach(function (cb) {
          next.push({ id: cb.value, name: cb.getAttribute("data-name") || "" });
        });
        box.style.display = "none";
        patchCand(key, next);
      });
      box.querySelector("#asg-pick-cancel").addEventListener("click", function () { box.style.display = "none"; });
    }).catch(function (e) {
      var msg = e && e.message ? String(e.message) : String(e);
      box.textContent = msg.indexOf("budget") >= 0 || msg.indexOf("503") >= 0
        ? "лимит запросов HDE — попробуйте позже"
        : "ошибка загрузки сотрудников: " + msg;
    });
  }
```

Рядом с существующими обработчиками (`asg-refresh` и т.д.):

```js
  $("asg-add-exclude").addEventListener("click", function () { openPicker("exclude_users"); });
  $("asg-add-pilot").addEventListener("click", function () { openPicker("pilot_users"); });
```

- [ ] **Step 4: Smoke локально** — открыть файл вне HDE, убедиться, что бейдж показывает «HDE API недоступен — плагин открыт вне HDE?» через 10 сек (значит, JS без синтакс-ошибок дошёл до fallback):

Run: `node -e "const s=require('fs').readFileSync('../panel/plugin.html','utf8');const m=s.match(/<script>([\s\S]*)<\/script>/);new Function(m[1]);console.log('syntax OK')"` (из `backend/`)
Expected: `syntax OK`.

- [ ] **Step 5: Commit**

```bash
git add ../panel/plugin.html
git commit -m "feat(panel): карточка «Кандидаты» — exclude/pilot списки из UI"
```

---

### Task 7: README, деплой, ручная проверка

**Files:**
- Modify: `README.md` (таблица переменных `.env`, строки ~90-91)

- [ ] **Step 1: README** — в таблице env у `HDE_EXCLUDE_USERS` и `HDE_PILOT_USERS` дописать в описание: «только начальный посев: при первом старте переносится в БД, дальше правится из панели (карточка "Кандидаты")». Добавить строку в раздел панели: списки кандидатов редактируются из панели без рестарта.

- [ ] **Step 2: Полный прогон**

Run: `npm test`
Expected: PASS все.

- [ ] **Step 3: Commit**

```bash
git add ../README.md
git commit -m "docs(readme): списки exclude/pilot управляются из панели"
```

- [ ] **Step 4: Деплой бекенда** (из корня репо; паттерн этой сессии):

```bash
cd backend && tar -cf - src test package.json package-lock.json | ssh -o BatchMode=yes config1 "tar -xf - -C /opt/hde-assign/backend && sudo -n systemctl restart hde-assign && sleep 1 && systemctl is-active hde-assign && curl -s http://127.0.0.1:3003/health"
```
Expected: `active` + `{"ok":true,...}`.

- [ ] **Step 5: Проверка посева на VPS** (секрет остаётся на сервере):

```bash
ssh -o BatchMode=yes config1 'S=$(grep "^PLUGIN_SECRET=" /opt/hde-assign/backend/.env | cut -d= -f2-); curl -s -H "X-Plugin-Secret: $S" http://127.0.0.1:3003/panel/state | grep -o "\"exclude_users\":\[[^]]*\]"'
```
Expected: массив с id из `HDE_EXCLUDE_USERS` прод-`.env` (имена пустые до первого выбора в панели).

- [ ] **Step 6: Панель** — вручную обновить содержимое плагина в админке HDE (скопировать новый `panel/plugin.html`), затем в панели: открыть выбор «+», убрать/вернуть сотрудника, убедиться, что чипы и подпись пилота обновляются.

---

## Self-review

- Покрытие спеки: хранение+посев (Task 1, 5), hde динамика+listAllStaff (Task 2), PATCH/state (Task 3), /panel/staff (Task 4), панель (Task 6), README/деплой (Task 7). Крайние случаи спеки: exclude∧pilot — поведение кода (exclude раньше pilot) покрыто тестом Task 2 (pilotSet применяется после parseStaff); битый JSON (Task 1); уволенные в списке — блок `extra` в Task 6.
- Плейсхолдеров нет; весь код в задачах полный.
- Типы согласованы: `getFilters()` → `{excludeSet, pilotSet}` (Task 2 = Task 5); списки `[{id, name}]` строками (Task 1 = Task 3 = Task 6); `listAllStaff()` → `[{id, name, online}]` (Task 2 = Task 4 = Task 6 stub).
