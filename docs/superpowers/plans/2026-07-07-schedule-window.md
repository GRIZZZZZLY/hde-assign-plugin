# Рабочее окно расписания — план реализации

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Распределение тикетов работает строго в заданное рабочее окно (дни недели + время + часовой пояс); вне окна вебхуки пропускаются молча, разбор очереди замирает без вызовов HDE.

**Architecture:** Новый модуль чистых функций `schedule.js` (`parseSchedule`/`withinSchedule`, время через `Intl.DateTimeFormat` в заданной IANA-зоне). Движок читает настройку `schedule` из SQLite при каждой проверке (как `enabled`) — правка в панели действует без рестарта. Строгая валидация ввода — в `PATCH /panel/settings`; мягкий разбор для движка — в `parseSchedule` (битое/выключенное → `null` → 24/7).

**Tech Stack:** Node.js ≥ 22.5 (`node:sqlite`, флаг `--experimental-sqlite`), Express, `node:test` + `node:assert/strict`, supertest. Без новых зависимостей.

**Спека:** [docs/superpowers/specs/2026-07-07-schedule-window-design.md](../specs/2026-07-07-schedule-window-design.md)

## Global Constraints

- Все команды `node`/`npm` выполняются из `backend/`; тесты — только с флагом `--experimental-sqlite` (зашит в `npm test`).
- Никаких новых npm-зависимостей.
- **Никогда не опрашивать HDE фоном** — вне окна расписания не должно уходить НИ ОДНОГО вызова `hde.*`; локальные таймеры допустимы.
- Сигнатуры методов `hde.js` не менять; вся обработка остаётся в последовательном `chain` (`engine.js`).
- Молчаливый пропуск вне окна: БЕЗ записи в журнал `assignments` (симметрично поведению при `enabled=0`). Накопления в очередь и «утренней раздачи» НЕТ — осознанное решение из спеки.
- `enabled=0` (аварийный тормоз) главнее расписания и проверяется первым.
- Формат настройки `schedule` (JSON в `settings`): `{"enabled": true, "tz": "Asia/Almaty", "days": [1,2,3,4,5], "start": "09:00", "end": "18:00"}`; `days` — ISO (1=пн…7=вс), `start` включительно, `end` исключительно, `start < end` (окно через полночь запрещено).
- После правок `panel/plugin.html` содержимое плагина в админке HDE обновляется вручную (в код это не входит — только напоминание в итоговом сообщении).
- Тексты UI и комментарии — на русском, стиль комментариев «почему, не что» (как в существующем коде).

---

### Task 1: Модуль `schedule.js` — parseSchedule + withinSchedule

**Files:**
- Create: `backend/src/schedule.js`
- Test: `backend/test/schedule.test.js`

**Interfaces:**
- Consumes: ничего (чистые функции, нулевые зависимости).
- Produces:
  - `parseSchedule(raw: string|null) → {tz: string, days: number[], start: string, end: string} | null` — мягкий разбор JSON-строки из settings; `null` при отсутствии/битом JSON/`enabled !== true`/невалидных полях (для движка `null` = «окна нет, 24/7»).
  - `withinSchedule(sched: ReturnType<parseSchedule>, nowTs: number) → boolean` — `nowTs` в epoch-секундах; `sched === null` → всегда `true`.

- [ ] **Step 1: Написать падающий тест**

Создать `backend/test/schedule.test.js`:

