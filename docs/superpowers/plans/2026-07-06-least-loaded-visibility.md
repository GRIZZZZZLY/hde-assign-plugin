# Авто-статусы подсчёта нагрузки + бейджи нагрузки в панели — план реализации

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** «В работе» для `least_loaded` строится из живого справочника `GET /statuses/` (все минус закрытые), а панель показывает снимок нагрузки — бейдж «N в работе» у сотрудников.

**Architecture:** Вся логика статусов — внутри `hde.js` (`countInWork` меняется внутри, сигнатура прежняя → `engine.js` не трогается). Новый метод `countInWorkDetailed()` отдаёт counts + список использованных статусов для нового endpoint `GET /panel/load`. Панель тянет снимок только по явным действиям (кнопка / выбор Варианта 2).

**Tech Stack:** Node.js ≥ 22.5 (`node:sqlite`, флаг `--experimental-sqlite`), Express, `node:test` + `node:assert/strict`, supertest, vanilla JS в `panel/plugin.html` через `HDE.request`.

**Спека:** `docs/superpowers/specs/2026-07-06-least-loaded-visibility-design.md`.

## Global Constraints

- Все команды — из `backend/`; тесты: `node --experimental-sqlite --test` (или `npm test`).
- **Никогда не опрашивать HDE фоном** — вызовы только по событию (вебхук/очередь) или явному клику в панели.
- Бюджеты HDE: 30/мин, 1000/сут; превышение → `e.code="budget"`, вызов НЕ уходит; после 429 → `e.code="cooldown"`.
- `hde.js` `parse*` — единственное место маппинга ответов HDE; сигнатуры существующих методов не менять (`engine.js` зависит).
- Ловушка «страница логина»: HDE отвечает 200+HTML на несуществующий путь — `call()` уже валидирует JSON.
- Env-дефолты: `HDE_IN_WORK_STATUSES=open,6,v-processe` (обязательный, остаётся fallback), новый `HDE_CLOSED_STATUSES` — опциональный, дефолт `closed`.
- Панель: vanilla JS (ES5-стиль, `var`), русские тексты, после правок `panel/plugin.html` содержимое плагина в админке HDE обновляется вручную.
- Коммиты — после каждой задачи, сообщения в стиле репо: `feat(hde): …`, `feat(panel): …`, `docs(readme): …`.

---

### Task 0: LIVE-спайк `GET /statuses/`

**Files:**
- Modify: `docs/spike-results.md` (дописать секцию)

**Interfaces:**
- Produces: зафиксированный в `docs/spike-results.md` живой формат ответа `GET /statuses/` — имя поля идентификатора, имя поля названия, наличие/отсутствие признака «закрытый».

Требует доступа к живой инсталляции (значения из `backend/.env`). **Если доступа нет — задачу пропустить**: базовая реализация (Task 1–2) рассчитана на формат из исходного спайка и работает без этого результата.

- [ ] **Step 1: Выполнить живой запрос**

```bash
# значения взять из backend/.env: HDE_BASE_URL, HDE_AUTH_USER, HDE_AUTH_TOKEN
curl -sS -u "$HDE_AUTH_USER:$HDE_AUTH_TOKEN" -H "Accept: application/json" \
  "$HDE_BASE_URL/statuses/"
```

Expected: JSON с четырьмя статусами (`open`=«Открыто», `6`=«В ожидании», `v-processe`=«На удержании», `closed`=«Выполнено» — так было в исходном спайке).

- [ ] **Step 2: Зафиксировать ответ в docs/spike-results.md**

Дописать в `docs/spike-results.md` (в раздел про статусы, после строки «Статусы заявок инсталляции»):

```markdown
### LIVE-формат GET /statuses/ (2026-07-06)

- Тело: `{ data: <массив|объект> }` — вставить фактический ответ (сократив до 1-2 элементов).
- Поле идентификатора: `id` / `alias` — зафиксировать фактическое.
- Признак «закрытый»: есть/нет; если есть — имя поля и значения.
```

