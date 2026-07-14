# Сводка «Раздача сегодня» — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Заменить блок «Сотрудники» (тумблеры пула) на вкладке «Раздача тикетов» сводкой «Раздача сегодня»: назначено сегодня + в смене сейчас (локально), «в работе» — по кнопке из HDE.

**Architecture:** Новый экспорт `engine.distributionSummary()` (журнал + табель + operators, 0 вызовов HDE) → поле `distribution` в `GET /panel/state` → UI-карточка вместо roster-блока. Управление exclude/pilot уходит из UI (остаётся API).

**Tech Stack:** Node.js ≥ 22.5 (`node:sqlite`, флаг `--experimental-sqlite`), Express, vanilla JS (ES5, `panel/plugin.html`), `node:test` + supertest.

**Spec:** [docs/superpowers/specs/2026-07-14-distribution-summary-design.md](../specs/2026-07-14-distribution-summary-design.md)

## Global Constraints

- Команды из `backend/`; тесты `node --experimental-sqlite --test test/<файл>` / `npm test`. Текущий базовый счётчик — 183 pass.
- **`distributionSummary` — только локальный SQLite, 0 вызовов HDE** (инвариант проекта).
- **В репо активен конкурентный коммиттер** (параллельная SSE-сессия). Перед началом зафиксировать `git rev-parse HEAD`; коммитить ТОЛЬКО свои файлы: `git add <пути> && git commit -m "..." -- <пути>`. Никогда `git add -A`/`.`.
- В корне репо лежит CSV с ПД (`005_Техподдержка_*.csv`) — не трогать, не коммитить.
- `panel/plugin.html`: два `<script>`-блока (parse-изоляция), bootstrap-инвариант (`HDE.on("ready")`+fallback+`initError`) и вкладку «График смен» не трогать.
- Комментарии в коде — русские, объясняют «почему» (стиль файлов).

---

### Task 1: бекенд — `distributionSummary` + `distribution` в `/panel/state`

**Files:**
- Modify: `backend/src/db.js` (одна функция после `operatorIds`)
- Modify: `backend/src/engine.js` (импорт `getListSetting`+`operatorsList`, функция, экспорт)
- Modify: `backend/src/app.js` (одно поле в `/panel/state`, ~строка 189)
- Test: `backend/test/db.test.js`, `backend/test/engine.test.js`, `backend/test/app.test.js`

**Interfaces:**
- Consumes: `shiftContext()` (engine.js:51, поля `monthUsers: Set<string>`, `onShift(id)`), `fairWindowSec()` (engine.js:104), `windowStartTs(nowSec, windowSec)`, `assignedCountsSince(db, sinceTs)`, `getListSetting(db, key)` (db.js), `mskMonthStr` — уже импортирован.
- Produces:
  - `operatorsList(db) → [{user_id: string, name: string}]` (db.js)
  - `engine.distributionSummary() → [{id: string, name: string, assignedToday: number, shift: "on_shift"|"off_shift"|"no_schedule"}]`; при сбое → `[]` + запись в `errors`.
  - `/panel/state` → новое поле `distribution` (массив выше).

- [ ] **Step 1: Падающие тесты**

`backend/test/db.test.js` (в конец; `touchOperator`, `openDb` уже импортированы — дополнить импорт `operatorsList`):

```js
test("operatorsList: id и имена операторов", () => {
  const db = openDb(":memory:");
  touchOperator(db, "7", "Анна", 100);
  touchOperator(db, "9", "", 200);
  const list = operatorsList(db).sort((a, b) => a.user_id.localeCompare(b.user_id));
  assert.deepEqual(list, [{ user_id: "7", name: "Анна" }, { user_id: "9", name: "" }]);
});
```

`backend/test/engine.test.js` (в конец; `replaceShiftsMonth`, `touchOperator`, `setSetting`, `logResult` уже импортированы — проверить). Контекст: `now: () => 1000` → 1970-01-01 03:16 МСК, месяц `1970-01`:

```js
test("distributionSummary: состав, счётчик за день, состояния смены, excluded отфильтрован", async () => {
  const db = openDb(":memory:");
  // «1» — в смене сейчас (03:00–12:00); «2» — график есть, сейчас не смена;
  // «3» — без ячеек (мягкий), известен по operators; «4» — excluded, не должен попасть.
  replaceShiftsMonth(db, "1970-01", [
    { userId: "1", date: "1970-01-01", type: "shift", start: "03:00", end: "12:00" },
    { userId: "2", date: "1970-01-01", type: "shift", start: "09:00", end: "18:00" },
    { userId: "4", date: "1970-01-01", type: "shift", start: "03:00", end: "12:00" },
  ]);
  touchOperator(db, "1", "Анна", 500);
  touchOperator(db, "3", "Мягкий", 500);
  setSetting(db, "exclude_users", JSON.stringify([{ id: "4", name: "Чужой" }]));
  // журнал: «1» два assigned сегодня (окно с полуночи МСК = ts>=-10800), один вчера; skipped не считается
  logResult(db, { ticketId: "t1", userId: "1", result: "assigned" }, 900);
  logResult(db, { ticketId: "t2", userId: "1", result: "assigned" }, 950);
  logResult(db, { ticketId: "t0", userId: "1", result: "assigned" }, -20000); // до полуночи МСК
  logResult(db, { ticketId: "t3", userId: "3", result: "skipped_duplicate" }, 940);
  const e = makeEngine(db, mockHde({ staff: [] }));
  const sum = e.distributionSummary().sort((a, b) => a.id.localeCompare(b.id));
  assert.deepEqual(sum, [
    { id: "1", name: "Анна", assignedToday: 2, shift: "on_shift" },
    { id: "2", name: "", assignedToday: 0, shift: "off_shift" },
    { id: "3", name: "Мягкий", assignedToday: 0, shift: "no_schedule" },
  ]);
});

test("distributionSummary: сбой чтения → [] и ошибка в журнале, не бросает", async () => {
  const db = openDb(":memory:");
  const e = makeEngine(db, mockHde({ staff: [] }));
  db.exec("DROP TABLE shifts;"); // ломаем источник
  assert.deepEqual(e.distributionSummary(), []);
  assert.equal(recentErrors(db, 1)[0].kind, "summary");
});
```

(`recentErrors` — дополнить импорт из `../src/db.js`, если отсутствует.)

`backend/test/app.test.js` (в конец; в `stubEngine()` добавить `distributionSummary: () => [{ id: "1", name: "Анна", assignedToday: 2, shift: "on_shift" }]`):

```js
test("panel/state: содержит distribution из engine", async () => {
  const db = openDb(":memory:");
  const res = await request(makeApp(db)).get("/panel/state").set("X-Plugin-Secret", SECRET).expect(200);
  assert.deepEqual(res.body.distribution, [{ id: "1", name: "Анна", assignedToday: 2, shift: "on_shift" }]);
});
```

- [ ] **Step 2: Убедиться, что падают**

Run: `node --experimental-sqlite --test --test-name-pattern="distributionSummary|operatorsList" test/db.test.js test/engine.test.js`
Expected: FAIL (нет функций).

- [ ] **Step 3: Реализация**

`backend/src/db.js` — после `operatorIds`:

```js
// Операторы с именами — для сводки раздачи (имя появляется после первого назначения
// через touchOperator; до того сводка покажет голый id).
export function operatorsList(db) {
  return db.prepare("SELECT user_id, name FROM operators").all();
}
```

`backend/src/engine.js`:
1. Импорт из `./db.js` дополнить: `getListSetting, operatorsList`.
2. После `inWindow()` добавить:

```js
  // Сводка «Раздача сегодня» для панели: кто в раздаче (график месяца ∪ operators,
  // минус exclude), сколько назначено за окно fair_daily и в смене ли сейчас.
  // Только локальный SQLite — 0 вызовов HDE (инвариант). Сбой не роняет /panel/state.
  function distributionSummary() {
    try {
      const ctx = shiftContext();
      const excluded = new Set(getListSetting(db, "exclude_users").map((u) => String(u.id)));
      const names = {};
      for (const o of operatorsList(db)) names[o.user_id] = o.name;
      const counts = assignedCountsSince(db, windowStartTs(now(), fairWindowSec()));
      const out = [];
      for (const id of new Set([...ctx.monthUsers, ...Object.keys(names)])) {
        if (excluded.has(id)) continue;
        out.push({
          id,
          name: names[id] || "",
          assignedToday: counts[id] || 0,
          shift: ctx.monthUsers.has(id) ? (ctx.onShift(id) ? "on_shift" : "off_shift") : "no_schedule",
        });
      }
      return out;
    } catch (e) {
      try { logError(db, "summary", e.message, now()); } catch { /* не роняем панель */ }
      return [];
    }
  }
```

3. В возвращаемый объект `createEngine` (строка ~315) добавить `distributionSummary,`.

`backend/src/app.js` — в `/panel/state` (рядом с `withinSchedule: engine.inWindow(),`, ~189):

```js
      distribution: engine.distributionSummary(),
```