```js
import { test } from "node:test";
import assert from "node:assert/strict";
import { parseSchedule, withinSchedule } from "../src/schedule.js";

const VALID = { enabled: true, tz: "UTC", days: [1, 2, 3, 4, 5], start: "09:00", end: "18:00" };
// Хелпер: детерминированный epoch без Date.now().
const ts = (y, m, d, hh, mm) => Math.floor(Date.UTC(y, m - 1, d, hh, mm) / 1000);

test("parseSchedule: валидная настройка → нормализованный объект", () => {
  assert.deepEqual(parseSchedule(JSON.stringify(VALID)),
    { tz: "UTC", days: [1, 2, 3, 4, 5], start: "09:00", end: "18:00" });
});

test("parseSchedule: нет ключа / битый JSON / enabled:false → null (24/7)", () => {
  assert.equal(parseSchedule(null), null);
  assert.equal(parseSchedule("мусор{"), null);
  assert.equal(parseSchedule(JSON.stringify({ ...VALID, enabled: false })), null);
});

test("parseSchedule: невалидные поля → null", () => {
  for (const bad of [
    { ...VALID, days: [] },                     // пустые дни
    { ...VALID, days: [0] },                    // день вне 1..7
    { ...VALID, days: [8] },
    { ...VALID, start: "9:00" },                // не HH:MM
    { ...VALID, end: "24:00" },
    { ...VALID, start: "18:00", end: "09:00" }, // ночное окно запрещено
    { ...VALID, start: "09:00", end: "09:00" }, // пустое окно
    { ...VALID, tz: "Mars/Olympus" },           // несуществующая зона
  ]) assert.equal(parseSchedule(JSON.stringify(bad)), null, JSON.stringify(bad));
});

test("withinSchedule: null-расписание → всегда в окне", () => {
  assert.equal(withinSchedule(null, 0), true);
});

test("withinSchedule: границы — start включительно, end исключительно", () => {
  const s = parseSchedule(JSON.stringify(VALID));
  // 2026-07-06 — понедельник
  assert.equal(withinSchedule(s, ts(2026, 7, 6, 8, 59)), false);
  assert.equal(withinSchedule(s, ts(2026, 7, 6, 9, 0)), true);
  assert.equal(withinSchedule(s, ts(2026, 7, 6, 17, 59)), true);
  assert.equal(withinSchedule(s, ts(2026, 7, 6, 18, 0)), false);
});

test("withinSchedule: день вне списка → false", () => {
  const s = parseSchedule(JSON.stringify(VALID));
  assert.equal(withinSchedule(s, ts(2026, 7, 11, 12, 0)), false); // суббота
  assert.equal(withinSchedule(s, ts(2026, 7, 12, 12, 0)), false); // воскресенье
});

test("withinSchedule: время считается в зоне расписания, не сервера", () => {
  const s = parseSchedule(JSON.stringify({ ...VALID, tz: "Asia/Almaty" })); // UTC+5, без DST
  assert.equal(withinSchedule(s, ts(2026, 7, 6, 3, 59)), false); // 08:59 в Алматы
  assert.equal(withinSchedule(s, ts(2026, 7, 6, 4, 0)), true);   // 09:00 в Алматы
  assert.equal(withinSchedule(s, ts(2026, 7, 6, 13, 0)), false); // 18:00 в Алматы — end исключительно
});
```

- [ ] **Step 2: Убедиться, что тест падает**

Из `backend/`: `node --experimental-sqlite --test test/schedule.test.js`
Ожидание: FAIL — `Cannot find module '.../src/schedule.js'`.

- [ ] **Step 3: Реализация**

Создать `backend/src/schedule.js`:

```js
// Рабочее окно распределения. Чистые функции без состояния (как picker.js).
// Настройка живёт в settings.schedule JSON'ом: {enabled, tz, days, start, end}.
// Здесь — МЯГКИЙ разбор для движка: любые битые данные → null → «окна нет, 24/7»
// (движок не должен останавливаться из-за мусора в настройке).
// Строгая валидация ввода — в app.js (PATCH /panel/settings).

const HHMM = /^([01]\d|2[0-3]):[0-5]\d$/;

export function parseSchedule(raw) {
  if (!raw) return null;
  let v;
  try { v = JSON.parse(raw); } catch { return null; }
  if (!v || typeof v !== "object" || v.enabled !== true) return null;
  const days = Array.isArray(v.days) ? v.days.map(Number) : [];
  if (!days.length || days.some((d) => !Number.isInteger(d) || d < 1 || d > 7)) return null;
  const start = String(v.start ?? ""), end = String(v.end ?? "");
  // start < end — окно через полночь не поддерживается (осознанно, см. спеку).
  if (!HHMM.test(start) || !HHMM.test(end) || start >= end) return null;
  const tz = String(v.tz ?? "");
  try { new Intl.DateTimeFormat("ru", { timeZone: tz }); } catch { return null; }
  return { tz, days, start, end };
}

// День недели и «HH:MM» вычисляются в зоне расписания через Intl — TZ сервера
// ни на что не влияет. hourCycle h23: иначе en-US с hour12:false даёт «24:00».
const ISO_DAY = { Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6, Sun: 7 };

export function withinSchedule(sched, nowTs) {
  if (!sched) return true; // расписание не задано/выключено/битое → 24/7
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: sched.tz, weekday: "short", hour: "2-digit", minute: "2-digit", hourCycle: "h23",
  }).formatToParts(new Date(nowTs * 1000));
  const get = (type) => (parts.find((p) => p.type === type) || {}).value || "";
  const day = ISO_DAY[get("weekday")];
  const hhmm = get("hour") + ":" + get("minute");
  // Сравнение строк «HH:MM» корректно: обе стороны с ведущими нулями.
  return sched.days.includes(day) && sched.start <= hhmm && hhmm < sched.end;
}
```

- [ ] **Step 4: Тесты зелёные**

Из `backend/`: `node --experimental-sqlite --test test/schedule.test.js`
Ожидание: PASS, 7 тестов.

- [ ] **Step 5: Commit**

```bash
git add backend/src/schedule.js backend/test/schedule.test.js
git commit -m "feat(schedule): модуль рабочего окна — parseSchedule/withinSchedule"
```

---

### Task 2: Движок — распределение и очередь только в окне

**Files:**
- Modify: `backend/src/engine.js` (импорты; `processTask` ~строки 26–45; `runQueue` ~строка 129)
- Test: `backend/test/engine.test.js` (дописать в конец)

**Interfaces:**
- Consumes: `parseSchedule(raw)`, `withinSchedule(sched, nowTs)` из `./schedule.js` (Task 1); `getSetting(db, "schedule", null)` из `./db.js` (существует).
- Produces: поведение движка — вне окна `submit` молчит (ни вызовов hde, ни записей в журнал), `runQueue` переармирует таймер без вызовов hde. Публичный API `createEngine` не меняется.

- [ ] **Step 1: Написать падающие тесты**

Дописать в конец `backend/test/engine.test.js` (мок `mockHde`, `ONLINE`, `makeEngine` уже есть в начале файла; `now: () => 1000` в `makeEngine` — это чт 1 янв 1970, 00:16 UTC):

```js
test("расписание: вне окна вебхук пропускается молча — HDE не тронут, журнал пуст", async () => {
  const db = openDb(":memory:");
  // now=1000 → чт 00:16 UTC; окно пн–пт 09:00–18:00 закрыто (день рабочий, время ночное)
  setSetting(db, "schedule", JSON.stringify({ enabled: true, tz: "UTC", days: [1, 2, 3, 4, 5], start: "09:00", end: "18:00" }));
  const hde = mockHde({ staff: ONLINE });
  const e = makeEngine(db, hde);
  e.submit("42");
  await e.idle();
  assert.equal(hde.calls.getTicket, 0);
  assert.equal(recentResults(db, 1).length, 0);
  assert.equal(queueList(db).length, 0); // накопления нет — строго по расписанию
});

test("расписание: в окне работает как обычно", async () => {
  const db = openDb(":memory:");
  setSetting(db, "schedule", JSON.stringify({ enabled: true, tz: "UTC", days: [4], start: "00:00", end: "23:59" }));
  const hde = mockHde({ staff: ONLINE });
  const e = makeEngine(db, hde);
  e.submit("42");
  await e.idle();
  assert.equal(recentResults(db, 1)[0].result, "assigned");
});

test("расписание: битый JSON в настройке → работа 24/7", async () => {
  const db = openDb(":memory:");
  setSetting(db, "schedule", "мусор{");
  const hde = mockHde({ staff: ONLINE });
  const e = makeEngine(db, hde);
  e.submit("42");
  await e.idle();
  assert.equal(recentResults(db, 1)[0].result, "assigned");
});

test("расписание: enabled=0 главнее открытого окна", async () => {
  const db = openDb(":memory:");
  setSetting(db, "enabled", "0");
  setSetting(db, "schedule", JSON.stringify({ enabled: true, tz: "UTC", days: [4], start: "00:00", end: "23:59" }));
  const hde = mockHde({ staff: ONLINE });
  const e = makeEngine(db, hde);
  e.submit("42");
  await e.idle();
  assert.equal(hde.calls.getTicket, 0);
  assert.equal(recentResults(db, 1).length, 0);
});

test("расписание: вне окна разбор очереди не зовёт HDE, очередь не трогается", async () => {
  const db = openDb(":memory:");
  queuePush(db, "10", 900);
  setSetting(db, "schedule", JSON.stringify({ enabled: true, tz: "UTC", days: [1, 2, 3, 4, 5], start: "09:00", end: "18:00" }));
  const hde = mockHde({ staff: ONLINE });
  const e = makeEngine(db, hde);
  await e.runQueueNow();
  assert.equal(hde.calls.listSupportStaff, 0);
  assert.equal(queueList(db).length, 1);
});
```

