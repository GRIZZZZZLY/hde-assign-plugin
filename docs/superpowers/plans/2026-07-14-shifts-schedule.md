# Табель смен сотрудников — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Персональные графики смен (сетка сотрудник × день, ночные, отпуск) заменяют глобальное окно `{days,start,end}`: фильтруют кандидатов и задают рабочее окно; управление — на отдельной странице `panel/schedule.html` в админке HDE.

**Architecture:** Новая SQLite-таблица `shifts` (ячейка = user × date), чистые функции `onShiftAt`/MSK-хелперы в `schedule.js`, снимок табеля `shiftContext()` в `engine.js` (фильтр кандидатов + окно, 0 вызовов HDE), bulk API `GET/PUT /panel/schedule` в `app.js`, отдельная HTML-страница табеля. Старое расписание удаляется полностью (код, настройка, UI-блок).

**Tech Stack:** Node.js ≥ 22.5 (`node:sqlite`, флаг `--experimental-sqlite`), Express, vanilla JS (ES5-стиль, как `plugin.html`), `node:test` + supertest.

**Spec:** [docs/superpowers/specs/2026-07-13-shifts-schedule-design.md](../specs/2026-07-13-shifts-schedule-design.md)

## Global Constraints

- Все команды — из `backend/`; тесты: `node --experimental-sqlite --test test/<файл>` или `npm test`.
- **Рабочее дерево содержит чужие незакоммиченные правки** (`backend/src/{db,engine,picker,stats}.js`, тесты). Коммитить ТОЛЬКО файлы своей задачи: `git add <точные пути>`, никогда `git add -A`/`git add .`.
- Никаких фоновых опросов HDE: новая логика окна/фильтра — только локальный SQLite.
- Время — всегда МСК (UTC+3, без DST): арифметика `ts + 10800`, никакого TZ сервера.
- `end` — зарезервированное слово SQLite: в DDL и всех запросах писать `"end"` (в кавычках).
- Последовательность задач обязательна: старые `parseSchedule`/`withinSchedule` удаляются только в Task 5, когда потребители переведены.
- Комментарии в коде — на русском, в стиле существующих (объясняют «почему», не «что»).

---

### Task 1: db.js — таблица `shifts`, запросы, ретенция

**Files:**
- Modify: `backend/src/db.js` (DDL в `openDb`, новые функции после `assignedSince`, правка `pruneOld`)
- Test: `backend/test/db.test.js` (дописать в конец)

**Interfaces:**
- Produces:
  - `getShiftsForDates(db, dates: string[]) → [{user_id, date, type, start, end}]`
  - `usersWithShiftsInMonth(db, month: 'YYYY-MM') → Set<string>`
  - `getShiftsMonth(db, month) → [{user_id, date, type, start, end}]` (сортировка user_id, date)
  - `replaceShiftsMonth(db, month, rows: [{userId, date, type, start, end}]) → void` (транзакция)
  - `operatorIds(db) → string[]`
  - `pruneOld(db, olderThanTs, shiftsBeforeDate?) → {assignments, errors, shifts}` — третий аргумент опционален (обратная совместимость вызовов)

- [ ] **Step 1: Написать падающие тесты**

В конец `backend/test/db.test.js` (импорты дополнить: `getShiftsForDates, usersWithShiftsInMonth, getShiftsMonth, replaceShiftsMonth, operatorIds` из `../src/db.js`; `pruneOld`, `openDb`, `touchOperator` там уже импортируются — проверить и дополнить недостающее):

```js
test("shifts: replaceShiftsMonth пишет месяц и заменяет его целиком; vacation без времени", () => {
  const db = openDb(":memory:");
  replaceShiftsMonth(db, "2026-07", [
    { userId: "1", date: "2026-07-01", type: "shift", start: "09:00", end: "18:00" },
    { userId: "2", date: "2026-07-01", type: "vacation", start: null, end: null },
  ]);
  let rows = getShiftsMonth(db, "2026-07");
  assert.equal(rows.length, 2);
  assert.equal(rows[1].type, "vacation");
  assert.equal(rows[1].start, null);
  // повторная запись месяца стирает прежнее содержимое (bulk-замена, не merge)
  replaceShiftsMonth(db, "2026-07", [
    { userId: "1", date: "2026-07-02", type: "shift", start: "20:00", end: "08:00" },
  ]);
  rows = getShiftsMonth(db, "2026-07");
  assert.equal(rows.length, 1);
  assert.equal(rows[0].date, "2026-07-02");
  assert.equal(rows[0].end, "08:00"); // ночная: end <= start хранится как есть
});

test("shifts: getShiftsForDates отдаёт только запрошенные даты, usersWithShiftsInMonth — множество за месяц", () => {
  const db = openDb(":memory:");
  replaceShiftsMonth(db, "2026-07", [
    { userId: "1", date: "2026-07-14", type: "shift", start: "09:00", end: "18:00" },
    { userId: "2", date: "2026-07-13", type: "shift", start: "20:00", end: "08:00" },
    { userId: "3", date: "2026-07-20", type: "shift", start: "09:00", end: "18:00" },
  ]);
  const rows = getShiftsForDates(db, ["2026-07-14", "2026-07-13"]);
  assert.equal(rows.length, 2);
  const m = usersWithShiftsInMonth(db, "2026-07");
  assert.deepEqual([...m].sort(), ["1", "2", "3"]);
  assert.equal(usersWithShiftsInMonth(db, "2026-08").size, 0);
});

test("shifts: pruneOld с границей месяца чистит прошлое, не трогает текущее и будущее", () => {
  const db = openDb(":memory:");
  replaceShiftsMonth(db, "2026-05", [{ userId: "1", date: "2026-05-10", type: "shift", start: "09:00", end: "18:00" }]);
  replaceShiftsMonth(db, "2026-06", [{ userId: "1", date: "2026-06-10", type: "shift", start: "09:00", end: "18:00" }]);
  replaceShiftsMonth(db, "2026-07", [{ userId: "1", date: "2026-07-10", type: "shift", start: "09:00", end: "18:00" }]);
  const r = pruneOld(db, 0, "2026-06-01"); // первое число прошлого месяца
  assert.equal(r.shifts, 1); // май удалён
  assert.equal(getShiftsMonth(db, "2026-06").length, 1);
  assert.equal(getShiftsMonth(db, "2026-07").length, 1);
  // без третьего аргумента смены не трогаются (обратная совместимость)
  assert.equal(pruneOld(db, 0).shifts, 0);
});

test("operatorIds: все user_id из operators", () => {
  const db = openDb(":memory:");
  touchOperator(db, "7", "Анна", 100);
  touchOperator(db, "9", "Борис", 200);
  assert.deepEqual(operatorIds(db).sort(), ["7", "9"]);
});
```

- [ ] **Step 2: Убедиться, что тесты падают**

Run: `node --experimental-sqlite --test --test-name-pattern="shifts" test/db.test.js`
Expected: FAIL — `replaceShiftsMonth is not a function` (или ошибка импорта).

- [ ] **Step 3: Реализация в db.js**

В DDL `openDb` (внутри существующего `db.exec(...)`, после блока `errors`):

```sql
    -- Табель смен: ячейка (сотрудник, день). type='vacation' — отпуск (start/end NULL,
    -- для движка = не в смене, но месяц считается заполненным). "end" <= start — ночная,
    -- конец на следующий день. Даты — 'YYYY-MM-DD' по МСК.
    CREATE TABLE IF NOT EXISTS shifts (
      user_id TEXT NOT NULL,
      date    TEXT NOT NULL,
      type    TEXT NOT NULL DEFAULT 'shift',
      start   TEXT,
      "end"   TEXT,
      PRIMARY KEY (user_id, date)
    );
    -- Диапазонные выборки по датам (месяц, сегодня+вчера, ретенция) — PK начинается
    -- с user_id и по date не помогает.
    CREATE INDEX IF NOT EXISTS idx_shifts_date ON shifts(date);
```

Новые функции (после `assignedSince`). ВАЖНО: `"end"` в кавычках во всех запросах — зарезервированное слово SQLite; свойство строки при этом читается как `r.end`:

```js
// — Табель смен (Вариант «график»): только локальный SQLite, HDE не трогаем —

export function getShiftsForDates(db, dates) {
  const q = dates.map(() => "?").join(",");
  return db.prepare(`SELECT user_id, date, type, start, "end" FROM shifts WHERE date IN (${q})`).all(...dates);
}

// Кто «ведёт график» в месяце: есть хоть одна ячейка → строгий режим (пустой день = выходной).
export function usersWithShiftsInMonth(db, month) {
  return new Set(
    db.prepare("SELECT DISTINCT user_id FROM shifts WHERE date >= ? || '-01' AND date <= ? || '-31'")
      .all(month, month).map((r) => r.user_id)
  );
}

export function getShiftsMonth(db, month) {
  return db.prepare(`SELECT user_id, date, type, start, "end" FROM shifts WHERE date >= ? || '-01' AND date <= ? || '-31' ORDER BY user_id, date`)
    .all(month, month);
}

// Bulk-замена месяца целиком (DELETE + INSERT в транзакции): панель шлёт весь табель
// одной кнопкой — частичных PATCH нет, два админа не размажут состояние.
export function replaceShiftsMonth(db, month, rows) {
  db.exec("BEGIN");
  try {
    db.prepare("DELETE FROM shifts WHERE date >= ? || '-01' AND date <= ? || '-31'").run(month, month);
    const ins = db.prepare(`INSERT INTO shifts(user_id, date, type, start, "end") VALUES(?, ?, ?, ?, ?)`);
    for (const r of rows) ins.run(String(r.userId), r.date, r.type, r.start ?? null, r.end ?? null);
    db.exec("COMMIT");
  } catch (e) {
    db.exec("ROLLBACK");
    throw e;
  }
}

// Известные операторы (все, кто когда-либо получал назначение) — приближение пула
// для проверки «есть сотрудники без графика» в окне распределения.
export function operatorIds(db) {
  return db.prepare("SELECT user_id FROM operators").all().map((r) => r.user_id);
}
```

`pruneOld` — добавить третий параметр (существующее тело не менять):

```js
export function pruneOld(db, olderThanTs, shiftsBeforeDate) {
  const assignments = db.prepare("DELETE FROM assignments WHERE ts < ?").run(olderThanTs).changes;
  const errors = db.prepare("DELETE FROM errors WHERE ts < ?").run(olderThanTs).changes;
  // Смены чистим по границе месяца, НЕ по retentionSec: 7-дневная ретенция стёрла бы
  // начало текущего месяца и сломала признак «есть график в месяце» (строгий режим).
  const shifts = shiftsBeforeDate
    ? db.prepare("DELETE FROM shifts WHERE date < ?").run(shiftsBeforeDate).changes
    : 0;
  return { assignments, errors, shifts };
}
```

- [ ] **Step 4: Тесты зелёные**

Run: `node --experimental-sqlite --test test/db.test.js`
Expected: PASS (все, включая старые).

- [ ] **Step 5: Commit**

```bash
git add src/db.js test/db.test.js
git commit -m "feat(db): таблица shifts — табель смен, bulk-замена месяца, ретенция по границе месяца"
```

---

### Task 2: schedule.js — MSK-хелперы и `onShiftAt` (старое пока не трогать)

**Files:**
- Modify: `backend/src/schedule.js` (добавить в конец; `parseSchedule`/`withinSchedule` НЕ удалять — удалит Task 5)
- Test: `backend/test/schedule.test.js` (дописать в конец)

**Interfaces:**
- Produces:
  - `MSK_OFFSET_SEC = 10800`
  - `mskDateStr(ts) → 'YYYY-MM-DD'`, `mskMonthStr(ts) → 'YYYY-MM'`, `mskHhmm(ts) → 'HH:MM'`
  - `prevMonthStartStr(ts) → 'YYYY-MM-01'` (первое число ПРОШЛОГО месяца по МСК)
  - `onShiftAt(shiftToday, shiftYesterday, nowTs) → boolean`; ячейка — `{type, start, end}` или `null`/`undefined`

- [ ] **Step 1: Написать падающие тесты**

В конец `backend/test/schedule.test.js` (дополнить импорт: `onShiftAt, mskDateStr, mskMonthStr, mskHhmm, prevMonthStartStr` из `../src/schedule.js`). Метки: секунды от эпохи; МСК = UTC+3, поэтому `чч:мм МСК = ts + 10800` в UTC-датах — берём маленькие ts первых суток 1970:

```js
// ts для «1970-01-01 HH:MM МСК» = HH*3600 + MM*60 - 10800
const t = (h, m = 0, plusDays = 0) => plusDays * 86400 + h * 3600 + m * 60 - 10800;

test("msk-хелперы: дата, месяц, чч:мм, начало прошлого месяца", () => {
  assert.equal(mskDateStr(t(9)), "1970-01-01");
  assert.equal(mskDateStr(t(9, 0, 40)), "1970-02-10");
  assert.equal(mskMonthStr(t(9)), "1970-01");
  assert.equal(mskHhmm(t(9, 5)), "09:05");
  assert.equal(prevMonthStartStr(t(9)), "1969-12-01");       // январь → декабрь прошлого года
  assert.equal(prevMonthStartStr(t(9, 0, 40)), "1970-01-01"); // февраль → январь
});

test("onShiftAt: границы обычной смены 09:00–18:00", () => {
  const day = { type: "shift", start: "09:00", end: "18:00" };
  assert.equal(onShiftAt(day, null, t(9)), true);       // start включительно
  assert.equal(onShiftAt(day, null, t(8, 59)), false);
  assert.equal(onShiftAt(day, null, t(17, 59)), true);
  assert.equal(onShiftAt(day, null, t(18)), false);     // end исключительно
});

test("onShiftAt: ночная 20:00–08:00 — вечер сегодня и хвост завтра", () => {
  const night = { type: "shift", start: "20:00", end: "08:00" };
  assert.equal(onShiftAt(night, null, t(20)), true);          // старт ночной
  assert.equal(onShiftAt(night, null, t(23, 59)), true);
  assert.equal(onShiftAt(night, null, t(19, 59)), false);
  assert.equal(onShiftAt(null, night, t(7, 59, 1)), true);    // следующий день: хвост вчерашней
  assert.equal(onShiftAt(null, night, t(8, 0, 1)), false);    // хвост закрыт
  assert.equal(onShiftAt(null, day18(), t(10, 0, 1)), false); // вчерашняя ОБЫЧНАЯ хвоста не даёт
  function day18() { return { type: "shift", start: "09:00", end: "18:00" }; }
});

test("onShiftAt: отпуск, пустые и битые ячейки → не в смене", () => {
  assert.equal(onShiftAt({ type: "vacation", start: null, end: null }, null, t(12)), false);
  assert.equal(onShiftAt(null, null, t(12)), false);
  assert.equal(onShiftAt({ type: "shift", start: "9:00", end: "18:00" }, null, t(12)), false); // не HH:MM
  assert.equal(onShiftAt({ type: "shift", start: "09:00", end: "" }, null, t(12)), false);
});
```

- [ ] **Step 2: Убедиться, что тесты падают**

Run: `node --experimental-sqlite --test test/schedule.test.js`
Expected: FAIL — `onShiftAt is not a function` / ошибка импорта.

- [ ] **Step 3: Реализация в schedule.js (добавить в конец файла)**

```js
// — Табель смен (замена глобального окна; parseSchedule/withinSchedule выше — легаси,
//   удаляются после перевода engine/app на табель) —

// МСК = UTC+3 без DST: дата/время получаются сдвигом ts, TZ сервера не участвует.
// Согласовано с MSK-логикой дневного счётчика Варианта 3 (engine.js импортирует отсюда).
export const MSK_OFFSET_SEC = 3 * 3600;

export function mskDateStr(ts) {
  return new Date((ts + MSK_OFFSET_SEC) * 1000).toISOString().slice(0, 10);
}
export function mskMonthStr(ts) {
  return mskDateStr(ts).slice(0, 7);
}
export function mskHhmm(ts) {
  return new Date((ts + MSK_OFFSET_SEC) * 1000).toISOString().slice(11, 16);
}
// Первое число прошлого месяца — граница ретенции смен (чистка по месяцам, не по 7 дням:
// иначе стёрлось бы начало текущего месяца и сломался признак «есть график в месяце»).
export function prevMonthStartStr(ts) {
  const d = new Date((ts + MSK_OFFSET_SEC) * 1000);
  const y = d.getUTCFullYear(), m = d.getUTCMonth(); // m: 0..11
  const py = m === 0 ? y - 1 : y, pm = m === 0 ? 12 : m;
  return `${py}-${String(pm).padStart(2, "0")}-01`;
}

// Ячейка пригодна как смена: не отпуск и оба времени валидны. Мягкий разбор — мусор
// в БД (не HH:MM) выключает ячейку, но не роняет движок (строгая проверка — на PUT).
function usableShift(s) {
  return !!(s && s.type !== "vacation" && HHMM.test(String(s.start || "")) && HHMM.test(String(s.end || "")));
}

// «В смене сейчас»: сегодняшняя ячейка (обычная: start<=t<end; ночная end<=start:
// от start до полуночи) ИЛИ хвост вчерашней ночной (до её end). Ячейки могут быть null.
export function onShiftAt(shiftToday, shiftYesterday, nowTs) {
  const hhmm = mskHhmm(nowTs);
  if (usableShift(shiftToday)) {
    const { start, end } = shiftToday;
    if (end > start ? (start <= hhmm && hhmm < end) : hhmm >= start) return true;
  }
  if (usableShift(shiftYesterday) && shiftYesterday.end <= shiftYesterday.start && hhmm < shiftYesterday.end) return true;
  return false;
}
```