Заполнить фактическими данными из Step 1 (без плейсхолдеров).

- [ ] **Step 3: Свериться с базовой реализацией**

Базовая реализация Task 1 предполагает: элементы имеют поле `id`, признака закрытости нет (закрытые задаются env `HDE_CLOSED_STATUSES`).
- Если поле идентификатора другое (например `alias`) — в Task 1 в `parseStatuses` заменить `s.id` на фактическое поле.
- Если признак закрытости ЕСТЬ — в Task 1 в `parseStatuses` строку `closed: closed.has(String(s.id)),` заменить на `closed: closed.has(String(s.id)) || Boolean(s.<фактическое_поле>),` и добавить в тест `parseStatuses` кейс с флагом.

- [ ] **Step 4: Commit**

```bash
git add docs/spike-results.md
git commit -m "docs(spike): LIVE-формат GET /statuses/ для авто-списка статусов"
```

---

### Task 1: `parseStatuses` + `listStatuses` в hde.js

**Files:**
- Modify: `backend/src/hde.js`
- Test: `backend/test/hde.test.js`

**Interfaces:**
- Consumes: `call(kind, path)` — существующий внутренний транспорт hde.js с бюджетами.
- Produces:
  - `export function parseStatuses(json, closedSet)` → `[{ id: string, name: string, closed: boolean }]`
  - метод `hde.listStatuses()` → `Promise<[{ id, name, closed }]>`
  - опция фабрики `createHde({ ..., closedStatuses = "closed" })`

- [ ] **Step 1: Написать падающие тесты**

В конец `backend/test/hde.test.js` (импорт дополнить: `import { createHde, parseStaff, parseDepartments, parseStatuses } from "../src/hde.js";`):

```js
test("parseStatuses: data-массив и data-объект, name строкой и {ru}, closed по set", () => {
  assert.deepEqual(
    parseStatuses({ data: [{ id: "open", name: "Открыто" }, { id: "closed", name: "Выполнено" }] }, new Set(["closed"])),
    [{ id: "open", name: "Открыто", closed: false }, { id: "closed", name: "Выполнено", closed: true }]
  );
  assert.deepEqual(
    parseStatuses({ data: { 6: { id: 6, name: { ru: "В ожидании" } } } }, new Set()),
    [{ id: "6", name: "В ожидании", closed: false }]
  );
  assert.deepEqual(parseStatuses({}, new Set()), []);
});

test("listStatuses: зовёт /statuses/, closed по дефолту HDE_CLOSED_STATUSES=closed, бюджет действует", async () => {
  const f = fakeFetch([{ status: 200, body: { data: [
    { id: "open", name: "Открыто" }, { id: "closed", name: "Выполнено" },
  ] } }]);
  const hde = createHde({ ...base, fetchImpl: f, now: () => 1000 });
  assert.deepEqual(await hde.listStatuses(), [
    { id: "open", name: "Открыто", closed: false },
    { id: "closed", name: "Выполнено", closed: true },
  ]);
  assert.ok(f.calls[0].url.includes("/statuses/"));
  const hde2 = createHde({ ...base, fetchImpl: fakeFetch([]), now: () => 1000, perMin: 0 });
  await assert.rejects(() => hde2.listStatuses(), (e) => e.code === "budget");
});

test("listStatuses: closedStatuses из опции переопределяет дефолт", async () => {
  const f = fakeFetch([{ status: 200, body: { data: [
    { id: "closed", name: "Выполнено" }, { id: "archived", name: "Архив" },
  ] } }]);
  const hde = createHde({ ...base, closedStatuses: "closed,archived", fetchImpl: f, now: () => 1000 });
  assert.deepEqual((await hde.listStatuses()).map((s) => s.closed), [true, true]);
});
```

- [ ] **Step 2: Убедиться, что тесты падают**