- [ ] **Step 2: Убедиться, что тесты падают**

Из `backend/`: `node --experimental-sqlite --test --test-name-pattern="расписание" test/engine.test.js`
Ожидание: FAIL ровно у двух — «вне окна вебхук пропускается молча» и «вне окна разбор очереди не зовёт HDE» (расписание пока игнорируется, движок назначает). Остальные три («в окне», «битый JSON», «enabled=0») проходят и до реализации — они фиксируют, что новое поведение не появится там, где его быть не должно.

- [ ] **Step 3: Реализация**

В `backend/src/engine.js`:

1. Импорт (первые строки файла):

```js
import { parseSchedule, withinSchedule } from "./schedule.js";
```

2. Внутри `createEngine`, рядом с объявлением `let queueTimer` — хелпер:

```js
  // Окно расписания читается из настроек при каждой проверке — правка в панели
  // действует сразу, без рестарта (симметрично проверке enabled).
  function inWindow() {
    return withinSchedule(parseSchedule(getSetting(db, "schedule", null)), now());
  }
```

3. В `processTask` — новая ветка ПОСЛЕ проверки `enabled` (порядок важен: аварийный тормоз главнее):

```js
      } else if (getSetting(db, "enabled", "1") !== "1") {
        // Распределение выключено, а правило в HDE продолжает слать вебхуки —
        // пропускаем молча, иначе журнал засоряется записями «скип: выключено».
      } else if (!inWindow()) {
        // Вне окна расписания — молчаливый пропуск по той же причине: ночные
        // вебхуки не должны засорять журнал. Накопления в очередь нет (спека).
      } else {
```

4. В `runQueue` — расширить существующую проверку выключателя (строка `if (getSetting(db, "enabled", "1") !== "1") { scheduleQueue(); return; }`):

```js
      if (getSetting(db, "enabled", "1") !== "1" || !inWindow()) { scheduleQueue(); return; } // выключатель/расписание гасят разбор очереди — ни одного вызова HDE
```

- [ ] **Step 4: Тесты зелёные (весь файл движка)**

Из `backend/`: `node --experimental-sqlite --test test/engine.test.js`
Ожидание: PASS, все тесты (старые + 5 новых).

- [ ] **Step 5: Commit**

```bash
git add backend/src/engine.js backend/test/engine.test.js
git commit -m "feat(engine): распределение и разбор очереди только в окне расписания"
```

---

### Task 3: API — `schedule` в PATCH /panel/settings и `withinSchedule` в state

**Files:**
- Modify: `backend/src/app.js` (импорты; `normalizeUserList` — добавить `normalizeSchedule` после неё, ~строка 25; `settingsPayload` ~строки 81–90; `GET /panel/state` ~строки 106–132; `PATCH /panel/settings` ~строки 183–218)
- Test: `backend/test/app.test.js` (дописать в конец)