(`HHMM` — константа, уже объявленная вверху schedule.js.)

- [ ] **Step 4: Тесты зелёные**

Run: `node --experimental-sqlite --test test/schedule.test.js`
Expected: PASS (новые + старые parseSchedule/withinSchedule).

- [ ] **Step 5: Commit**

```bash
git add src/schedule.js test/schedule.test.js
git commit -m "feat(schedule): onShiftAt и MSK-хелперы табеля (ночные, отпуск, мягкий разбор)"
```

---

### Task 3: engine.js — фильтр кандидатов по табелю, новое окно, ретенция смен

**Files:**
- Modify: `backend/src/engine.js`
- Test: `backend/test/engine.test.js`

**Interfaces:**
- Consumes: Task 1 (`getShiftsForDates`, `usersWithShiftsInMonth`, `operatorIds`, `pruneOld/3`), Task 2 (`onShiftAt`, `mskDateStr`, `mskMonthStr`, `prevMonthStartStr`, `MSK_OFFSET_SEC`).
- Produces: `engine.inWindow() → boolean` в возвращаемом объекте `createEngine` (нужен Task 4 для `/panel/state`). Семантика `tryAssign` без изменений сигнатуры; новый исход `queued` c reason `"никого в смене по табелю"`.

- [ ] **Step 1: Написать падающие тесты**

В `backend/test/engine.test.js`. Дополнить импорт из `../src/db.js`: `replaceShiftsMonth`. Контекст времени: моки используют `now: () => 1000` → МСК `1970-01-01 03:16` , месяц `1970-01`, вчера `1969-12-31`. Добавить в конец:

```js
// now=1000 → 1970-01-01 03:16 МСК. Смена 03:00–12:00 активна, 09:00–18:00 — нет.
test("табель: online вне смены — не кандидат, в смене — кандидат", async () => {
  const db = openDb(":memory:");
  replaceShiftsMonth(db, "1970-01", [
    { userId: "1", date: "1970-01-01", type: "shift", start: "09:00", end: "18:00" },
    { userId: "2", date: "1970-01-01", type: "shift", start: "03:00", end: "12:00" },
  ]);
  const hde = mockHde({ staff: ONLINE });
  const e = makeEngine(db, hde);
  e.submit("42");
  await e.idle();
  assert.deepEqual(hde.calls.assignTicket, [["42", "2"]]);
});

test("табель: отпуск = не кандидат даже при online; без единой ячейки за месяц — мягкий режим", async () => {
  const db = openDb(":memory:");
  // у «2» отпуск (строгий режим), у «1» ячеек нет вовсе → доступен по online.
  // «1» известен таблице operators — иначе окно распределения закрыто (нет ни
  // активных смен, ни известных «мягких» операторов) и вебхук молча пропускается.
  replaceShiftsMonth(db, "1970-01", [
    { userId: "2", date: "1970-01-01", type: "vacation", start: null, end: null },
  ]);
  touchOperator(db, "1", "Анна", 1);
  const hde = mockHde({ staff: ONLINE });
  const e = makeEngine(db, hde);
  e.submit("42");
  await e.idle();
  assert.deepEqual(hde.calls.assignTicket, [["42", "1"]]);
});

test("табель: хвост вчерашней ночной — кандидат", async () => {
  const db = openDb(":memory:");
  replaceShiftsMonth(db, "1969-12", [
    { userId: "1", date: "1969-12-31", type: "shift", start: "20:00", end: "08:00" },
  ]);
  // строгий режим для «1» в ЯНВАРЕ не включён (ячейка в декабре), но хвост ночной работает,
  // а «1» без январских ячеек и так мягкий — назначение по совокупности уходит «1».
  // Чтобы проверить именно хвост, включаем январскую строгость второй ячейкой-выходным? Нет:
  // пустой день = отсутствие строки. Даём «1» январскую ячейку-отпуск на другой день —
  // строгий режим включён, кандидатом его делает только вчерашняя ночная.
  replaceShiftsMonth(db, "1970-01", [
    { userId: "1", date: "1970-01-15", type: "vacation", start: null, end: null },
    { userId: "2", date: "1970-01-01", type: "shift", start: "09:00", end: "18:00" },
  ]);
  const hde = mockHde({ staff: ONLINE });
  const e = makeEngine(db, hde);
  e.submit("42");
  await e.idle();
  assert.deepEqual(hde.calls.assignTicket, [["42", "1"]]);
});

test("окно: все по графику и никто не в смене → вебхук молча мимо, HDE не тронут", async () => {
  const db = openDb(":memory:");
  replaceShiftsMonth(db, "1970-01", [
    { userId: "1", date: "1970-01-01", type: "shift", start: "09:00", end: "18:00" },
    { userId: "2", date: "1970-01-01", type: "shift", start: "10:00", end: "19:00" },
  ]);
  const hde = mockHde({ staff: ONLINE });
  const e = makeEngine(db, hde);
  assert.equal(e.inWindow(), false);
  e.submit("42");
  await e.idle();
  assert.equal(hde.calls.getTicket, 0);           // ни одного вызова HDE
  assert.equal(recentResults(db, 10).length, 0);  // и ни одной записи в журнале
});

test("окно: известный оператор без графика держит окно открытым; online вне смены → в очередь", async () => {
  const db = openDb(":memory:");
  replaceShiftsMonth(db, "1970-01", [
    { userId: "1", date: "1970-01-01", type: "shift", start: "09:00", end: "18:00" },
    { userId: "2", date: "1970-01-01", type: "shift", start: "10:00", end: "19:00" },
  ]);
  touchOperator(db, "9", "Мягкий", 1); // когда-то получал назначения, графика в месяце нет
  const hde = mockHde({ staff: ONLINE }); // «9» офлайн/не в staff — кандидатов нет
  const e = makeEngine(db, hde);
  assert.equal(e.inWindow(), true);
  e.submit("42");
  await e.idle();
  assert.equal(queueList(db).length, 1);
  assert.equal(recentResults(db, 1)[0].reason, "никого в смене по табелю");
});

test("окно: пустой табель месяца → 24/7 (поведение как раньше)", async () => {
  const db = openDb(":memory:");
  const e = makeEngine(db, mockHde({ staff: ONLINE }));
  assert.equal(e.inWindow(), true);
});

test("ретенция: recover() чистит смены старше прошлого месяца", async () => {
  const db = openDb(":memory:");
  // now=1000 → месяц 1970-01, граница = 1969-12-01
  replaceShiftsMonth(db, "1969-11", [{ userId: "1", date: "1969-11-30", type: "shift", start: "09:00", end: "18:00" }]);
  replaceShiftsMonth(db, "1969-12", [{ userId: "1", date: "1969-12-15", type: "shift", start: "09:00", end: "18:00" }]);
  // cleanupThrottleSec: 0 — иначе maybePrune при now=1000 затроттлен (1000 < 86400)
  const e = makeEngine(db, mockHde({ staff: ONLINE }), { cleanupThrottleSec: 0 });
  e.recover();
  await e.idle();
  assert.equal(getShiftsMonth(db, "1969-11").length, 0);
  assert.equal(getShiftsMonth(db, "1969-12").length, 1);
});
```

(добавить `getShiftsMonth` в импорт из db.js.)

**Проверить существующие тесты окна:** старые тесты с `setSetting(db, "schedule", ...)` (расписание `{days,start,end}`) удалить из `engine.test.js` — семантика заменена табелем (grep: `--test-name-pattern` не нужен, найти по строке `"schedule"`).

- [ ] **Step 2: Убедиться, что новые тесты падают**

Run: `node --experimental-sqlite --test --test-name-pattern="табель|окно|ретенция" test/engine.test.js`
Expected: FAIL (нет фильтра по табелю; `e.inWindow` не экспортирован).

