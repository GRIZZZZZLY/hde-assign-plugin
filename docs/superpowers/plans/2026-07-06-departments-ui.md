# Департаменты в панели — план реализации

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Пул департаментов виден и редактируется из панели; выбор кандидатов сгруппирован по департаментам.

**Architecture:** `department_ids` в `settings` (посев из env), динамический `departmentCsv` через `getFilters` в `hde.js` (фильтр staff + URL countInWork), новый `listDepartments()`, endpoint `GET /panel/departments`, карточка в панели.

**Tech Stack:** как весь проект.

**Спека:** `docs/superpowers/specs/2026-07-06-departments-ui-design.md`

## Global Constraints

- Команды из `backend/`; лимиты/инварианты HDE (никакого фона, бюджеты) неизменны.
- Пустой пул департаментов запрещён в PATCH; env-fallback в `hde.js` при пустой БД.
- id — строки цифр; name ≤ 100 симв.

---

### Task 1: hde.js — departmentCsv, department у staff, listDepartments

**Files:** Modify `backend/src/hde.js`; Test `backend/test/hde.test.js`.

**Interfaces:** Produces: `getFilters()` может возвращать `departmentCsv`; `parseStaff` отдаёт `department: string[]`; `hde.listDepartments()` → `[{id, name}]`; export `parseDepartments(json)`.

- [ ] Step 1 (RED) — тесты:

```js
test("getFilters.departmentCsv: динамический пул фильтрует staff и попадает в countInWork", async () => {
  const staffPage = { status: 200, body: { data: [
    { id: 1, name: "Анна", lastname: "И", status: "active", user_status: "online", group: { type: "staff" }, department: [1] },
    { id: 2, name: "Борис", lastname: "П", status: "active", user_status: "online", group: { type: "staff" }, department: [3] },
  ] } };
  const f = fakeFetch([staffPage, { status: 200, body: { data: {} } }]);
  const hde = createHde({ ...base, excludeUsers: "", fetchImpl: f, now: () => 1000,
    getFilters: () => ({ excludeSet: new Set(), pilotSet: new Set(), departmentCsv: "3" }) });
  assert.deepEqual((await hde.listSupportStaff()).map((u) => u.id), ["2"]); // base.departmentId="1" переопределён
  await hde.countInWork();
  assert.ok(f.calls[1].url.includes("department_list=3"));
});

test("parseStaff: отдаёт департаменты сотрудника строками", () => {
  const out = parseStaff({ data: [
    { id: 4, name: "Живой", lastname: "С", status: "active", user_status: "online", group: { type: "staff" }, department: [1, 2] },
  ] }, { departmentId: "1", excludeSet: new Set() });
  assert.deepEqual(out[0].department, ["1", "2"]);
});

test("parseDepartments: data-массив и data-объект, name строкой и {ru}", () => {
  assert.deepEqual(parseDepartments({ data: [{ id: 1, name: "Поддержка" }] }), [{ id: "1", name: "Поддержка" }]);
  assert.deepEqual(parseDepartments({ data: { 2: { id: 2, name: { ru: "Оборудование" } } } }), [{ id: "2", name: "Оборудование" }]);
  assert.deepEqual(parseDepartments({}), []);
});

test("listDepartments: зовёт /departments/ и учитывает бюджет", async () => {
  const f = fakeFetch([{ status: 200, body: { data: [{ id: 1, name: "Поддержка" }] } }]);
  const hde = createHde({ ...base, fetchImpl: f, now: () => 1000 });
  assert.deepEqual(await hde.listDepartments(), [{ id: "1", name: "Поддержка" }]);
  assert.ok(f.calls[0].url.includes("/departments/"));
  const hde2 = createHde({ ...base, fetchImpl: fakeFetch([]), now: () => 1000, perMin: 0 });
  await assert.rejects(() => hde2.listDepartments(), (e) => e.code === "budget");
});
```

(импорт `parseDepartments` добавить к `createHde` в шапке файла тестов; `parseStaff` уже мог не импортироваться — добавить.)

- [ ] Step 2: RED (нет departmentCsv/parseDepartments).
- [ ] Step 3: реализация.

`resolveFilters` возвращает и департаменты (env-fallback):