Run (из `backend/`): `node --experimental-sqlite --test --test-name-pattern="parseStatuses|listStatuses" test/hde.test.js`
Expected: FAIL — `parseStatuses` не экспортируется / `hde.listStatuses is not a function`.

- [ ] **Step 3: Реализация в hde.js**

3a. В сигнатуру `createHde` (строка ~12, после `inWorkStatuses,`) добавить опцию:

```js
  fetchImpl = fetch, baseUrl, authUser, authToken, departmentId, inWorkStatuses,
  closedStatuses = "closed",
```

3b. После блока `envPilotSet` (строка ~27) добавить:

```js
  // Закрытые статусы (env HDE_CLOSED_STATUSES, csv) — НЕ «в работе». Список «в работе»
  // строится динамически: все статусы из GET /statuses/ минус эти. Закрытые меняются
  // на порядок реже рабочих — env здесь допустим (решение спеки 2026-07-06).
  const envClosedSet = new Set(
    String(closedStatuses || "").split(",").map((s) => s.trim()).filter(Boolean)
  );
```

3c. Перед `return {` (строка ~113) добавить внутреннюю функцию:

```js
  // Справочник статусов: countInWork строит по нему авто-список «в работе»,
  // панель получает его через countInWorkDetailed. kind="load" — это часть подсчёта нагрузки.
  async function fetchStatuses() {
    return parseStatuses(await call("load", `/statuses/`), envClosedSet);
  }
```

3d. В возвращаемый объект (рядом с `listDepartments`) добавить метод:

```js
    // Справочник статусов инсталляции. Бюджеты общего call() действуют.
    async listStatuses() {
      return fetchStatuses();
    },
```

3e. В секцию `parse*` (после `parseDepartments`, строка ~220) добавить экспорт:

```js
// GET /statuses/ — исходный спайк: open=«Открыто», 6=«В ожидании», v-processe=«На удержании»,
// closed=«Выполнено». Формат элементов терпим, как parseDepartments: data-массив И
// data-объект, name строкой и объектом {ru}. Закрытость — по closedSet (env HDE_CLOSED_STATUSES);
// если LIVE-спайк (docs/spike-results.md) нашёл флаг закрытости — добавить его сюда по Task 0 Step 3.
export function parseStatuses(json, closedSet) {
  const raw = json && json.data ? json.data : [];
  const list = Array.isArray(raw) ? raw : Object.values(raw);
  const closed = closedSet || new Set();
  return list.map((s) => ({
    id: String(s.id),
    name: typeof s.name === "string" ? s.name : ((s.name && (s.name.ru || Object.values(s.name)[0])) || ""),
    closed: closed.has(String(s.id)),
  }));
}
```

- [ ] **Step 4: Тесты зелёные**

Run: `node --experimental-sqlite --test --test-name-pattern="parseStatuses|listStatuses" test/hde.test.js`
Expected: PASS (3 новых теста). Затем весь файл: `node --experimental-sqlite --test test/hde.test.js` — PASS без регрессий.

- [ ] **Step 5: Commit**

```bash
git add backend/src/hde.js backend/test/hde.test.js
git commit -m "feat(hde): listStatuses + parseStatuses — справочник статусов с признаком закрытости"
```

---

### Task 2: `countInWork` — авто-`status_list` + `countInWorkDetailed` + env

**Files:**
- Modify: `backend/src/hde.js`
- Modify: `backend/src/server.js`
- Modify: `backend/.env.example`
- Test: `backend/test/hde.test.js`

**Interfaces:**
- Consumes: `fetchStatuses()` из Task 1.
- Produces:
  - `hde.countInWork()` → `Promise<{ [userId: string]: number }>` — сигнатура и формат ПРЕЖНИЕ (engine.js не трогается);
  - `hde.countInWorkDetailed()` → `Promise<{ counts: { [userId]: number }, statusesUsed: string[] }>` — для `GET /panel/load` (Task 3).

- [ ] **Step 1: Написать падающие тесты**

В конец `backend/test/hde.test.js`:

```js
test("countInWork: status_list строится из /statuses/ минус закрытые", async () => {
  const f = fakeFetch([
    { status: 200, body: { data: [
      { id: "open", name: "Открыто" }, { id: "new-status", name: "Новый" }, { id: "closed", name: "Выполнено" },
    ] } },
    { status: 200, body: { data: { 10: { owner_id: 1 } } } },
  ]);
  const hde = createHde({ ...base, fetchImpl: f, now: () => 1000 });
  assert.deepEqual(await hde.countInWork(), { 1: 1 });
  assert.ok(f.calls[0].url.includes("/statuses/"));
  assert.ok(f.calls[1].url.includes(`status_list=${encodeURIComponent("open,new-status")}`));
});

test("countInWork: ошибка /statuses/ (HTTP 500) → fallback на env-список, подсчёт живёт", async () => {
  const f = fakeFetch([
    { status: 500, body: {} },
    { status: 200, body: { data: { 10: { owner_id: 1 } } } },
  ]);
  const hde = createHde({ ...base, fetchImpl: f, now: () => 1000 });
  assert.deepEqual(await hde.countInWork(), { 1: 1 });
  assert.ok(f.calls[1].url.includes(`status_list=${encodeURIComponent("open,6,v-processe")}`));
});

test("countInWork: пустой справочник статусов → fallback на env-список", async () => {
  const f = fakeFetch([
    { status: 200, body: { data: [] } },
    { status: 200, body: { data: {} } },
  ]);
  const hde = createHde({ ...base, fetchImpl: f, now: () => 1000 });
  await hde.countInWork();
  assert.ok(f.calls[1].url.includes(`status_list=${encodeURIComponent("open,6,v-processe")}`));
});

test("countInWork: budget до /statuses/ пробрасывается (тикет должен уйти в очередь)", async () => {
  const hde = createHde({ ...base, fetchImpl: fakeFetch([]), now: () => 1000, perMin: 0 });
  await assert.rejects(() => hde.countInWork(), (e) => e.code === "budget");
});

test("countInWork: 429 на /statuses/ → cooldown пробрасывается, до /tickets/ не доходим", async () => {
  const f = fakeFetch([{ status: 429, body: {} }]);
  const hde = createHde({ ...base, fetchImpl: f, now: () => 1000 });
  await assert.rejects(() => hde.countInWork(), (e) => e.code === "cooldown");
  assert.equal(f.calls.length, 1);
});

test("countInWorkDetailed: counts + statusesUsed", async () => {
  const f = fakeFetch([
    { status: 200, body: { data: [{ id: "open", name: "Открыто" }, { id: "closed", name: "Выполнено" }] } },
    { status: 200, body: { data: { 10: { owner_id: 2 } } } },
  ]);
  const hde = createHde({ ...base, fetchImpl: f, now: () => 1000 });
  assert.deepEqual(await hde.countInWorkDetailed(), { counts: { 2: 1 }, statusesUsed: ["open"] });
});
```

- [ ] **Step 2: Обновить два существующих теста (первый вызов теперь `/statuses/`)**

2a. Тест `"countInWork: группирует по owner_id (плоско, data — объект), ходит по страницам"` — заменить целиком на:

```js
test("countInWork: группирует по owner_id (плоско, data — объект), ходит по страницам", async () => {
  const f = fakeFetch([
    { status: 200, body: { data: [{ id: "open", name: "Открыто" }] } }, // справочник статусов
    { status: 200, body: { data: { 10: { owner_id: 1 }, 11: { owner_id: 1 }, 12: { owner_id: 2 } }, pagination: { current_page: 1, total_pages: 2 } } },
    { status: 200, body: { data: { 13: { owner_id: 2 }, 14: { owner_id: 0 }, 15: { owner_id: null } }, pagination: { current_page: 2, total_pages: 2 } } },
  ]);
  const hde = createHde({ ...base, fetchImpl: f, now: () => 1000 });
  assert.deepEqual(await hde.countInWork(), { 1: 2, 2: 2 });
  assert.equal(f.calls.length, 3);
  assert.ok(f.calls[1].url.includes("/tickets/?department_list=1"));
  assert.ok(f.calls[1].url.includes("page=1"));
  assert.ok(f.calls[2].url.includes("page=2"));
});
```