- [ ] **Step 3: Реализация в engine.js**

Импорты: из `./db.js` дополнить `getShiftsForDates, usersWithShiftsInMonth, operatorIds`; строку `import { parseSchedule, withinSchedule } from "./schedule.js";` заменить на:

```js
import { onShiftAt, mskDateStr, mskMonthStr, prevMonthStartStr, MSK_OFFSET_SEC } from "./schedule.js";
```

Удалить локальную константу `const MSK_OFFSET_SEC = 3 * 3600;` (теперь импорт; комментарий над `windowStartTs` сократить — согласование живёт в schedule.js).

Заменить `inWindow` и добавить `shiftContext` (вместо старого тела `inWindow`):

```js
  // Снимок табеля «на сейчас»: ячейки сегодня+вчера (ночные хвосты) и множество тех,
  // у кого в текущем месяце МСК есть хоть одна ячейка (строгий режим). Только локальный
  // SQLite — 0 вызовов HDE. В разборе очереди переиспользуется на весь проход.
  function shiftContext() {
    const t = now();
    const today = mskDateStr(t), yesterday = mskDateStr(t - 86400);
    const byUser = {};
    for (const r of getShiftsForDates(db, [today, yesterday])) (byUser[r.user_id] ||= {})[r.date] = r;
    const monthUsers = usersWithShiftsInMonth(db, mskMonthStr(t));
    return {
      monthUsers,
      onShift(id) { const u = byUser[String(id)] || {}; return onShiftAt(u[today], u[yesterday], t); },
      // строгий режим: график в месяце есть → вне смены не кандидат (пустой день = выходной);
      // ни одной ячейки за месяц → мягкий режим, доступен по online (безопасный выкат).
      allows(id) { return !monthUsers.has(String(id)) || this.onShift(id); },
    };
  }

  // Рабочее окно распределения — из табеля. Пустой месяц → 24/7 (табель не ведут).
  // Иначе окно открыто, если сейчас хоть у кого-то смена ИЛИ есть известные операторы
  // без графика (мягкий режим; пул приближаем таблицей operators — полный список
  // кандидатов знает только HDE, а звать его отсюда нельзя).
  function inWindow() {
    try {
      const ctx = shiftContext();
      if (!ctx.monthUsers.size) return true;
      for (const id of ctx.monthUsers) if (ctx.onShift(id)) return true;
      return operatorIds(db).some((id) => !ctx.monthUsers.has(id));
    } catch (e) {
      logError(db, "schedule", e.message, now());
      return true; // сбой табеля не должен останавливать распределение
    }
  }
```

`maybePrune`: строку `pruneOld(db, t - retentionSec);` заменить на:

```js
      pruneOld(db, t - retentionSec, prevMonthStartStr(t));
```

`tryAssign`: после блока `if (!online.length) {...}` вставить фильтр по табелю:

```js
    // Фильтр по табелю: строгие (есть график в месяце) — только в свою смену,
    // мягкие (без графика) — по online, как раньше. Снимок ctx.shifts переиспользуется
    // в батче очереди (как staff/counts).
    const shifts = ctx.shifts || shiftContext();
    const inShift = online.filter((s) => shifts.allows(s.id));
    if (!inShift.length) {
      if (!ctx.fromQueue) {
        queuePush(db, ticketId, now());
        logResult(db, { ticketId, result: "queued", reason: "никого в смене по табелю" }, now());
        scheduleQueue();
      }
      return { status: "no_candidates" };
    }
```

Дальше по телу `tryAssign`: `let candidates = online;` заменить на `let candidates = inShift;`, и в фильтре лимита `candidates = online.filter(...)` заменить `online` на `inShift`.

`runQueue`: после `const online = staff.filter((s) => s.online);` внутри `if (online.length) {` добавить `const shifts = shiftContext();` и передавать в вызов: `tryAssign(item.ticket_id, { fromQueue: true, staff, counts, shifts, dayCounts: ... })`.

Экспорт: в возвращаемый объект `createEngine` добавить `inWindow,`.

- [ ] **Step 4: Все тесты движка зелёные**

Run: `node --experimental-sqlite --test test/engine.test.js`
Expected: PASS. Если старые тесты про `schedule`-настройку падают — они удаляются (Step 1), поведение заменено табелем.

- [ ] **Step 5: Commit**

```bash
git add src/engine.js test/engine.test.js
git commit -m "feat(engine): кандидаты и рабочее окно по табелю смен; ретенция смен по границе месяца"
```

---

### Task 4: app.js — `GET/PUT /panel/schedule`, чистка старого расписания из API

**Files:**
- Modify: `backend/src/app.js`
- Test: `backend/test/app.test.js`

**Interfaces:**
- Consumes: Task 1 (`getShiftsMonth`, `replaceShiftsMonth`), Task 3 (`engine.inWindow()`).
- Produces:
  - `GET /panel/schedule?month=YYYY-MM` → `{now, month, shifts: [{userId, date, type, start, end}]}`
  - `PUT`/`POST /panel/schedule` (алиасы, один обработчик) тело `{month, shifts}` (shifts — массив или JSON-строка) → `{now, ok, month, count}`; панель шлёт POST (прокси HDE проверен только на GET/POST/PATCH)
  - `/panel/state`: поле `withinSchedule` теперь = `engine.inWindow()`; из `settings` исчезает ключ `schedule`.

- [ ] **Step 1: Написать падающие тесты**

В `backend/test/app.test.js`:
1. В `stubEngine()` добавить `inWindow: () => true` (рядом с `queueIntervalMs`).
2. Удалить три старых теста расписания (строки ~272–314: `panel/settings: schedule сохраняется…`, `panel/settings: мусор в schedule → 400…`, `panel/state: withinSchedule — true без расписания…`).
3. Добавить в конец (проверить импорт из `../src/db.js`: нужны `getSetting`, `setSetting` — возможно уже есть; `getShiftsMonth`/`replaceShiftsMonth` в этих тестах не нужны, всё ходит через HTTP):

```js
test("panel/schedule: GET отдаёт месяц, PUT заменяет целиком (объект и form-строкой)", async () => {
  const db = openDb(":memory:");
  const app = makeApp(db);
  const shifts = [
    { userId: "1", date: "2026-07-01", type: "shift", start: "09:00", end: "18:00" },
    { userId: "1", date: "2026-07-02", type: "shift", start: "20:00", end: "08:00" }, // ночная валидна
    { userId: "2", date: "2026-07-01", type: "vacation" },
  ];
  await request(app).put("/panel/schedule").set("X-Plugin-Secret", SECRET)
    .send({ month: "2026-07", shifts }).expect(200);
  let res = await request(app).get("/panel/schedule?month=2026-07").set("X-Plugin-Secret", SECRET).expect(200);
  assert.equal(res.body.shifts.length, 3);
  assert.equal(res.body.shifts[2].type, "vacation");
  assert.equal(res.body.shifts[2].start, null);
  // form-encoded POST (так реально доставляет прокси HDE): shifts JSON-строкой;
  // месяц заменяется целиком
  await request(app).post("/panel/schedule").set("X-Plugin-Secret", SECRET)
    .type("form")
    .send("month=2026-07&shifts=" + encodeURIComponent(JSON.stringify([shifts[0]])))
    .expect(200);
  res = await request(app).get("/panel/schedule?month=2026-07").set("X-Plugin-Secret", SECRET).expect(200);
  assert.equal(res.body.shifts.length, 1);
});

test("panel/schedule: валидация — месяц, дата вне месяца, время, дубли, тип", async () => {
  const db = openDb(":memory:");
  const app = makeApp(db);
  const ok = { userId: "1", date: "2026-07-01", type: "shift", start: "09:00", end: "18:00" };
  await request(app).get("/panel/schedule?month=2026-13").set("X-Plugin-Secret", SECRET).expect(400);
  for (const bad of [
    "не массив",
    [{ ...ok, date: "2026-08-01" }],                       // дата вне месяца
    [{ ...ok, start: "9:00" }],                            // не HH:MM
    [{ ...ok, start: undefined }],                         // смена без времени
    [ok, ok],                                              // дубль (userId, date)
    [{ ...ok, type: "lunch" }],                            // неизвестный тип
    [{ ...ok, userId: "abc" }],                            // нечисловой id
    [{ ...ok, date: "2026-07-32" }],                       // несуществующий день
  ]) {
    await request(app).put("/panel/schedule").set("X-Plugin-Secret", SECRET)
      .send({ month: "2026-07", shifts: bad }).expect(400);
  }
  // ничего не записалось
  const res = await request(app).get("/panel/schedule?month=2026-07").set("X-Plugin-Secret", SECRET).expect(200);
  assert.equal(res.body.shifts.length, 0);
});

test("panel/schedule: без секрета — 401", async () => {
  const db = openDb(":memory:");
  await request(makeApp(db)).get("/panel/schedule?month=2026-07").expect(401);
  await request(makeApp(db)).put("/panel/schedule").send({ month: "2026-07", shifts: [] }).expect(401);
});

test("panel/state: withinSchedule берётся из engine.inWindow, schedule из settings исчез", async () => {
  const db = openDb(":memory:");
  const engine = { ...stubEngine(), inWindow: () => false };
  const res = await request(makeApp(db, engine)).get("/panel/state").set("X-Plugin-Secret", SECRET).expect(200);
  assert.equal(res.body.withinSchedule, false);
  assert.equal(res.body.settings.schedule, undefined);
});

test("panel/settings: ключ schedule больше не принимается (игнорируется без 400)", async () => {
  const db = openDb(":memory:");
  const app = makeApp(db);
  await request(app).patch("/panel/settings").set("X-Plugin-Secret", SECRET)
    .send({ enabled: true, schedule: JSON.stringify({ enabled: true }) }).expect(200);
  assert.equal(getSetting(db, "schedule", null), null); // в settings ничего не легло
});
```