```js
  function resolveFilters() {
    if (getFilters) {
      const f = getFilters() || {};
      return {
        excludeSet: f.excludeSet || new Set(),
        pilotSet: f.pilotSet || new Set(),
        departmentCsv: f.departmentCsv || departmentId,
      };
    }
    return { excludeSet: envExcludeSet, pilotSet: envPilotSet, departmentCsv: departmentId };
  }
```

`listSupportStaff`/`listAllStaff`: `const { excludeSet, pilotSet, departmentCsv } = resolveFilters();` и `parseStaff(json, { departmentId: departmentCsv, excludeSet })`. `countInWork`: `const { departmentCsv } = resolveFilters();` и `department_list=${encodeURIComponent(departmentCsv)}`.

`parseStaff` map дополнить: `department: (Array.isArray(u.department) ? u.department : []).map(String),`.

Новое (метод + парсер):

```js
    // Справочник департаментов для панели (управление пулом). Только по клику.
    async listDepartments() {
      return parseDepartments(await call("staff", `/departments/`));
    },
```

```js
// GET /departments/ живьём не проверен: терпим data-массив И data-объект
// (ловушка /tickets/), name строкой и объектом {ru} (как group.name у юзеров).
export function parseDepartments(json) {
  const raw = json && json.data ? json.data : [];
  const list = Array.isArray(raw) ? raw : Object.values(raw);
  return list.map((d) => ({
    id: String(d.id),
    name: typeof d.name === "string" ? d.name : ((d.name && (d.name.ru || Object.values(d.name)[0])) || ""),
  }));
}
```

- [ ] Step 4: `npm test` PASS. Step 5: commit `feat(hde): динамический пул департаментов + listDepartments`.

### Task 2: server.js — посев и проводка

**Files:** Modify `backend/src/server.js`.

- [ ] Посев: `seedListSetting(db, "department_ids", process.env.HDE_DEPARTMENT_ID || "");`
- [ ] `getFilters` дополнить:

```js
    departmentCsv: getListSetting(db, "department_ids").map((u) => u.id).join(","),
```

(пустая строка → fallback на env внутри `resolveFilters`).

- [ ] `npm test` PASS; commit `feat(server): пул департаментов из БД`.

### Task 3: app.js — PATCH department_ids + GET /panel/departments

**Files:** Modify `backend/src/app.js`; Test `backend/test/app.test.js`.

- [ ] Step 1 (RED) — тесты (stubHde дополнить `listDepartments: async () => [{ id: "1", name: "Поддержка" }]`):

```js
test("panel/settings: department_ids сохраняется; пустой пул и мусор → 400", async () => {
  const db = openDb(":memory:");
  const app = makeApp(db);
  const res = await request(app).patch("/panel/settings").set("X-Plugin-Secret", SECRET)
    .send({ department_ids: [{ id: "3", name: "Оборудование" }] }).expect(200);
  assert.deepEqual(res.body.settings.department_ids, [{ id: "3", name: "Оборудование" }]);
  await request(app).patch("/panel/settings").set("X-Plugin-Secret", SECRET)
    .send({ department_ids: [] }).expect(400); // пустой пул запрещён
  await request(app).patch("/panel/settings").set("X-Plugin-Secret", SECRET)
    .send({ department_ids: [{ id: "x" }] }).expect(400);
});

test("panel/departments: список + подтяжка имён в пул", async () => {
  const db = openDb(":memory:");
  setSetting(db, "department_ids", JSON.stringify([{ id: "1", name: "" }]));
  const app = makeApp(db);
  const res = await request(app).get("/panel/departments").set("X-Plugin-Secret", SECRET).expect(200);
  assert.deepEqual(res.body.departments, [{ id: "1", name: "Поддержка" }]);
  const st = await request(app).get("/panel/state").set("X-Plugin-Secret", SECRET).expect(200);
  assert.deepEqual(st.body.settings.department_ids, [{ id: "1", name: "Поддержка" }]);
  const budgetHde = { ...stubHde(), listDepartments: async () => { const e = new Error("x"); e.code = "budget"; throw e; } };
  await request(makeApp(db, stubEngine(), budgetHde)).get("/panel/departments").set("X-Plugin-Secret", SECRET).expect(503);
});
```