2b. Тест `"getFilters.departmentCsv: динамический пул фильтрует staff и попадает в countInWork"` — заменить последние три строки тела (от `const f = fakeFetch(...)` до конца) на:

```js
  const f = fakeFetch([
    staffPage,
    { status: 200, body: { data: [{ id: "open", name: "Открыто" }] } }, // справочник статусов
    { status: 200, body: { data: {} } },
  ]);
  const hde = createHde({ ...base, excludeUsers: "", fetchImpl: f, now: () => 1000,
    getFilters: () => ({ excludeSet: new Set(), pilotSet: new Set(), departmentCsv: "3" }) });
  assert.deepEqual((await hde.listSupportStaff()).map((u) => u.id), ["2"]); // base.departmentId="1" переопределён
  await hde.countInWork();
  assert.ok(f.calls[2].url.includes("department_list=3"));
```

- [ ] **Step 3: Убедиться, что новые тесты падают**

Run: `node --experimental-sqlite --test --test-name-pattern="countInWork" test/hde.test.js`
Expected: FAIL — status_list всё ещё из env, `countInWorkDetailed is not a function`.

- [ ] **Step 4: Реализация в hde.js**

Заменить существующий метод `countInWork()` (строки ~148–161) на внутреннюю функцию + два публичных метода.

4a. Рядом с `fetchStatuses()` (перед `return {`) добавить:

```js
  // Подсчёт нагрузки. Свежий справочник статусов на КАЖДЫЙ подсчёт (спека 2026-07-06,
  // Подход 1): «в работе» = все статусы минус закрытые — новый статус в HDE не становится
  // невидимой нагрузкой. budget/cooldown пробрасываются (вызывающий кладёт тикет в очередь);
  // прочие ошибки справочника не валят назначение — fallback на env-список
  // HDE_IN_WORK_STATUSES (lastError уже записан внутри call()).
  async function countInWorkDetailed() {
    const { departmentCsv } = resolveFilters();
    let statusCsv = inWorkStatuses;
    try {
      const open = (await fetchStatuses()).filter((s) => !s.closed).map((s) => s.id);
      if (open.length) statusCsv = open.join(",");
    } catch (e) {
      if (e.code === "budget" || e.code === "cooldown") throw e;
    }
    const counts = {};
    for (let page = 1; page <= MAX_PAGES; page++) {
      const json = await call(
        "load",
        `/tickets/?department_list=${encodeURIComponent(departmentCsv)}&status_list=${encodeURIComponent(statusCsv)}&page=${page}`
      );
      mergeLoad(counts, json);
      const p = json.pagination || {};
      if (!p.total_pages || p.current_page >= p.total_pages) break;
    }
    return { counts, statusesUsed: statusCsv.split(",") };
  }
```

4b. В возвращаемом объекте на месте старого `countInWork()`:

```js
    async countInWork() {
      return (await countInWorkDetailed()).counts;
    },
    // Для GET /panel/load: counts + какие статусы реально участвовали в подсчёте.
    // Отдельный метод, чтобы не менять сигнатуру countInWork (от неё зависит engine.js).
    countInWorkDetailed,
```

- [ ] **Step 5: Тесты зелёные**

Run: `node --experimental-sqlite --test test/hde.test.js`
Expected: PASS, включая оба обновлённых старых теста.

- [ ] **Step 6: Прокинуть env в server.js и .env.example**

6a. `backend/src/server.js`: в аргументы `createHde` (рядом со строкой `inWorkStatuses: process.env.HDE_IN_WORK_STATUSES,`) добавить:

```js
  closedStatuses: process.env.HDE_CLOSED_STATUSES,
```