(если `stubEngine` — фабрика с фиксированным объектом, обеспечить возможность оверрайда, как в тесте выше через spread.)

- [ ] **Step 2: Убедиться, что тесты падают**

Run: `node --experimental-sqlite --test test/app.test.js`
Expected: FAIL — 404 на `/panel/schedule`, старое поле `schedule` в settings.

- [ ] **Step 3: Реализация в app.js**

1. Импорты: из `./db.js` дополнить `getShiftsMonth, replaceShiftsMonth`; строку `import { parseSchedule, withinSchedule, SCHEDULE_TZ } from "./schedule.js";` — УДАЛИТЬ (app.js больше ничего из schedule.js не использует).
2. Удалить функцию `normalizeSchedule` (строки ~28–45) и `storedSchedule` (~86–91).
3. В `cors({ methods: [...] })` добавить `"PUT"`.
4. В `settingsPayload()` удалить строку `schedule: storedSchedule(),`.
5. В `/panel/state` заменить строку `withinSchedule: withinSchedule(parseSchedule(...), now()),` на:

```js
      withinSchedule: engine.inWindow(),
```

6. В PATCH `/panel/settings` удалить блок `let schedule; if (req.body && req.body.schedule !== undefined) {...}` и строку `if (schedule !== undefined) setSetting(db, "schedule", ...)` — неизвестные ключи тела и так игнорируются.
7. Добавить рядом с `normalizeUserList` валидатор табеля:

```js
// Табель месяца из панели: массив ячеек или JSON-строка (form-encoding прокси HDE).
// null = невалидно (400). Формат зеркалит мягкий usableShift (schedule.js), но строже:
// дубли (userId, date) и даты вне месяца отклоняются целиком — bulk-замена не должна
// записывать полумесяц.
const SHIFT_HHMM = /^([01]\d|2[0-3]):[0-5]\d$/;
const SHIFT_DATE = /^\d{4}-\d{2}-(0[1-9]|[12]\d|3[01])$/;
function normalizeShifts(v, month) {
  if (typeof v === "string") {
    try { v = JSON.parse(v); } catch { return null; }
  }
  if (!Array.isArray(v)) return null;
  const seen = new Set();
  const out = [];
  for (const item of v) {
    if (!item || typeof item !== "object") return null;
    const userId = String(item.userId ?? "").trim();
    const date = String(item.date ?? "");
    const type = item.type === undefined || item.type === "shift" ? "shift"
      : item.type === "vacation" ? "vacation" : null;
    if (!/^\d{1,20}$/.test(userId) || !SHIFT_DATE.test(date) || !date.startsWith(month + "-") || type === null) return null;
    const key = userId + "|" + date;
    if (seen.has(key)) return null;
    seen.add(key);
    if (type === "shift") {
      const start = String(item.start ?? ""), end = String(item.end ?? "");
      if (!SHIFT_HHMM.test(start) || !SHIFT_HHMM.test(end)) return null; // end <= start валидно: ночная
      out.push({ userId, date, type, start, end });
    } else {
      out.push({ userId, date, type, start: null, end: null });
    }
  }
  return out;
}
```

8. Эндпоинты — после `app.get("/panel/load", ...)`:

```js
  // Табель смен. Только локальный SQLite — HDE не участвует.
  const MONTH_RE = /^\d{4}-(0[1-9]|1[0-2])$/;
  app.get("/panel/schedule", (req, res) => {
    const month = String(req.query.month || "");
    if (!MONTH_RE.test(month)) return res.status(400).json({ error: "invalid month" });
    const shifts = getShiftsMonth(db, month)
      .map((r) => ({ userId: r.user_id, date: r.date, type: r.type, start: r.start, end: r.end }));
    res.json({ now: now(), month, shifts });
  });

  // Полная замена месяца одной кнопкой «Сохранить» (транзакция в db.js).
  // POST-алиас: прокси HDE.request живьём проверен только на GET/POST/PATCH —
  // панель шлёт POST, PUT оставлен для curl/интеграций.
  const saveSchedule = (req, res) => {
    const b = req.body || {};
    const month = String(b.month || "");
    if (!MONTH_RE.test(month)) return res.status(400).json({ error: "invalid month" });
    const shifts = normalizeShifts(b.shifts, month);
    if (shifts === null) return res.status(400).json({ error: "invalid shifts" });
    replaceShiftsMonth(db, month, shifts);
    res.json({ now: now(), ok: true, month, count: shifts.length });
  };
  app.put("/panel/schedule", saveSchedule);
  app.post("/panel/schedule", saveSchedule);
```

- [ ] **Step 4: Тесты зелёные**

Run: `node --experimental-sqlite --test test/app.test.js`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add src/app.js test/app.test.js
git commit -m "feat(api): GET/PUT /panel/schedule (табель месяца); старое расписание убрано из settings/state"
```

---

### Task 5: удалить легаси-расписание (schedule.js, миграция настройки)

**Files:**
- Modify: `backend/src/schedule.js` (удалить `parseSchedule`, `withinSchedule`, `ISO_DAY`; `SCHEDULE_TZ` оставить — экспортируемая констант-документация зоны, `HHMM` используется `usableShift`)
- Modify: `backend/src/db.js` (`openDb`: чистка осиротевшего ключа настройки)
- Test: `backend/test/schedule.test.js` (удалить тесты parseSchedule/withinSchedule), `backend/test/db.test.js`

**Interfaces:**
- Consumes: Task 3 и Task 4 уже сняли все импорты `parseSchedule`/`withinSchedule`.
- Produces: `settings.schedule` гарантированно отсутствует после старта.

- [ ] **Step 1: Проверить, что импортов не осталось**

Run: `grep -rn "parseSchedule\|withinSchedule" src/ test/`
Expected: только определения в `src/schedule.js` и старые тесты в `test/schedule.test.js`.

- [ ] **Step 2: Реализация**

В `openDb` (db.js), рядом с чисткой `skipped_disabled`:

```js
  // Глобальное расписание {days,start,end} заменено табелем смен (shifts) —
  // осиротевшую настройку вычищаем, чтобы не вводила в заблуждение при разборах БД.
  db.exec("DELETE FROM settings WHERE key = 'schedule';");
```

В `schedule.js` удалить: `parseSchedule`, `withinSchedule`, `ISO_DAY` и устаревшие части шапки-комментария (описание `{enabled, tz, days, start, end}`); шапку переписать:

```js
// Табель смен: чистые функции «в смене ли сейчас» (onShiftAt) и MSK-календарь.
// Здесь — МЯГКИЙ разбор ячеек для движка (мусор → ячейка игнорируется);
// строгая валидация ввода — normalizeShifts в app.js (PUT /panel/schedule).
```

В `test/schedule.test.js` удалить все тесты `parseSchedule`/`withinSchedule` и их импорт.

(Чистка ключа в `openDb` автотестом не покрывается: `:memory:` нельзя переоткрыть,
а городить файловую БД ради однострочного DELETE не стоит — паттерн уже обкатан
на `skipped_disabled` строкой выше.)

- [ ] **Step 3: Полный прогон**

Run: `npm test`
Expected: PASS все файлы (db, schedule, engine, app, picker, stats, hde).

- [ ] **Step 4: Commit**

```bash
git add src/schedule.js src/db.js test/schedule.test.js test/db.test.js
git commit -m "refactor(schedule): удалено глобальное окно {days,start,end} — источник истины теперь табель shifts"
```

---

### Task 6: panel/plugin.html — убрать блок «Расписание»

**Files:**
- Modify: `panel/plugin.html`

**Interfaces:**
- Consumes: `/panel/state.withinSchedule` (осталось, но блок-редактор ушёл).

- [ ] **Step 1: Удалить HTML-блок**

Удалить целиком `<details class="asg-card asg-acc">…</details>` с заголовком «Расписание» (строки ~289–312), на его месте оставить подсказку:

```html
    <p class="asg-hint asg-dim">Рабочее окно распределения задаётся табелем смен — раздел «График смен» (отдельная страница плагина).</p>