- [ ] **Step 4: Тесты зелёные**

Run: `npm test`
Expected: PASS, 183 + 4 новых = 187 (или больше, если конкурентная сессия добавила свои — важно: ноль падений).

- [ ] **Step 5: Commit (только свои файлы)**

```bash
git add backend/src/db.js backend/src/engine.js backend/src/app.js backend/test/db.test.js backend/test/engine.test.js backend/test/app.test.js
git commit -m "feat(engine): distributionSummary — сводка раздачи (назначено сегодня, смена) в /panel/state" -- backend/src/db.js backend/src/engine.js backend/src/app.js backend/test/db.test.js backend/test/engine.test.js backend/test/app.test.js
```

---

### Task 2: UI — карточка «Раздача сегодня», удаление блока «Сотрудники»

**Files:**
- Modify: `panel/plugin.html` (первый `<script>`-блок и HTML вкладки «Раздача тикетов»; вкладку «График смен» и второй блок НЕ трогать)

**Interfaces:**
- Consumes: `/panel/state.distribution` (Task 1: `[{id, name, assignedToday, shift}]`, shift ∈ on_shift|off_shift|no_schedule); существующие `GET /panel/load` (→ `{counts: {id: n}, statusesUsed}`) и `GET /panel/staff` (→ `{staff: [{id, name, online, excluded}]}`); функция `req(method, url)` и `toast(...)` первого блока.
- Produces: только UI.

Файл не покрыт автотестами — проверка: `node --check` обоих извлечённых `<script>`-блоков, баланс тегов, grep осиротевших ссылок.

- [ ] **Step 1: HTML — заменить секцию**

Найти `<section class="asg-card asg-rcard">` (~332, заголовок «Сотрудники», `#asg-roster`) и заменить целиком на:

```html
    <section class="asg-card asg-rcard">
      <div class="asg-card-title asg-title-row asg-rhead">
        <span>Раздача сегодня <span id="asg-sum-hint" class="asg-dim asg-rhint"></span></span>
        <button type="button" class="asg-btn asg-btn-sm" id="asg-load-btn">Обновить из HDE</button>
      </div>
      <div class="asg-sum-scroll">
        <table class="asg-sum">
          <thead><tr><th></th><th>Сотрудник</th><th>Назначено</th><th>В работе</th></tr></thead>
          <tbody id="asg-sum-body"></tbody>
        </table>
      </div>
      <div id="asg-sum-empty" class="asg-empty" style="display:none">Нет данных — участники появятся после заполнения графика или первого назначения.</div>
    </section>
```

(id `asg-load-btn` сохраняется — обработчик кнопки переиспользуется.)

- [ ] **Step 2: CSS**

Удалить осиротевшие правила `asg-roster`, `asg-ros-*` (grep по файлу), а также мёртвый селектор `.asg-acc-chev` из правила `prefers-reduced-motion` (хвост старого аккордеона, plugin.html:~203). `.asg-rcard`/`.asg-rhead`/`.asg-rhint` оставить (переиспользуются). Добавить:

```css
  .asg-sum-scroll { max-height: min(420px, 46vh); overflow: auto; border-top: 1px solid var(--asg-row-line); }
  table.asg-sum { width: 100%; border-collapse: collapse; font-size: 13px; }
  .asg-sum th { text-align: left; color: #7a8496; font-weight: 600; font-size: 11px; text-transform: uppercase; letter-spacing: .03em; padding: 6px 10px 4px; position: sticky; top: 0; background: #fff; }
  .asg-sum td { padding: 5px 10px; border-top: 1px solid var(--asg-row-line); }
  .asg-sum .asg-sum-n { font-weight: 700; font-size: 15px; }
  .asg-sum .asg-sum-dim td { color: #8a93a3; }
  .asg-sum-dot { display: inline-block; width: 8px; height: 8px; border-radius: 50%; background: #cbd5e1; }
  .asg-sum-dot.asg-on { background: #16a34a; }
  .asg-sum-soft { color: #8a93a3; font-size: 11px; }
```

- [ ] **Step 3: JS — удалить roster-логику, добавить рендер сводки**