- [ ] Step 2: RED. Step 3: реализация.

`settingsPayload` + `department_ids: getListSetting(db, "department_ids"),`.

PATCH — в цикл списков добавить третий ключ с запретом пустоты:

```js
    for (const key of ["exclude_users", "pilot_users", "department_ids"]) {
      if (req.body && req.body[key] !== undefined) {
        const norm = normalizeUserList(req.body[key]);
        if (norm === null || (key === "department_ids" && !norm.length)) {
          return res.status(400).json({ error: `invalid ${key}` });
        }
        lists[key] = norm;
      }
    }
```

Endpoint (после `/panel/staff`), с общей с ним подтяжкой имён — вынести хелпер:

```js
  // Подтяжка имён в сохранённый список из свежего справочника (посев из env — без имён).
  function backfillNames(key, items) {
    const nameById = new Map(items.map((u) => [u.id, u.name]));
    const list = getListSetting(db, key);
    let changed = false;
    for (const u of list) {
      const name = nameById.get(u.id);
      if (name && name !== u.name) { u.name = name; changed = true; }
    }
    if (changed) setSetting(db, key, JSON.stringify(list));
  }

  app.get("/panel/departments", async (req, res) => {
    try {
      const departments = await hde.listDepartments();
      backfillNames("department_ids", departments);
      res.json({ now: now(), departments });
    } catch (e) {
      if (e.code === "budget" || e.code === "cooldown") return res.status(503).json({ error: "budget" });
      res.status(502).json({ error: String((e && e.message) || e) });
    }
  });
```

`/panel/staff` переписать на `backfillNames("exclude_users", staff); backfillNames("pilot_users", staff);` (убрать дублированный цикл).

- [ ] Step 4: `npm test` PASS. Step 5: commit `feat(app): пул департаментов — PATCH и /panel/departments`.

### Task 4: панель — карточка «Департаменты» + группировка в «+»

**Files:** Modify `panel/plugin.html`.

- [ ] Разметка над карточкой «Кандидаты»:

```html
  <div class="asg-card">
    <div class="asg-card-title">Департаменты</div>
    <div class="asg-cand-row"><span class="asg-label">Пул:</span><span id="asg-dept-chips"></span><button type="button" class="asg-add" id="asg-dept-edit" title="Изменить">✎</button></div>
    <div id="asg-dept-picker" style="display:none"></div>
  </div>
```

- [ ] JS: `CAND.department_ids` в `renderCand` (чипы без крестиков — удаление только через выбор, чтобы нельзя было опустошить пул случайно); `openDeptPicker()` по образцу `openPicker`: `GET /panel/departments`, галочки `checked = в пуле`, кнопка Сохранить с проверкой «хотя бы один» (иначе алерт-текст в пикере), `PATCH { department_ids: [...] }`.
- [ ] Группировка в `openPicker`: staff теперь с `department`; группы по `CAND.department_ids` (заголовок = name или `id N`); сотрудник в нескольких группах — в каждой; при сохранении собрать `querySelectorAll("input:checked")` и дедуплицировать по id.
- [ ] Синтакс-проверка; commit `feat(panel): карточка «Департаменты», группировка кандидатов`.

### Task 5: README + деплой + LIVE-проверка /departments/

- [ ] README: env `HDE_DEPARTMENT_ID` — «только начальный посев, дальше из панели»; endpoint-таблица + `/panel/departments`; строка в PATCH.
- [ ] `npm test` PASS; деплой tar-пайпом + restart + health.
- [ ] LIVE: `curl /panel/departments` на VPS → записать фактический формат `/departments/` в `docs/spike-results.md`; проверить посев `department_ids` и подтяжку имён.
- [ ] Напомнить про ручное обновление панели в админке HDE.

## Self-review

- Спека покрыта: хранение/посев (T2), hde-динамика и справочник (T1), API (T3), панель (T4), доки/LIVE (T5).
- Типы: `getFilters().departmentCsv` строка (T1=T2); `department_ids` `[{id,name}]` (T2=T3=T4); `listDepartments()` `[{id,name}]` (T1=T3-stub=T4).
- Плейсхолдеров нет; пустой пул: PATCH 400 (T3) + env-fallback (T1) + чипы без крестиков (T4).