```

- [ ] **Step 2: Удалить JS**

- Строку `renderSchedule(st);` (в функции рендера state, ~790).
- Блок от комментария `// — Расписание: рендер из state...` до конца обработчика `$("asg-sched-save").addEventListener(...)` включительно (~994–1040): `DAYS_RU`, `SCHED_DEF`, `syncSchedFields`, `renderSchedule`, оба `addEventListener`.
- CSS-классы `asg-sched-*` в `<style>` (grep `sched` по файлу — вычистить осиротевшие правила).

- [ ] **Step 3: Проверка**

Run: `grep -n -i "sched" panel/plugin.html`
Expected: пусто (или только слово «расписание» в тексте подсказки). Открыть файл в браузере напрямую — страница должна дорисоваться до бейджа `HDE API недоступен — плагин открыт вне HDE?` без JS-ошибок в консоли (кроме отсутствия HDE).

- [ ] **Step 4: Commit**

```bash
git add panel/plugin.html
git commit -m "feat(panel): блок «Расписание» удалён — окно задаёт табель смен (отдельная страница)"
```

**Напоминание в чат после задачи:** содержимое plugin.html в админке HDE обновляется вручную.

---

### Task 7: panel/schedule.html — страница табеля

**Files:**
- Create: `panel/schedule.html`

**Interfaces:**
- Consumes: `GET /panel/staff` (список сотрудников, явный вызов при открытии), `GET/PUT /panel/schedule` (Task 4). Клиентские переменные плагина HDE: `API_BASE`, `AUTH_ID`; секрет — плейсхолдер `{{PLUGIN_SECRET}}` (как в plugin.html).

Требования UI из спеки (реализовать все): строки = сотрудники, колонки = дни; sticky имя-колонка и шапка дат; живой поиск по имени; выходной — бледная пустая ячейка, смены цветные, отпуск жёлтый; колонка «сегодня» подсвечена + автоскролл; зелёная точка «сейчас в смене»; пресеты-кисти (ДН 08–20, НЧ 20–08, ТП 09–18, ТП 10–19, ТП 08–17, отпуск, выходной, свой интервал); протяжка мышью; «копировать из предыдущего месяца»; сохранение кнопкой (bulk-PUT); пометка «по online» у сотрудников без ячеек.

- [ ] **Step 1: Создать файл целиком**

Полный код (bootstrap, `req`/`unwrap` — копия паттерна plugin.html; ES5-стиль):