**Interfaces:**
- Consumes: `parseSchedule`, `withinSchedule` из `./schedule.js` (Task 1); `getSetting`/`setSetting` из `./db.js`.
- Produces:
  - `PATCH /panel/settings` принимает ключ `schedule` (объект ИЛИ JSON-строка); невалидный → `400 {error: "invalid schedule"}` без частичной записи; хранится нормализованным JSON `{enabled, tz, days, start, end}` (`enabled` — boolean, `days` отсортированы).
  - `settingsPayload()` содержит `schedule: object|null` (сохранённый конфиг как есть, включая `enabled:false` — панели нужна форма и у выключенного).
  - `GET /panel/state` содержит поле верхнего уровня `withinSchedule: boolean` (на момент запроса).

- [ ] **Step 1: Написать падающие тесты**

Дописать в конец `backend/test/app.test.js` (`makeApp` использует `now: () => 1000` — чт 1 янв 1970, 00:16 UTC):

```js
test("panel/settings: schedule сохраняется (объект и JSON-строкой), отдаётся в state", async () => {
  const db = openDb(":memory:");
  const app = makeApp(db);
  const sched = { enabled: true, tz: "UTC", days: [1, 2, 3, 4, 5], start: "09:00", end: "18:00" };
  const res = await request(app).patch("/panel/settings").set("X-Plugin-Secret", SECRET)
    .send({ schedule: sched }).expect(200);
  assert.deepEqual(res.body.settings.schedule, sched);
  // JSON-строкой (form-encoding прокси HDE ломает вложенные объекты)
  await request(app).patch("/panel/settings").set("X-Plugin-Secret", SECRET)
    .type("form").send("schedule=" + encodeURIComponent(JSON.stringify({ ...sched, enabled: false }))).expect(200);
  const st = await request(app).get("/panel/state").set("X-Plugin-Secret", SECRET).expect(200);
  assert.equal(st.body.settings.schedule.enabled, false); // выключенный конфиг сохранён — форма панели не теряется
});

test("panel/settings: мусор в schedule → 400, ничего не записано", async () => {
  const db = openDb(":memory:");
  const app = makeApp(db);
  const base = { enabled: true, tz: "UTC", days: [1], start: "09:00", end: "18:00" };
  for (const bad of [
    "не-json",
    { ...base, days: [] },                       // пустые дни
    { ...base, days: [0, 8] },                   // дни вне 1..7
    { ...base, days: [1, 1] },                   // дубли
    { ...base, start: "9:00" },                  // не HH:MM
    { ...base, start: "18:00", end: "09:00" },   // ночное окно запрещено
    { ...base, tz: "Mars/Olympus" },             // несуществующая зона
  ]) {
    await request(app).patch("/panel/settings").set("X-Plugin-Secret", SECRET)
      .send({ schedule: bad }).expect(400);
  }
  const st = await request(app).get("/panel/state").set("X-Plugin-Secret", SECRET).expect(200);
  assert.equal(st.body.settings.schedule, null);
});

test("panel/state: withinSchedule — true без расписания, false вне окна", async () => {
  const db = openDb(":memory:");
  const app = makeApp(db);
  let st = await request(app).get("/panel/state").set("X-Plugin-Secret", SECRET).expect(200);
  assert.equal(st.body.withinSchedule, true); // расписания нет → 24/7
  // now=1000 → чт 00:16 UTC → окно 09:00–18:00 закрыто
  setSetting(db, "schedule", JSON.stringify({ enabled: true, tz: "UTC", days: [1, 2, 3, 4, 5], start: "09:00", end: "18:00" }));
  st = await request(app).get("/panel/state").set("X-Plugin-Secret", SECRET).expect(200);
  assert.equal(st.body.withinSchedule, false);
});
```

- [ ] **Step 2: Убедиться, что тесты падают**

Из `backend/`: `node --experimental-sqlite --test --test-name-pattern="schedule|withinSchedule" test/app.test.js`
Ожидание: FAIL все три (нет ключа `schedule` в settings-ответе, нет валидации, нет `withinSchedule`).