(`undefined` → сработает дефолт `"closed"` в фабрике; в массив `REQUIRED` НЕ добавлять — переменная опциональная.)

6b. `backend/.env.example`: после строки `HDE_IN_WORK_STATUSES=open,6,v-processe` добавить:

```bash
# Закрытые статусы (НЕ «в работе»), csv. Список «в работе» строится автоматически:
# все статусы из GET /statuses/ минус эти; HDE_IN_WORK_STATUSES — fallback при ошибке справочника.
HDE_CLOSED_STATUSES=closed
```

- [ ] **Step 7: Весь прогон + commit**

Run (из `backend/`): `npm test`
Expected: PASS — все файлы, включая `engine.test.js` (мок `countInWork` совместим — сигнатура не менялась).

```bash
git add backend/src/hde.js backend/src/server.js backend/.env.example backend/test/hde.test.js
git commit -m "feat(hde): status_list countInWork строится из GET /statuses/ минус закрытые"
```

---

### Task 3: endpoint `GET /panel/load`

**Files:**
- Modify: `backend/src/app.js`
- Test: `backend/test/app.test.js`

**Interfaces:**
- Consumes: `hde.countInWorkDetailed()` → `{ counts, statusesUsed }` (Task 2).
- Produces: `GET /panel/load` (за `X-Plugin-Secret`) → `200 { now, counts, statusesUsed }` | `503 {error:"budget"}` | `502 {error}` — контракт для панели (Task 4).

- [ ] **Step 1: Написать падающие тесты**

1a. В `backend/test/app.test.js` дополнить `stubHde` (внутрь возвращаемого объекта, рядом с `listDepartments`):

```js
    countInWorkDetailed: async () => ({ counts: { 1: 3 }, statusesUsed: ["open", "6"] }),
```

1b. В конец файла:

```js
test("panel/load: снимок нагрузки; 401 без секрета", async () => {
  const db = openDb(":memory:");
  const res = await request(makeApp(db)).get("/panel/load").set("X-Plugin-Secret", SECRET).expect(200);
  assert.deepEqual(res.body.counts, { 1: 3 });
  assert.deepEqual(res.body.statusesUsed, ["open", "6"]);
  await request(makeApp(db)).get("/panel/load").expect(401);
});

test("panel/load: budget → 503, прочая ошибка HDE → 502", async () => {
  const db = openDb(":memory:");
  const budgetHde = { ...stubHde(), countInWorkDetailed: async () => { const e = new Error("лимит"); e.code = "budget"; throw e; } };
  const r1 = await request(makeApp(db, stubEngine(), budgetHde)).get("/panel/load").set("X-Plugin-Secret", SECRET).expect(503);
  assert.equal(r1.body.error, "budget");
  const brokenHde = { ...stubHde(), countInWorkDetailed: async () => { const e = new Error("HTTP 500"); e.code = "http"; throw e; } };
  await request(makeApp(db, stubEngine(), brokenHde)).get("/panel/load").set("X-Plugin-Secret", SECRET).expect(502);
});
```

- [ ] **Step 2: Убедиться, что тесты падают**

Run: `node --experimental-sqlite --test --test-name-pattern="panel/load" test/app.test.js`
Expected: FAIL — 404 вместо 200 (endpoint не существует).

- [ ] **Step 3: Реализация в app.js**

После блока `app.get("/panel/departments", ...)` добавить:

```js
  // Снимок нагрузки для бейджей «N в работе» в панели. Вызов HDE происходит ТОЛЬКО
  // здесь, по явному действию в панели (кнопка / выбор Варианта 2) — фонового опроса нет.
  app.get("/panel/load", async (req, res) => {
    try {
      const { counts, statusesUsed } = await hde.countInWorkDetailed();
      res.json({ now: now(), counts, statusesUsed });
    } catch (e) {
      if (e.code === "budget" || e.code === "cooldown") return res.status(503).json({ error: "budget" });
      res.status(502).json({ error: String((e && e.message) || e) });
    }
  });
```