```html
<!doctype html>
<html lang="ru">
<head>
<meta charset="utf-8">
<title>График смен</title>
<style>
  #shg-root { font: 13px/1.45 -apple-system, "Segoe UI", Roboto, Arial, sans-serif; color: #1f2430; padding: 12px; }
  .shg-toolbar { display: flex; align-items: center; gap: 10px; flex-wrap: wrap; margin-bottom: 10px; }
  .shg-toolbar h1 { font-size: 16px; margin: 0 8px 0 0; }
  .shg-badge { padding: 2px 10px; border-radius: 12px; background: #eef1f6; }
  .shg-badge.shg-err { background: #fde8e8; color: #b42318; }
  .shg-btn { padding: 5px 12px; border: 1px solid #cfd6e0; border-radius: 6px; background: #fff; cursor: pointer; }
  .shg-btn:disabled { opacity: .5; cursor: default; }
  .shg-btn-primary { background: #2563eb; border-color: #2563eb; color: #fff; font-weight: 600; }
  .shg-search { padding: 5px 10px; border: 1px solid #cfd6e0; border-radius: 6px; min-width: 220px; }
  .shg-month { font-weight: 700; min-width: 110px; text-align: center; }
  .shg-dirty { color: #b45309; font-weight: 600; display: none; }
  /* кисти */
  .shg-brushes { display: flex; gap: 6px; flex-wrap: wrap; align-items: center; margin-bottom: 10px; }
  .shg-brush { padding: 3px 10px; border-radius: 12px; border: 2px solid transparent; cursor: pointer; user-select: none; }
  .shg-brush.shg-active { border-color: #1f2430; }
  .shg-custom input[type=time] { width: 84px; }
  /* сетка: sticky имя и шапка. Выходной бледный, смены цветные — инверсия шума Excel. */
  .shg-wrap { overflow: auto; max-height: 72vh; border: 1px solid #e3e8ef; border-radius: 8px; }
  table.shg { border-collapse: separate; border-spacing: 0; }
  .shg th, .shg td { border-bottom: 1px solid #edf0f4; border-right: 1px solid #edf0f4; padding: 3px 6px; white-space: nowrap; text-align: center; min-width: 52px; }
  .shg thead th { position: sticky; top: 0; background: #f7f9fc; z-index: 2; }
  .shg th.shg-name, .shg td.shg-name { position: sticky; left: 0; background: #fff; z-index: 1; text-align: left; min-width: 170px; max-width: 220px; overflow: hidden; text-overflow: ellipsis; }
  .shg thead th.shg-name { z-index: 3; background: #f7f9fc; }
  .shg th.shg-we { color: #b42318; }            /* сб/вс в шапке */
  .shg .shg-today { background: #eef4ff !important; box-shadow: inset 0 0 0 1px #93b4f5; }
  .shg td.shg-cell { cursor: pointer; color: #8a93a3; }        /* выходной: пустой, бледный */
  .shg td.shg-cell.shg-shift { color: #10243e; font-weight: 600; }
  .shg td.shg-cell.shg-vac { background: #fef3c7; color: #92400e; font-weight: 600; }
  .shg-dot { display: inline-block; width: 8px; height: 8px; border-radius: 50%; background: #16a34a; margin-right: 6px; vertical-align: 1px; }
  .shg-soft { color: #8a93a3; font-size: 11px; margin-left: 6px; }
  .shg-legend { margin-top: 8px; color: #5b6472; }
</style>
</head>
<body>
<div id="shg-root">
  <div class="shg-toolbar">
    <h1>График смен</h1>
    <span id="shg-badge" class="shg-badge"><span id="shg-badge-text">загрузка…</span></span>
    <button type="button" class="shg-btn" id="shg-prev">←</button>
    <span class="shg-month" id="shg-month"></span>
    <button type="button" class="shg-btn" id="shg-next">→</button>
    <input type="search" class="shg-search" id="shg-search" placeholder="Найти сотрудника…">
    <button type="button" class="shg-btn" id="shg-copy">Копировать из прошлого месяца</button>
    <button type="button" class="shg-btn shg-btn-primary" id="shg-save">Сохранить месяц</button>
    <span class="shg-dirty" id="shg-dirty">есть несохранённые правки</span>
  </div>
  <div class="shg-brushes" id="shg-brushes"></div>
  <div class="shg-wrap"><table class="shg"><thead id="shg-head"></thead><tbody id="shg-body"></tbody></table></div>
  <p class="shg-legend">Кисть → клик или протяжка по ячейкам. Пустая ячейка — выходной. «по online» — график не заполнен: сотрудник получает тикеты по старой логике (только онлайн-статус). Ночная смена (конец ≤ начала) заканчивается на следующий день. Время — МСК.</p>
</div>
<script>
(function () {
  var booted = false;
  function initError(msg) {
    var b = document.getElementById("shg-badge"), t = document.getElementById("shg-badge-text");
    if (b) b.className = "shg-badge shg-err";
    if (t) t.textContent = msg;
  }
  function boot() {
    if (booted) return;
    booted = true;
    if (slowNote) clearTimeout(slowNote);
    try { main(); } catch (e) { initError("ошибка страницы: " + ((e && e.message) || e)); }
  }
  var slowNote = setTimeout(function () {
    if (booted) return;
    var t = document.getElementById("shg-badge-text");
    if (t) t.textContent = "подключение к HDE…";
  }, 3000);
  // Инвариант bootstrap (как plugin.html): ready может не прийти в «Разделе» —
  // подписка + fallback-опрос готовности HDE.request; ошибки init видны в бейдже.
  if (typeof HDE !== "undefined" && HDE && typeof HDE.on === "function") {
    try { HDE.on("ready", boot); } catch (e) {}
  }
  var waitedMs = 0;
  setTimeout(function poll() {
    if (booted) return;
    if (typeof HDE !== "undefined" && HDE && typeof HDE.request === "function") { boot(); return; }
    waitedMs += 200;
    if (waitedMs >= 10000) { initError("HDE API недоступен — плагин открыт вне HDE?"); return; }
    setTimeout(poll, 200);
  }, 300);

  function main() {
  var vars = HDE.vars || {};
  var API = vars.API_BASE;
  var AUTH = vars.AUTH_ID || null;
  if (!API) { initError("не задана клиентская переменная плагина API_BASE"); return; }

  function req(method, url, data) {
    var opts = { url: API + url, method: method, contentType: "application/json",
                 headers: { "X-Plugin-Secret": "{{PLUGIN_SECRET}}" } };
    if (AUTH) opts.auth = AUTH;
    if (data !== undefined) opts.data = data;
    return HDE.request(opts).then(unwrap);
  }
  function unwrap(res) { // HDE.request оборачивает тело по-разному — до объекта с now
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

  // — состояние —
  var MSK_MS = 3 * 3600 * 1000;
  function mskNow() { return new Date(Date.now() + MSK_MS); } // UTC-поля = МСК
  function ymd(d) { return d.toISOString().slice(0, 10); }
  var state = {
    month: ymd(mskNow()).slice(0, 7),
    staff: [],                 // [{id, name, online}]
    cells: {},                 // "uid|YYYY-MM-DD" -> {type, start, end}
    dirty: false,
    brush: null,               // null | {type:'shift',start,end} | {type:'vacation'} | {type:'off'}
    filter: "",
  };
  var PRESETS = [
    { label: "ДН 08–20", start: "08:00", end: "20:00", color: "#dbeafe" },
    { label: "НЧ 20–08", start: "20:00", end: "08:00", color: "#cffafe" },
    { label: "ТП 09–18", start: "09:00", end: "18:00", color: "#dcfce7" },
    { label: "ТП 10–19", start: "10:00", end: "19:00", color: "#fce7f3" },
    { label: "ТП 08–17", start: "08:00", end: "17:00", color: "#ede9fe" },
  ];
  function presetColor(s) { // цвет смене по совпадению с пресетом, иначе нейтральный
    for (var i = 0; i < PRESETS.length; i++) if (PRESETS[i].start === s.start && PRESETS[i].end === s.end) return PRESETS[i].color;
    return "#e2e8f0";
  }
  function daysInMonth(month) { // month 'YYYY-MM'
    var y = Number(month.slice(0, 4)), m = Number(month.slice(5, 7));
    return new Date(Date.UTC(y, m, 0)).getUTCDate();
  }
  function dateStr(month, day) { return month + "-" + String(day).padStart(2, "0"); }
  function shiftMonth(month, delta) {
    var y = Number(month.slice(0, 4)), m = Number(month.slice(5, 7)) - 1 + delta;
    var d = new Date(Date.UTC(y, m, 1));
    return d.toISOString().slice(0, 7);
  }
  // клиентская копия onShiftAt — только для зелёной точки «сейчас в смене»
  function onShiftNow(uid) {
    var now = mskNow();
    var hhmm = now.toISOString().slice(11, 16);
    var today = ymd(now), yest = ymd(new Date(now.getTime() - 86400000));
    var td = state.cells[uid + "|" + today], yd = state.cells[uid + "|" + yest];
    function ok(s) { return s && s.type === "shift" && s.start && s.end; }
    if (ok(td) && (td.end > td.start ? (td.start <= hhmm && hhmm < td.end) : hhmm >= td.start)) return true;
    if (ok(yd) && yd.end <= yd.start && hhmm < yd.end) return true;
    return false;
  }

  // — загрузка —
  function load() {
    $("shg-badge-text").textContent = "загрузка…";
    return req("GET", "/panel/staff").then(function (st) {
      state.staff = (st.staff || []).slice().sort(function (a, b) { return a.name.localeCompare(b.name, "ru"); });
      return loadMonth();
    }).catch(function (e) { initError("сотрудники не загрузились: " + ((e && e.message) || e)); });
  }
  function loadMonth() {
    return req("GET", "/panel/schedule?month=" + state.month).then(function (r) {
      state.cells = {};
      (r.shifts || []).forEach(function (s) {
        state.cells[s.userId + "|" + s.date] = { type: s.type, start: s.start, end: s.end };
      });
      state.dirty = false;
      render();
      $("shg-badge-text").textContent = "готово";
      $("shg-badge").className = "shg-badge";
    }).catch(function (e) { initError("табель не загрузился: " + ((e && e.message) || e)); });
  }

  // — рендер —
  function render() {
    $("shg-month").textContent = state.month;
    $("shg-dirty").style.display = state.dirty ? "" : "none";
    var n = daysInMonth(state.month);
    var todayStr = ymd(mskNow());
    var head = "<tr><th class=\"shg-name\">Сотрудник</th>";
    for (var d = 1; d <= n; d++) {
      var ds = dateStr(state.month, d);
      var dow = new Date(ds + "T00:00:00Z").getUTCDay(); // 0=вс
      head += "<th class=\"" + (dow === 0 || dow === 6 ? "shg-we " : "") + (ds === todayStr ? "shg-today" : "") + "\">" + d + "</th>";
    }
    $("shg-head").innerHTML = head + "</tr>";
    var f = state.filter.toLowerCase();
    var rows = "";
    state.staff.forEach(function (s) {
      if (f && s.name.toLowerCase().indexOf(f) < 0) return;
      var hasAny = false;
      for (var d = 1; d <= n; d++) if (state.cells[s.id + "|" + dateStr(state.month, d)]) { hasAny = true; break; }
      rows += "<tr><td class=\"shg-name\">" + (onShiftNow(s.id) ? "<span class=\"shg-dot\"></span>" : "")
        + esc(s.name) + (hasAny ? "" : "<span class=\"shg-soft\">по online</span>") + "</td>";
      for (var d2 = 1; d2 <= n; d2++) {
        var ds2 = dateStr(state.month, d2);
        var c = state.cells[s.id + "|" + ds2];
        var cls = "shg-cell", style = "", text = "";
        if (c && c.type === "vacation") { cls += " shg-vac"; text = "отп"; }
        else if (c) { cls += " shg-shift"; style = "background:" + presetColor(c); text = c.start.slice(0, 2) + "–" + c.end.slice(0, 2); }
        if (ds2 === todayStr) cls += " shg-today";
        rows += "<td class=\"" + cls + "\" style=\"" + style + "\" data-uid=\"" + s.id + "\" data-date=\"" + ds2 + "\">" + text + "</td>";
      }
      rows += "</tr>";
    });
    $("shg-body").innerHTML = rows;
    // автоскролл к «сегодня» — один раз после первого рендера текущего месяца
    if (!render.scrolled && state.month === todayStr.slice(0, 7)) {
      render.scrolled = true;
      var th = document.querySelector(".shg thead .shg-today");
      if (th) th.scrollIntoView({ block: "nearest", inline: "center" });
    }
  }
  function esc(s) { var d = document.createElement("div"); d.textContent = String(s == null ? "" : s); return d.innerHTML; }

  // — кисти —
  function renderBrushes() {
    var box = $("shg-brushes");
    box.innerHTML = "";
    function chip(label, color, brush) {
      var el = document.createElement("span");
      el.className = "shg-brush";
      el.style.background = color;
      el.textContent = label;
      el.addEventListener("click", function () {
        state.brush = brush;
        box.querySelectorAll(".shg-brush").forEach(function (x) { x.classList.remove("shg-active"); });
        el.classList.add("shg-active");
      });
      box.appendChild(el);
      return el;
    }
    PRESETS.forEach(function (p) { chip(p.label, p.color, { type: "shift", start: p.start, end: p.end }); });
    chip("отпуск", "#fef3c7", { type: "vacation" });
    chip("выходной", "#eef1f6", { type: "off" });
    // свой интервал
    var custom = document.createElement("span");
    custom.className = "shg-custom";
    custom.innerHTML = ' свой: <input type="time" id="shg-cs" value="09:00"> – <input type="time" id="shg-ce" value="18:00"> ';
    box.appendChild(custom);
    var cchip = chip("применить свой", "#e2e8f0", null);
    cchip.addEventListener("click", function () {
      var s = $("shg-cs").value, e = $("shg-ce").value;
      if (!s || !e) return;
      state.brush = { type: "shift", start: s, end: e }; // end <= start = ночная
    });
  }
  function applyBrush(td) {
    if (!state.brush || !td || !td.dataset || !td.dataset.uid) return;
    var key = td.dataset.uid + "|" + td.dataset.date;
    if (state.brush.type === "off") delete state.cells[key];
    else if (state.brush.type === "vacation") state.cells[key] = { type: "vacation", start: null, end: null };
    else state.cells[key] = { type: "shift", start: state.brush.start, end: state.brush.end };
    state.dirty = true;
    render();
  }
  // клик и протяжка
  var painting = false;
  $("shg-body").addEventListener("mousedown", function (e) {
    var td = e.target.closest("td.shg-cell");
    if (!td) return;
    painting = true;
    applyBrush(td);
    e.preventDefault();
  });
  $("shg-body").addEventListener("mouseover", function (e) {
    if (!painting) return;
    applyBrush(e.target.closest("td.shg-cell"));
  });
  document.addEventListener("mouseup", function () { painting = false; });

  // — тулбар —
  function guardDirty() {
    return !state.dirty || confirm("Есть несохранённые правки — уйти без сохранения?");
  }
  $("shg-prev").addEventListener("click", function () { if (guardDirty()) { state.month = shiftMonth(state.month, -1); render.scrolled = true; loadMonth(); } });
  $("shg-next").addEventListener("click", function () { if (guardDirty()) { state.month = shiftMonth(state.month, 1); render.scrolled = true; loadMonth(); } });
  $("shg-search").addEventListener("input", function (e) { state.filter = e.target.value; render(); });
  $("shg-copy").addEventListener("click", function () {
    var prev = shiftMonth(state.month, -1);
    req("GET", "/panel/schedule?month=" + prev).then(function (r) {
      var n = daysInMonth(state.month);
      (r.shifts || []).forEach(function (s) {
        var day = Number(s.date.slice(8, 10));
        if (day > n) return; // 31-е не влезает в короткий месяц
        state.cells[s.userId + "|" + dateStr(state.month, day)] = { type: s.type, start: s.start, end: s.end };
      });
      state.dirty = true;
      render();
    }).catch(function (e) { initError("прошлый месяц не загрузился: " + ((e && e.message) || e)); });
  });
  $("shg-save").addEventListener("click", function () {
    var shifts = [];
    Object.keys(state.cells).forEach(function (key) {
      if (key.split("|")[1].slice(0, 7) !== state.month) return; // PUT — только текущий месяц
      var c = state.cells[key];
      shifts.push({ userId: key.split("|")[0], date: key.split("|")[1], type: c.type, start: c.start, end: c.end });
    });
    $("shg-save").disabled = true;
    // POST (не PUT): прокси HDE.request живьём проверен только на GET/POST/PATCH.
    // shifts JSON-строкой: form-encoding прокси ломает вложенные структуры (как в plugin.html).
    req("POST", "/panel/schedule", { month: state.month, shifts: JSON.stringify(shifts) }).then(function (r) {
      $("shg-save").disabled = false;
      if (!r || r.ok !== true) { initError("не сохранилось: " + JSON.stringify(r)); return; }
      state.dirty = false;
      render();
      $("shg-badge-text").textContent = "сохранено: " + r.count + " ячеек";
      $("shg-badge").className = "shg-badge";
    }).catch(function (e) { $("shg-save").disabled = false; initError("не сохранилось: " + ((e && e.message) || e)); });
  });

  renderBrushes();
  load(); // одна загрузка при открытии страницы
  }
})();
</script>
</body>
</html>
```