- [ ] **Step 3: Реализация**

В `backend/src/app.js`:

1. Импорт (к существующим):

```js
import { parseSchedule, withinSchedule } from "./schedule.js";
```

2. После функции `normalizeUserList` — валидатор расписания:

```js
// Расписание из панели: объект или JSON-строка (form-encoding прокси HDE).
// null = невалидно, вызывающий отвечает 400. Формат зеркалит parseSchedule
// (schedule.js), но строже: дубли дней отклоняются, enabled нормализуется
// (прокси доставляет строки, а "false" в JS truthy — как с тумблером).
function normalizeSchedule(v) {
  if (typeof v === "string") {
    try { v = JSON.parse(v); } catch { return null; }
  }
  if (!v || typeof v !== "object" || Array.isArray(v)) return null;
  const enabled = v.enabled === true || v.enabled === "true" || v.enabled === "1";
  const days = Array.isArray(v.days) ? v.days.map(Number) : [];
  if (!days.length || days.some((d) => !Number.isInteger(d) || d < 1 || d > 7)
    || new Set(days).size !== days.length) return null;
  const hhmm = /^([01]\d|2[0-3]):[0-5]\d$/;
  const start = String(v.start ?? ""), end = String(v.end ?? "");
  if (!hhmm.test(start) || !hhmm.test(end) || start >= end) return null;
  const tz = String(v.tz ?? "");
  try { new Intl.DateTimeFormat("ru", { timeZone: tz }); } catch { return null; }
  return { enabled, tz, days: days.slice().sort((a, b) => a - b), start, end };
}
```

3. Внутри `createApp`, рядом с `settingsPayload` — чтение сохранённого конфига и новое поле:

```js
  // Сохранённое расписание как есть (включая enabled:false) — панели нужен
  // конфиг для формы даже у выключенного расписания; parseSchedule здесь не
  // годится (он отбрасывает выключенное/битое в null для движка).
  function storedSchedule() {
    try {
      const v = JSON.parse(getSetting(db, "schedule", "null"));
      return v && typeof v === "object" && !Array.isArray(v) ? v : null;
    } catch { return null; }
  }
```

В `settingsPayload()` добавить поле:

```js
      schedule: storedSchedule(),
```

4. В обработчике `GET /panel/state` в `res.json({...})` добавить (рядом с `badge`):

```js
      withinSchedule: withinSchedule(parseSchedule(getSetting(db, "schedule", null)), now()),
```

5. В `PATCH /panel/settings` — валидация ДО первой записи (после блока `maxInWork`-валидации):

```js
    // Расписание: валидируется целиком до записи, как остальные ключи.
    let schedule;
    if (req.body && req.body.schedule !== undefined) {
      schedule = normalizeSchedule(req.body.schedule);
      if (schedule === null) return res.status(400).json({ error: "invalid schedule" });
    }
```

…и запись в блоке записей (после `if (maxInWork !== undefined) ...`):

```js
    if (schedule !== undefined) setSetting(db, "schedule", JSON.stringify(schedule));
```

- [ ] **Step 4: Тесты зелёные (весь файл app)**

Из `backend/`: `node --experimental-sqlite --test test/app.test.js`
Ожидание: PASS, все тесты (старые + 3 новых).

- [ ] **Step 5: Commit**

```bash
git add backend/src/app.js backend/test/app.test.js
git commit -m "feat(api): настройка schedule в PATCH /panel/settings и withinSchedule в state"
```

---

### Task 4: Панель — секция «Расписание»

**Files:**
- Modify: `panel/plugin.html` (CSS-блок `<style>`; HTML после карточки настроек с `asg-stop-confirm`, ~строка 139; JS внутри `main()`)

**Interfaces:**
- Consumes: `GET /panel/state` → `settings.schedule: object|null`, `withinSchedule: boolean` (Task 3); `PATCH /panel/settings` с `schedule` JSON-строкой (Task 3). Внутри панели: существующие `$()`, `saveSettings()`, `toast()`, `inFlight`, `render(st)`.
- Produces: UI-секция; автоматических тестов на панель в проекте нет — проверка глазами + прогон бекенд-тестов (не должны быть задеты).