- [ ] **Step 4: Тесты зелёные**

Run: `node --experimental-sqlite --test test/app.test.js`
Expected: PASS без регрессий.

- [ ] **Step 5: Commit**

```bash
git add backend/src/app.js backend/test/app.test.js
git commit -m "feat(app): GET /panel/load — снимок нагрузки для бейджей панели"
```

---

### Task 4: панель — бейджи нагрузки, кнопка, автозагрузка при Варианте 2

**Files:**
- Modify: `panel/plugin.html`

**Interfaces:**
- Consumes: `GET /panel/load` → `{ now, counts: {userId: n}, statusesUsed }`, ошибки 503/502 (Task 3); существующие `req()`, `renderCand()`, `openPicker()`, `saveSettings(body, okMsg, pendingEls, onOk)`, `CAND`, `$()`.
- Produces: UI-состояние `LOADCOUNTS` (снимок нагрузки) и функция `loadCounts()`.

Автотестов на панель в проекте нет — проверка ручная (Step 7).

- [ ] **Step 1: CSS — класс бейджа**

После строки `.asg-chip { ... }` добавить:

```css
  .asg-count { font-weight: 600; color: #00a5b5; }
```

- [ ] **Step 2: HTML — кнопка и подпись времени снимка**

Заменить строку `<div class="asg-card-title">Сотрудники</div>` на:

```html
    <div class="asg-card-title">Сотрудники
      <button type="button" class="asg-btn" id="asg-load-btn" style="margin-left:8px; font-size:12px; padding:4px 10px; font-weight:400;">Обновить нагрузку</button>
      <span id="asg-load-info" class="asg-dim" style="font-weight:400; font-size:12px;"></span>
    </div>
```

- [ ] **Step 3: JS — состояние снимка и хелпер бейджа**

После строки `var CAND_RU = { ... };` добавить:

```js
  // Снимок нагрузки {userId: n}. null — снимка ещё не было (бейджи не показываются).
  // Обновляется ТОЛЬКО явными действиями (кнопка / выбор Варианта 2) — фонового опроса нет.
  var LOADCOUNTS = null;
  function countBadgeEl(id) { // span «· N в работе» или null, пока снимка нет
    if (!LOADCOUNTS) return null;
    var cnt = document.createElement("span");
    cnt.className = "asg-count";
    cnt.textContent = " · " + (LOADCOUNTS[id] || 0) + " в работе";
    return cnt;
  }
```

- [ ] **Step 4: JS — бейджи на чипах пилотного пула и в пикере**

4a. В `renderCand`, после `chip.appendChild(document.createTextNode(u.name || ("id " + u.id)));` добавить:

```js
        if (key === "pilot_users") { // exclude-чипы без бейджа: исключённые не участвуют в распределении
          var cnt = countBadgeEl(u.id);
          if (cnt) chip.appendChild(cnt);
        }
```

4b. В `openPicker` → `addRow`, после `label.appendChild(stx);` добавить:

```js
        var cnt = countBadgeEl(u.id);
        if (cnt) label.appendChild(cnt);
```

- [ ] **Step 5: JS — функция loadCounts и кнопка**

После функции `load()` добавить:

```js
  // Снимок нагрузки: цифры «N в работе» на момент запроса, сами не обновляются.
  function loadCounts() {
    var b = $("asg-load-btn");
    if (b.disabled) return;
    b.disabled = true; b.classList.add("asg-pending");
    $("asg-load-info").textContent = "загрузка…";
    return req("GET", "/panel/load").then(function (r) {
      LOADCOUNTS = r.counts || {};
      $("asg-load-info").textContent = "нагрузка на " + new Date().toLocaleTimeString();
      renderCand({ exclude_users: CAND.exclude_users, pilot_users: CAND.pilot_users });
    }).catch(function (e) {
      var msg = e && e.message ? String(e.message) : String(e);
      $("asg-load-info").textContent = (msg.indexOf("budget") >= 0 || msg.indexOf("503") >= 0)
        ? "лимит запросов HDE — попробуйте позже"
        : "нагрузка не загрузилась: " + msg;
    }).then(function () { b.disabled = false; b.classList.remove("asg-pending"); });
  }
  $("asg-load-btn").addEventListener("click", loadCounts);
```