- [ ] **Step 2: Smoke-проверка вне HDE**

Открыть `panel/schedule.html` в браузере напрямую (file://).
Expected: через ~10 сек бейдж «HDE API недоступен — плагин открыт вне HDE?», ноль ошибок JS в консоли до этого.

- [ ] **Step 3: Проверка API-контракта локально**

Из `backend/` при заполненном `.env` (или моком): `npm start`, затем:

```bash
curl -s -X PUT localhost:3000/panel/schedule -H "X-Plugin-Secret: $SECRET" -H "Content-Type: application/json" \
  -d '{"month":"2026-08","shifts":[{"userId":"1","date":"2026-08-01","type":"shift","start":"09:00","end":"18:00"}]}'
curl -s "localhost:3000/panel/schedule?month=2026-08" -H "X-Plugin-Secret: $SECRET"
```

Expected: `{"ok":true,...,"count":1}` и тот же массив обратно. (Порт — из `.env`.)

- [ ] **Step 4: Commit**

```bash
git add panel/schedule.html
git commit -m "feat(panel): страница «График смен» — табель с кистями, поиском, автоскроллом к сегодня"
```

**Напоминание в чат после задачи:** страницу нужно зарегистрировать в админке HDE вторым плагином-«Разделом» (с теми же клиентскими переменными `API_BASE`, `AUTH_ID` и подстановкой `{{PLUGIN_SECRET}}`); дальнейшие правки файла — обновлять вручную.

---

### Task 8: документация и финальный прогон

**Files:**
- Modify: `CLAUDE.md` (инвариант «Расписание» переписать под табель), `README.md` (раздел про расписание/панель)
- Modify: `docs/superpowers/specs/2026-07-13-shifts-schedule-design.md` (тип `user_id` в DDL: INTEGER → TEXT, как реализовано — консистентность с `operators`)

- [ ] **Step 1: CLAUDE.md**

Пункт-инвариант «**Расписание (`schedule` в settings)**…» заменить на:

```markdown
- **Табель смен (`shifts` в SQLite)** — персональные графики: ячейка (user, date) = смена `start–end` (МСК; `end <= start` — ночная, конец на следующий день) или `vacation`. Кандидат = в смене И online; сотрудник с хоть одной ячейкой в текущем месяце — «строгий» (пустой день = выходной), без единой ячейки — «мягкий» (по online, как раньше; безопасный выкат). Рабочее окно распределения: пустой месяц → 24/7; иначе открыто, если хоть у кого-то смена сейчас ИЛИ есть известные операторы (`operators`) без графика. Всё — локальный SQLite, 0 вызовов HDE (`shiftContext`/`inWindow` в engine.js, `onShiftAt` в schedule.js). Вне окна вебхуки пропускаются молча, очередь переармируется без HDE. `enabled=0` главнее табеля. Мягкий разбор ячеек — schedule.js; строгая валидация — `normalizeShifts` (PUT в app.js). Ретенция смен — по границе месяца (`prevMonthStartStr`), НЕ 7-дневная: иначе сломался бы признак «есть график в месяце». UI — отдельная страница `panel/schedule.html` (регистрируется в HDE вторым «Разделом», обновляется вручную); API `GET/PUT /panel/schedule` (bulk-замена месяца). Старое глобальное окно `{days,start,end}` удалено; ключ `settings.schedule` вычищается в `openDb`.
```

- [ ] **Step 2: README.md**

Найти описание расписания (grep «расписан») и заменить на краткое описание табеля + упоминание второй страницы плагина и её регистрации в админке HDE.

- [ ] **Step 3: Спека — тип колонки**

В DDL спеки заменить `user_id INTEGER NOT NULL` на `user_id TEXT NOT NULL` с примечанием «как operators.user_id; id сотрудников ходят строками по всему бекенду».

- [ ] **Step 4: Полный прогон тестов**

Run: `cd backend && npm test`
Expected: PASS все.

- [ ] **Step 5: Commit**

```bash
git add CLAUDE.md README.md docs/superpowers/specs/2026-07-13-shifts-schedule-design.md
git commit -m "docs: табель смен — инвариант в CLAUDE.md, README, тип user_id в спеке"
```

---

## Вне плана (деплой, вручную)

1. `scp` на прод: `backend/src/*.js` (память: прод-деплой — ручной scp, не git; md5-сверка через `git archive`).
2. Рестарт сервиса; проверить `/health` и `/stats`.
3. В админке HDE: обновить содержимое `plugin.html`, зарегистрировать `schedule.html` вторым «Разделом» (те же `API_BASE`/`AUTH_ID`/`{{PLUGIN_SECRET}}`).
4. Заполнить табель на текущий месяц; проверить бейдж «в окне» в `/panel/state` и первое назначение.