- [ ] **Step 1: CSS**

В конец `<style>` (перед `@media (prefers-reduced-motion...)`) добавить:

```css
  /* чекбоксы дней недели в расписании */
  .asg-day { display: inline-flex; align-items: center; gap: 4px; margin-right: 8px; cursor: pointer; }
```

- [ ] **Step 2: HTML**

После карточки настроек (закрывающий `</div>` карточки с `asg-stop-confirm`, перед карточкой «Сотрудники») вставить:

```html
  <div class="asg-card">
    <div class="asg-card-title">Расписание <span id="asg-sched-state" class="asg-dim" style="font-weight:400; font-size:12px;"></span></div>
    <div class="asg-settings">
      <label class="asg-switch" style="margin-left:0"><input type="checkbox" id="asg-sched-on"><span class="asg-slider"></span><span>Работать по расписанию</span></label>
      <span id="asg-sched-days"></span>
      <span class="asg-label">с</span>
      <input type="time" id="asg-sched-start" style="padding:6px 8px; border:1px solid #d5dce0; border-radius:8px; font:inherit;">
      <span class="asg-label">до</span>
      <input type="time" id="asg-sched-end" style="padding:6px 8px; border:1px solid #d5dce0; border-radius:8px; font:inherit;">
      <span class="asg-label">пояс</span>
      <input type="text" id="asg-sched-tz" style="width:130px; padding:6px 8px; border:1px solid #d5dce0; border-radius:8px; font:inherit;">
      <button type="button" class="asg-btn asg-btn-primary" id="asg-sched-save">Сохранить</button>
    </div>
    <div class="asg-hint asg-dim">Вне расписания эскалации пропускаются без назначения и без записи в журнал. Тумблер «Распределение включено» главнее: выключен — не работает ничего.</div>
  </div>
```

- [ ] **Step 3: JS — рендер и сохранение**

Внутри `main()`, после обработчика `$("asg-limit").addEventListener(...)` и перед `$("asg-add-exclude").addEventListener(...)`, добавить:

```js
  // — Расписание: рендер из state, сохранение одной кнопкой (полей много,
  //   PATCH на каждое изменение спамил бы запросами и тостами) —
  var DAYS_RU = ["Пн", "Вт", "Ср", "Чт", "Пт", "Сб", "Вс"]; // индекс i → ISO-день i+1
  var SCHED_DEF = { enabled: false, tz: "Asia/Almaty", days: [1, 2, 3, 4, 5], start: "09:00", end: "18:00" };
  function renderSchedule(st) {
    var s = st.settings.schedule || SCHED_DEF;
    $("asg-sched-on").checked = !!s.enabled;
    $("asg-sched-start").value = s.start || "09:00";
    $("asg-sched-end").value = s.end || "18:00";
    $("asg-sched-tz").value = s.tz || "Asia/Almaty";
    var box = $("asg-sched-days");
    box.innerHTML = "";
    DAYS_RU.forEach(function (name, i) {
      var label = document.createElement("label");
      label.className = "asg-day";
      var cb = document.createElement("input");
      cb.type = "checkbox"; cb.value = String(i + 1);
      cb.checked = (s.days || []).indexOf(i + 1) >= 0;
      label.appendChild(cb);
      label.appendChild(document.createTextNode(name));
      box.appendChild(label);
    });
    $("asg-sched-state").textContent = !s.enabled ? "· выключено — работа 24/7"
      : st.withinSchedule ? "· сейчас в окне — распределение работает"
      : "· сейчас вне окна — эскалации пропускаются";
  }
  $("asg-sched-save").addEventListener("click", function () {
    if (inFlight) return;
    var days = [];
    $("asg-sched-days").querySelectorAll("input:checked").forEach(function (cb) { days.push(Number(cb.value)); });
    var s = {
      enabled: $("asg-sched-on").checked,
      tz: $("asg-sched-tz").value.trim(),
      days: days,
      start: $("asg-sched-start").value,
      end: $("asg-sched-end").value,
    };
    // Дублируем ключевые проверки бекенда — понятная ошибка вместо голого 400.
    if (!days.length) { toast("err", "не сохранилось: выберите хотя бы один день"); return; }
    if (!s.start || !s.end || s.start >= s.end) { toast("err", "не сохранилось: время «с» должно быть раньше «до»"); return; }
    // JSON-строкой: form-encoding прокси HDE ломает вложенные объекты (как списки).
    saveSettings({ schedule: JSON.stringify(s) }, "Расписание сохранено", [$("asg-sched-save")]);
  });
```