Удалить из первого `<script>`-блока (искать по маркерам, не по номерам строк): `var CAND = ...`, `rosterItems()`, `isAssigned()`, обработчик тумблера (функция, показывающая тост «Сначала нажмите „Обновить статусы и нагрузку"…» и пишущая списки), `renderRoster()` целиком и все его вызовы; `STATUS_RU`/`LOADCOUNTS` — удалить, только если больше нигде не используются (проверить grep). Запись `exclude_users`/`pilot_users` из UI удалить (PATCH-ключи на бекенде остаются).

Добавить рендер (вызов — там, где раньше был `renderRoster(st.settings)` в обработчике state):

```js
  var LOADCOUNTS = null;   // {id: n} после «Обновить из HDE»
  var HDENAMES = {};       // {id: имя} после «Обновить из HDE» — для строк без имени
  function renderSummary(distribution) {
    var body = $("asg-sum-body");
    var empty = $("asg-sum-empty");
    if (!body) return;
    var items = (distribution || []).slice();
    // в смене — сверху; внутри групп — по назначено убыв. (перекос раздачи виден сразу)
    items.sort(function (a, b) {
      var ga = a.shift === "on_shift" ? 0 : 1, gb = b.shift === "on_shift" ? 0 : 1;
      if (ga !== gb) return ga - gb;
      return b.assignedToday - a.assignedToday;
    });
    body.innerHTML = "";
    empty.style.display = items.length ? "none" : "";
    var onCount = 0, total = 0;
    items.forEach(function (it) {
      if (it.shift === "on_shift") onCount++;
      total += it.assignedToday;
      var tr = document.createElement("tr");
      if (it.shift !== "on_shift") tr.className = "asg-sum-dim";
      var dot = "<span class=\"asg-sum-dot" + (it.shift === "on_shift" ? " asg-on" : "") + "\"></span>";
      var name = esc(it.name || HDENAMES[it.id] || ("id " + it.id));
      if (it.shift === "no_schedule") name += " <span class=\"asg-sum-soft\">по online</span>";
      var load = LOADCOUNTS ? String(LOADCOUNTS[it.id] || 0) : "—";
      tr.innerHTML = "<td>" + dot + "</td><td>" + name + "</td><td class=\"asg-sum-n\">" + it.assignedToday + "</td><td>" + load + "</td>";
      body.appendChild(tr);
    });
    $("asg-sum-hint").textContent = items.length
      ? "· в смене " + onCount + " из " + items.length + " · назначено сегодня " + total
      : "";
  }
```

В обработчике загрузки state (где раньше `renderRoster(st.settings)`) вызвать `renderSummary(st.distribution)`.

- [ ] **Step 4: JS — кнопка «Обновить из HDE»**

Переписать обработчик `asg-load-btn` (старый тянул staff+load и звал renderRoster): оставить те же два запроса, результат — в `LOADCOUNTS`/`HDENAMES`, затем перерисовать сводку последним полученным `distribution` (хранить в переменной `LASTDIST`, заполняемой при load state):

```js
  var LASTDIST = [];
  // в обработчике state: LASTDIST = st.distribution || []; renderSummary(LASTDIST);
  $("asg-load-btn").addEventListener("click", function () {
    var btn = this;
    btn.disabled = true;
    Promise.all([req("GET", "/panel/load"), req("GET", "/panel/staff")]).then(function (rs) {
      LOADCOUNTS = (rs[0] && rs[0].counts) || {};
      ((rs[1] && rs[1].staff) || []).forEach(function (u) { HDENAMES[String(u.id)] = u.name; });
      renderSummary(LASTDIST);
      btn.disabled = false;
    }).catch(function (e) {
      btn.disabled = false;
      toast("err", errText(e));
    });
  });
```

(Точную форму сверить с текущим обработчиком — сохранить существующие тосты/обработку 503-budget, если они там есть.)

- [ ] **Step 5: Проверка**

- Извлечь оба `<script>`-блока → `node --check` каждый: OK.
- `grep -n "renderRoster\|rosterItems\|CAND\|isAssigned\|asg-roster\|asg-ros-\|acc-chev" panel/plugin.html` → пусто.
- Баланс тегов (счёт div/table/section/script).
- Открыть file:// — до бейджа «HDE API недоступен…» без JS-ошибок.

- [ ] **Step 6: Commit (только свой файл)**

```bash
git add panel/plugin.html
git commit -m "feat(panel): сводка «Раздача сегодня» вместо блока «Сотрудники» (тумблеры пула убраны из UI)" -- panel/plugin.html
```

---

## Вне плана (ops, контроллером)

1. Деплой бекенда: git archive → scp изменённых src → md5 → рестарт → верификация `distribution` в live `/panel/state`. Учесть возможные параллельные SSE-коммиты (деплоить согласованный HEAD).
2. CLAUDE.md: упоминание блока «Сотрудники»/управления пулом из панели — обновить при финальных доках.
3. Пользователь: перезалить `plugin.html` в админку HDE.