- [ ] **Step 6: JS — автозагрузка при выборе Варианта 2**

В обработчике клика сегмент-кнопок заменить вызов `saveSettings(...)` на:

```js
        var alg = btn.getAttribute("data-alg");
        saveSettings({ algorithm: alg }, "Режим: " + btn.textContent, [$("asg-seg")],
          alg === "least_loaded" ? loadCounts : null);
```

(`saveSettings` уже принимает `onOk` четвёртым аргументом — вызывается только при успешном сохранении.)

- [ ] **Step 7: Ручная проверка**

Локально: `cd backend && npm test` (PASS), затем `npm start` и `curl -s -H "X-Plugin-Secret: $PLUGIN_SECRET" http://127.0.0.1:$PORT/panel/load` (порт — из `backend/.env`) — JSON с `counts`.
В админке HDE (после ручного обновления содержимого плагина):
1. Клик «Вариант 2 — справедливость» → тост «Режим: …», в карточке «Сотрудники» появляется «нагрузка на ЧЧ:ММ», у пилотных чипов и в пикере (+) — бейджи «· N в работе».
2. Кнопка «Обновить нагрузку» обновляет время и цифры; двойной клик не даёт второй запрос (кнопка disabled).
3. При 503 (бюджет) — подпись «лимит запросов HDE — попробуйте позже», панель живая.
4. «Вариант 1» — автозагрузки нет, кнопка работает.

- [ ] **Step 8: Commit**

```bash
git add panel/plugin.html
git commit -m "feat(panel): бейджи «N в работе» + кнопка «Обновить нагрузку», автозагрузка при Варианте 2"
```

---

### Task 5: документация

**Files:**
- Modify: `README.md`
- Modify: `CLAUDE.md`

**Interfaces:**
- Consumes: фактическое поведение из Task 1–4.
- Produces: актуальные README (env-таблица, endpoints, описание Варианта 2) и CLAUDE.md (ключевые факты hde.js).

- [ ] **Step 1: README.md**

1a. В таблицу env (после строки `HDE_IN_WORK_STATUSES`) добавить:

```markdown
| `HDE_CLOSED_STATUSES` | Нет (дефолт `closed`) | CSV закрытых статусов — НЕ «в работе»; рабочий список строится из `GET /statuses/` автоматически | `closed` |
```

1b. В строке про `HDE_IN_WORK_STATUSES` уточнить роль: заменить описание на `Fallback-CSV статусов «в работе» — используется, если GET /statuses/ недоступен`.

1c. В перечень panel-endpoints добавить `GET /panel/load — снимок нагрузки {userId: n} для бейджей (вызов HDE только по действию в панели)`.

1d. В описание Варианта 2 (least_loaded) добавить абзац: «"В работе" считается по всем статусам инсталляции, кроме закрытых (`HDE_CLOSED_STATUSES`): справочник статусов запрашивается заново при каждом подсчёте — новый статус в HDE не становится невидимой нагрузкой».

- [ ] **Step 2: CLAUDE.md**

В инварианте про `hde.js parse*` (раздел «Инварианты») дополнить перечень ключевых фактов: после «сотрудник онлайн ⇔ `user_status === "online"`» добавить «; `status_list` для `countInWork` строится из `GET /statuses/` минус `HDE_CLOSED_STATUSES`, env `HDE_IN_WORK_STATUSES` — fallback при ошибке справочника».

- [ ] **Step 3: Commit**

```bash
git add README.md CLAUDE.md
git commit -m "docs: авто-статусы подсчёта нагрузки, endpoint /panel/load, env HDE_CLOSED_STATUSES"
```