В функции `render(st)` после строки `renderCand(st.settings);` добавить:

```js
    renderSchedule(st);
```

- [ ] **Step 4: Проверка**

Автотестов на панель нет. Проверить:
1. Из `backend/`: `npm test` — все бекенд-тесты зелёные (панель их не задевает).
2. Открыть `panel/plugin.html` глазами: HTML-блок вставлен внутри `<div id="asg-root">`, JS — внутри `main()` до финального `load()`.

- [ ] **Step 5: Commit**

```bash
git add panel/plugin.html
git commit -m "feat(panel): секция «Расписание» — рабочее окно распределения"
```

---

### Task 5: Документация + полный прогон

**Files:**
- Modify: `README.md` (раздел настроек/панели)
- Modify: `CLAUDE.md` (раздел «Инварианты, которые нельзя нарушать»)

**Interfaces:**
- Consumes: поведение из Task 1–4.
- Produces: только документация.

- [ ] **Step 1: README**

В `README.md`, в раздел про настройки/панель (рядом с описанием алгоритмов и лимита), добавить подраздел:

```markdown
### Расписание работы распределения

Секция «Расписание» в панели задаёт рабочее окно (настройка `schedule` в SQLite):

​```json
{ "enabled": true, "tz": "Asia/Almaty", "days": [1, 2, 3, 4, 5], "start": "09:00", "end": "18:00" }
​```

- Вне окна (день не отмечен или время вне `start`–`end`) эскалации пропускаются
  молча — без назначения и без записи в журнал. Накопления и «утренней раздачи» нет.
- Разбор очереди вне окна тоже замирает: таймер тикает, вызовы HDE не уходят.
- Тумблер «Распределение включено» главнее расписания (аварийный тормоз).
- Расписание выключено или не задано → работа 24/7.
- `days` — ISO-дни недели (1 = пн … 7 = вс); `start` включительно, `end`
  исключительно; окно через полночь не поддерживается (`start < end`).
- Часовой пояс — IANA-зона в самой настройке; TZ сервера ни на что не влияет.
```

(при вставке убрать экранирование ​``` — оно только для этого плана)

- [ ] **Step 2: CLAUDE.md**

В `CLAUDE.md`, в список «Инварианты, которые нельзя нарушать», после пункта про дедуп добавить:

```markdown
- **Расписание (`schedule` в settings)** — рабочее окно распределения: вне окна вебхуки пропускаются молча (как при `enabled=0`), разбор очереди переармирует таймер БЕЗ вызовов HDE. Накопления «раздать утром» нет — осознанное решение (спека 2026-07-07). `enabled=0` главнее расписания. Битая/отсутствующая настройка → 24/7 (`parseSchedule` → `null`). Мягкий разбор — `schedule.js`, строгая валидация — PATCH в `app.js`.
```

- [ ] **Step 3: Полный прогон тестов**

Из `backend/`: `npm test`
Ожидание: PASS, все файлы (`app.test.js`, `engine.test.js`, `schedule.test.js`, остальные).

- [ ] **Step 4: Commit**

```bash
git add README.md CLAUDE.md
git commit -m "docs: расписание работы распределения (README, CLAUDE.md)"
```

---

## После выполнения

Напомнить пользователю: содержимое `panel/plugin.html` в админке HDE обновляется вручную (инвариант проекта) — без этого секция «Расписание» в панели не появится.
