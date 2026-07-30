# Импорт табеля смен из Google-таблицы — план реализации

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Держать таблицу `shifts` в соответствии с Google-таблицей «005. Техподдержка_2026»: лист нужного месяца находится сам, ночной cron применяет изменения, администратор может импортировать вручную с предпросмотром.

**Architecture:** Новый модуль `backend/src/sheets.js` — единственная точка исходящих вызовов к `docs.google.com` (по образцу `hde.js` для HDE) плюс чистые функции разбора. Три endpoint'а в `app.js`: `preview` (сеть, без записи), `apply` (запись, без сети), `run` (для cron: сеть + запись под защитами). Планировщик системный (crontab на проде), в процессе Node новых таймеров нет.

**Tech Stack:** Node.js ≥ 22.5 (ESM, `node:sqlite`, встроенный `fetch`), express, `node:test` + `node:assert/strict`, supertest. Новых npm-зависимостей нет.

Спека: [docs/superpowers/specs/2026-07-30-google-sheets-schedule-sync-design.md](../specs/2026-07-30-google-sheets-schedule-sync-design.md).

## Global Constraints

- Node.js ≥ 22.5; все команды тестов и запуска — с флагом `--experimental-sqlite` (уже в npm-скриптах). Рабочая директория для всех команд — `backend/`.
- Новых npm-зависимостей не добавлять.
- 0 вызовов HDE на всём пути импорта.
- Новых таймеров (`setInterval`/`setTimeout`) в процессе Node не появляется.
- Исходящая сеть к `docs.google.com` — только внутри `sheets.js`, с таймаутом 10 000 мс и лимитом тела 2 000 000 байт.
- Запись в таблицу `shifts` — только через существующий `replaceShiftsMonth` из `db.js`.
- Снаружи (из тела запроса) URL не принимается никогда: принимается `spreadsheetId`, соответствующий `^[A-Za-z0-9_-]{20,60}$`, URL строит `sheets.js`.
- Комментарии в коде — по-русски, как во всём репозитории; объяснять «почему», а не «что».
- Коммитить строго перечисленные пути и никогда `git add -A`/`git add .` (в репозитории работает параллельный агент, общий индекс перехватывается). Для уже отслеживаемых файлов: `git commit -m "..." -- <paths>`. Для новых файлов сначала `git add <те же paths>` (на untracked `commit -- <path>` падает с `did not match any file`), затем тот же `git commit -- <paths>`.
- `spreadsheetId` живой таблицы: `1UMN5Wgxja43jtocAtVuXps5RE3RKGpUXe2CCfujpymQ`. Живые gid: июль 2026 — `1171187536`, август 2026 — `2054402531`.

---

### Task 1: `sheets.js` — разбор CSV, списка листов, поиск листа месяца

**Files:**
- Create: `backend/src/sheets.js`
- Test: `backend/test/sheets.test.js`

**Interfaces:**
- Consumes: ничего.
- Produces:
  - `parseCsv(text: string) => string[][]`
  - `parseTabs(html: string) => Array<{ name: string, gid: string }>`
  - `tabForMonth(tabs: Array<{name,gid}>, month: string, pattern?: string) => { gid: string } | { error: string }`
  - `RU_MONTHS: string[]` (12 названий, именительный падеж, нижний регистр)

- [ ] **Step 1: Write the failing test**

Создать `backend/test/sheets.test.js`:

```js
import { test } from "node:test";
import assert from "node:assert/strict";
import { parseCsv, parseTabs, tabForMonth } from "../src/sheets.js";

test("parseCsv: неквотированный формат export", () => {
  const rows = parseCsv("a,b,c\r\n1,,3\r\n");
  assert.deepEqual(rows, [["a", "b", "c"], ["1", "", "3"]]);
});

test("parseCsv: квотированный формат gviz, кавычки внутри поля и запятая в поле", () => {
  const rows = parseCsv('"01.07.2026","ср","ТП (09-18)"\n"a,b","он ""ушёл"""\n');
  assert.deepEqual(rows, [["01.07.2026", "ср", "ТП (09-18)"], ["a,b", 'он "ушёл"']]);
});

test("parseCsv: перевод строки внутри квотированного поля не рвёт строку", () => {
  const rows = parseCsv('"one\ntwo",x\n');
  assert.deepEqual(rows, [["one\ntwo", "x"]]);
});

test("parseTabs: имена триммятся, gid берётся из pageUrl", () => {
  // Форма записи — как в живом /htmlview: экранированные слэши, name с хвостовым пробелом.
  const html = 'items.push({name: "\\u0420\\u0430\\u0441 \\u0418\\u044e\\u043b\\u044c 2026 ", pageUrl: "https:\\/\\/docs.google.com\\/spreadsheets\\/d\\/X\\/htmlview\\/sheet?headers=false&gid=1171187536"});'
    + 'items.push({name: "\\u0423\\u0440\\u043e\\u043a\\u0438", pageUrl: "https:\\/\\/docs.google.com\\/x?gid=1030006919"});';
  assert.deepEqual(parseTabs(html), [
    { name: "Рас Июль 2026", gid: "1171187536" },
    { name: "Уроки", gid: "1030006919" },
  ]);
});

test("tabForMonth: находит лист по шаблону, хвостовой пробел и регистр не мешают", () => {
  const tabs = [{ name: "Расписание Июль 2026 ", gid: "1" }, { name: "Расписание Август 2026", gid: "2" }];
  assert.deepEqual(tabForMonth(tabs, "2026-08"), { gid: "2" });
  assert.deepEqual(tabForMonth(tabs, "2026-07"), { gid: "1" });
});

test("tabForMonth: нет листа и несколько листов — отказ с причиной, не догадка", () => {
  const tabs = [{ name: "Расписание Июль 2026", gid: "1" }, { name: "расписание  июль  2026", gid: "9" }];
  const none = tabForMonth([{ name: "Уроки", gid: "3" }], "2026-09");
  assert.match(none.error, /не найден/);
  const many = tabForMonth(tabs, "2026-07");
  assert.match(many.error, /больше одного/);
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `node --experimental-sqlite --test test/sheets.test.js`
Expected: FAIL — `Cannot find module '../src/sheets.js'`.

- [ ] **Step 3: Write minimal implementation**

Создать `backend/src/sheets.js`:

```js
// Импорт табеля смен из Google-таблицы. Здесь И чистый разбор (CSV, список листов,
// раскладка табеля), И единственная точка исходящих вызовов к docs.google.com —
// по образцу hde.js для HDE. Сеть отделена от разбора: парсер тестируется на
// зафиксированных фрагментах реальных ответов, без моков fetch.

// Минимальный RFC4180: /export отдаёт поля без кавычек, /gviz — все в кавычках,
// парсер обязан есть оба формата (см. docs/superpowers/specs, «Живые факты»).
export function parseCsv(text) {
  const rows = [];
  let row = [], field = "", quoted = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (quoted) {
      if (c === '"') {
        if (text[i + 1] === '"') { field += '"'; i++; } else quoted = false;
      } else field += c;
    } else if (c === '"') quoted = true;
    else if (c === ",") { row.push(field); field = ""; }
    else if (c === "\n") { row.push(field); rows.push(row); row = []; field = ""; }
    else if (c !== "\r") field += c;
  }
  if (field !== "" || row.length) { row.push(field); rows.push(row); }
  return rows;
}

// Строковый литерал из инлайн-скрипта htmlview: \uXXXX и \/ → нормальные символы.
function unescapeJsString(s) {
  return String(s)
    .replace(/\\u([0-9a-fA-F]{4})/g, (_, h) => String.fromCharCode(parseInt(h, 16)))
    .replace(/\\(.)/g, "$1");
}

// Карта «имя листа → gid» из /htmlview. Нужна потому, что обращаться к листу по
// имени нельзя: gviz с параметром sheet=<имя> живьём отдал ЧУЖОЙ лист (проверено
// 2026-07-30), а gid нового месяца заранее неизвестен.
const TAB_RE = /items\.push\(\{name:\s*"((?:[^"\\]|\\.)*)",\s*pageUrl:\s*"((?:[^"\\]|\\.)*)"/g;
export function parseTabs(html) {
  const out = [];
  for (const m of String(html).matchAll(TAB_RE)) {
    const name = unescapeJsString(m[1]).trim(); // у живого июльского листа в имени хвостовой пробел
    const gid = (unescapeJsString(m[2]).match(/[?&]gid=(\d+)/) || [])[1];
    if (name && gid) out.push({ name, gid });
  }
  return out;
}

export const RU_MONTHS = [
  "январь", "февраль", "март", "апрель", "май", "июнь",
  "июль", "август", "сентябрь", "октябрь", "ноябрь", "декабрь",
];

function normName(s) { return String(s).toLowerCase().replace(/\s+/g, " ").trim(); }

// Лист месяца по шаблону имени. Ноль совпадений — отказ (это и есть сигнал «график
// на новый месяц не заведён»); больше одного — тоже отказ: угадывать, какой из двух
// листов настоящий, нельзя, иначе импорт затрёт месяц данными черновика.
export function tabForMonth(tabs, month, pattern = "Расписание {month} {year}") {
  const mi = Number(String(month).slice(5, 7)) - 1;
  if (!(mi >= 0 && mi < 12)) return { error: `невалидный месяц: ${month}` };
  const want = normName(String(pattern)
    .replace("{month}", RU_MONTHS[mi])
    .replace("{year}", String(month).slice(0, 4)));
  const hits = (tabs || []).filter((t) => normName(t.name) === want);
  if (!hits.length) return { error: `лист «${want}» не найден в таблице` };
  if (hits.length > 1) return { error: `листов «${want}» больше одного (${hits.length})` };
  return { gid: String(hits[0].gid) };
}
```

- [ ] **Step 4: Run test to verify it passes**

Run: `node --experimental-sqlite --test test/sheets.test.js`
Expected: PASS, 6 тестов.

- [ ] **Step 5: Commit**

```bash
git commit -m "feat(sheets): разбор CSV и карта листов Google-таблицы

parseCsv ест оба формата экспорта (export без кавычек, gviz в кавычках).
tabForMonth ищет лист месяца по имени из /htmlview, потому что gviz с
параметром sheet=<имя> живьём отдаёт чужой лист; ноль и больше одного
совпадения — отказ, а не догадка.

Co-Authored-By: Claude Opus 5 (1M context) <noreply@anthropic.com>" -- backend/src/sheets.js backend/test/sheets.test.js
```

---

### Task 2: разбор раскладки табеля и маппинг имён

**Files:**
- Modify: `backend/src/sheets.js` (дописать в конец)
- Create: `backend/test/fixtures/schedule-july-2026.csv`
- Create: `backend/test/fixtures/schedule-august-2026.csv`
- Test: `backend/test/sheets.test.js` (дописать)

**Interfaces:**
- Consumes: `parseCsv` из Task 1.
- Produces:
  - `parseTimesheet(rows: string[][], opts?: { internshipHours?: string }) => { month: string, names: string[], cells: Array<{name,date,type,start,end}>, report: { foreignRows: string[], ambiguous: Array<{name,date,value}>, unrecognized: Array<{name,date,value}>, error?: string } }`
    — `type` = `"shift" | "vacation"`, `date` = `YYYY-MM-DD`, `start`/`end` = `HH:MM` или `null`.
  - `mapToShifts(cells, nameMap: Record<string,string>) => { shifts: Array<{userId,date,type,start,end}>, unmapped: string[] }`

- [ ] **Step 1: Создать фикстуры**

Фикстуры рукописные, но воспроизводят все ловушки живых листов (проверенные 2026-07-30): подпись месяца в шапке врёт, у имени бывает хвостовой пробел, порядок колонок между месяцами разный, под таблицей итог и легенда, в одной ячейке два интервала.

`backend/test/fixtures/schedule-july-2026.csv` (формат `gviz` — всё в кавычках):

```
"",""
"  Июнь 2026","                    ","Бурденюк А. ","Даниил Ф.","Пискунов А.","Зеленов Д."
"01.07.2026","ср","ДН (08-20)","day|time off","ТП (09-18)","ТП (10-19)"
"02.07.2026","чт","НЧ (20-08)","Стажировка","ТП (11-13)","отпуск"
"03.07.2026","пт","Больничный","Стажировка","ТП (21-07)","П (09-18) и ( 21-07"
"04.07.2026","сб","day|time off","day|time off","ТП (09:30-18:30)","вопрос?"
"01.06.2026","пн","ДН (08-20)","day|time off","ТП (09-18)","ТП (10-19)"
"Раб.дн. в мес.:","20","","","",""
"","","","","","Сотрудник проходит стажировку, рабочий день с 9:00 до 18:00, рабочая неделя пн-пт."
```

`backend/test/fixtures/schedule-august-2026.csv` (порядок колонок другой — как в живом августе):

```
"",""
"  Август 2026","                    ","Даниил Ф.","Бурденюк А."
"01.08.2026","сб","ДН (08-20)","day|time off"
"02.08.2026","вс","НЧ (20-08)","ТП (10-19)"
```

- [ ] **Step 2: Write the failing test**

Дописать в `backend/test/sheets.test.js`:

```js
import { readFileSync } from "node:fs";
import { parseTimesheet, mapToShifts } from "../src/sheets.js";

const fixture = (name) => parseCsv(readFileSync(new URL(`./fixtures/${name}`, import.meta.url), "utf8"));

test("parseTimesheet: месяц берётся из дат колонки A, а не из подписи в шапке", () => {
  const r = parseTimesheet(fixture("schedule-july-2026.csv"));
  assert.equal(r.month, "2026-07"); // в шапке стоит «Июнь 2026» — живая ловушка листа
  assert.deepEqual(r.names, ["Бурденюк А.", "Даниил Ф.", "Пискунов А.", "Зеленов Д."]);
});

test("parseTimesheet: часы, ночные смены, отпуск, больничный, стажировка, выходной", () => {
  const r = parseTimesheet(fixture("schedule-july-2026.csv"));
  const cell = (name, date) => r.cells.find((c) => c.name === name && c.date === date);
  assert.deepEqual(cell("Бурденюк А.", "2026-07-01"), { name: "Бурденюк А.", date: "2026-07-01", type: "shift", start: "08:00", end: "20:00" });
  assert.deepEqual(cell("Бурденюк А.", "2026-07-02"), { name: "Бурденюк А.", date: "2026-07-02", type: "shift", start: "20:00", end: "08:00" }); // ночная
  assert.deepEqual(cell("Пискунов А.", "2026-07-04"), { name: "Пискунов А.", date: "2026-07-04", type: "shift", start: "09:30", end: "18:30" }); // минуты
  assert.deepEqual(cell("Даниил Ф.", "2026-07-02"), { name: "Даниил Ф.", date: "2026-07-02", type: "shift", start: "09:00", end: "18:00" }); // Стажировка
  assert.equal(cell("Зеленов Д.", "2026-07-02").type, "vacation");   // отпуск
  assert.equal(cell("Бурденюк А.", "2026-07-03").type, "vacation");  // Больничный
  assert.equal(cell("Бурденюк А.", "2026-07-04"), undefined);        // day|time off → ячейки нет
});

test("parseTimesheet: часы стажировки настраиваются", () => {
  const r = parseTimesheet(fixture("schedule-july-2026.csv"), { internshipHours: "10:00-19:00" });
  const c = r.cells.find((x) => x.name === "Даниил Ф." && x.date === "2026-07-02");
  assert.deepEqual([c.start, c.end], ["10:00", "19:00"]);
});

test("parseTimesheet: два интервала — ambiguous, мусор — unrecognized, чужой месяц и итог — в отчёт", () => {
  const r = parseTimesheet(fixture("schedule-july-2026.csv"));
  assert.deepEqual(r.report.ambiguous, [{ name: "Зеленов Д.", date: "2026-07-03", value: "П (09-18) и ( 21-07" }]);
  assert.deepEqual(r.report.unrecognized, [{ name: "Зеленов Д.", date: "2026-07-04", value: "вопрос?" }]);
  assert.deepEqual(r.report.foreignRows, ["01.06.2026"]);
  // строки «Раб.дн. в мес.» и легенды не имеют даты в колонке A → в cells их нет
  assert.equal(r.cells.some((c) => /стажировку/.test(c.name)), false);
});

test("parseTimesheet: другой порядок колонок в другом месяце не ломает привязку к имени", () => {
  const r = parseTimesheet(fixture("schedule-august-2026.csv"));
  assert.equal(r.month, "2026-08");
  const c = r.cells.find((x) => x.name === "Бурденюк А." && x.date === "2026-08-02");
  assert.deepEqual([c.start, c.end], ["10:00", "19:00"]);
});

test("parseTimesheet: нет ни одной строки с датой → error, пустой результат", () => {
  const r = parseTimesheet([["Уроки"], ["", ""]]);
  assert.equal(r.cells.length, 0);
  assert.match(r.report.error, /дат/);
});

test("mapToShifts: несопоставленные имена не попадают в импорт, а в unmapped", () => {
  const cells = [
    { name: "Бурденюк А.", date: "2026-07-01", type: "shift", start: "08:00", end: "20:00" },
    { name: "Пискунов А.", date: "2026-07-01", type: "vacation", start: null, end: null },
  ];
  const r = mapToShifts(cells, { "  бурденюк   а. ": "65" }); // регистр и пробелы нормализуются
  assert.deepEqual(r.shifts, [{ userId: "65", date: "2026-07-01", type: "shift", start: "08:00", end: "20:00" }]);
  assert.deepEqual(r.unmapped, ["Пискунов А."]);
});
```

- [ ] **Step 3: Run test to verify it fails**

Run: `node --experimental-sqlite --test test/sheets.test.js`
Expected: FAIL — `parseTimesheet is not a function`.

- [ ] **Step 4: Write minimal implementation**

Дописать в конец `backend/src/sheets.js`:

```js
const DATE_RE = /^(\d{2})\.(\d{2})\.(\d{4})$/;
// Интервал часов: скобки не обязательны, минуты опциональны («08-20», «09:30-18:30»).
const RANGE_RE = /(\d{1,2})(?::(\d{2}))?\s*[-–]\s*(\d{1,2})(?::(\d{2}))?/;
const RANGE_ALL_RE = /\d{1,2}(?::\d{2})?\s*[-–]\s*\d{1,2}(?::\d{2})?/g;

function hhmm(h, m) {
  const H = Number(h), M = Number(m || 0);
  if (!(H >= 0 && H <= 23 && M >= 0 && M <= 59)) return null;
  return String(H).padStart(2, "0") + ":" + String(M).padStart(2, "0");
}

// Разбор одной ячейки. Мягкий: непонятное не пишется, но и не роняет импорт —
// состав непонятого уезжает в report и виден в предпросмотре.
function parseCell(raw, internship) {
  const v = String(raw ?? "").replace(/\s+/g, " ").trim();
  if (!v) return { kind: "none" };
  const low = v.toLowerCase();
  // Два интервала в одной ячейке («П (09-18) и ( 21-07» — такая в живом листе есть):
  // угадывать, какой из них рабочий, нельзя. Считаем по «свободному» шаблону, потому
  // что у второго интервала в этой ячейке нет закрывающей скобки.
  const found = v.match(RANGE_ALL_RE) || [];
  if (found.length > 1) return { kind: "ambiguous" };
  if (found.length === 1) {
    const m = v.match(RANGE_RE);
    const start = hhmm(m[1], m[2]), end = hhmm(m[3], m[4]);
    return start && end ? { kind: "shift", start, end } : { kind: "unrecognized" };
  }
  // Правило «пн-пт» из легенды листа в коде не дублируется: выходные стажёра в самом
  // листе уже помечены day|time off, и текст ячейки главнее легенды.
  if (low === "стажировка") return { kind: "shift", start: internship.start, end: internship.end };
  if (low === "отпуск" || low === "больничный") return { kind: "vacation" };
  if (low === "day|time off") return { kind: "none" };
  return { kind: "unrecognized" };
}

function parseInternship(spec) {
  const m = String(spec || "").match(RANGE_RE);
  const start = m && hhmm(m[1], m[2]), end = m && hhmm(m[3], m[4]);
  return { start: start || "09:00", end: end || "18:00" };
}

// Раскладка листа: строка данных = дата DD.MM.YYYY в колонке A (итог «Раб.дн. в мес.»
// и строки-легенда под таблицей отваливаются сами), шапка = последняя непустая строка
// выше первой строки данных, сотрудники — её ячейки от колонки C.
export function parseTimesheet(rows, { internshipHours = "09:00-18:00" } = {}) {
  const internship = parseInternship(internshipHours);
  const empty = { month: "", names: [], cells: [], report: { foreignRows: [], ambiguous: [], unrecognized: [] } };
  const isData = (r) => DATE_RE.test(String((r && r[0]) ?? "").trim());
  const firstData = (rows || []).findIndex(isData);
  if (firstData < 0) return { ...empty, report: { ...empty.report, error: "в листе нет строк с датой DD.MM.YYYY" } };

  let header = null;
  for (let i = firstData - 1; i >= 0; i--) {
    if ((rows[i] || []).some((c, idx) => idx >= 2 && String(c ?? "").trim())) { header = rows[i]; break; }
  }
  if (!header) return { ...empty, report: { ...empty.report, error: "не найдена строка-шапка с именами" } };

  const names = [], colName = new Map();
  for (let col = 2; col < header.length; col++) {
    const name = String(header[col] ?? "").replace(/\s+/g, " ").trim();
    if (!name) continue;
    names.push(name);
    colName.set(col, name);
  }

  // Месяц — мода месяцев дат колонки A: подпись в шапке врёт (в живом июльском листе
  // A2 = «Июнь 2026»), имя листа тоже не источник истины.
  const dataRows = rows.filter(isData);
  const tally = new Map();
  for (const r of dataRows) {
    const m = String(r[0]).trim().match(DATE_RE);
    const key = `${m[3]}-${m[2]}`;
    tally.set(key, (tally.get(key) || 0) + 1);
  }
  const month = [...tally.entries()].sort((a, b) => b[1] - a[1])[0][0];

  const cells = [], report = { foreignRows: [], ambiguous: [], unrecognized: [] };
  for (const r of dataRows) {
    const m = String(r[0]).trim().match(DATE_RE);
    const date = `${m[3]}-${m[2]}-${m[1]}`;
    if (!date.startsWith(month + "-")) { report.foreignRows.push(String(r[0]).trim()); continue; }
    for (const [col, name] of colName) {
      const value = String(r[col] ?? "").replace(/\s+/g, " ").trim();
      const c = parseCell(value, internship);
      if (c.kind === "none") continue;
      if (c.kind === "ambiguous") { report.ambiguous.push({ name, date, value }); continue; }
      if (c.kind === "unrecognized") { report.unrecognized.push({ name, date, value }); continue; }
      cells.push(c.kind === "vacation"
        ? { name, date, type: "vacation", start: null, end: null }
        : { name, date, type: "shift", start: c.start, end: c.end });
    }
  }
  return { month, names, cells, report };
}

// Имя из шапки → HDE userId по настройке. Кого нет в маппинге — в unmapped: так лист
// с колонками чужой команды фильтруется без отдельной настройки.
export function mapToShifts(cells, nameMap) {
  const byNorm = new Map(Object.entries(nameMap || {}).map(([k, v]) => [normName(k), String(v)]));
  const shifts = [], unmapped = new Set();
  for (const c of cells || []) {
    const userId = byNorm.get(normName(c.name));
    if (!userId) { unmapped.add(c.name); continue; }
    shifts.push({ userId, date: c.date, type: c.type, start: c.start, end: c.end });
  }
  return { shifts, unmapped: [...unmapped] };
}
```

- [ ] **Step 5: Run test to verify it passes**

Run: `node --experimental-sqlite --test test/sheets.test.js`
Expected: PASS, 13 тестов.

- [ ] **Step 6: Commit**

```bash
git commit -m "feat(sheets): разбор раскладки табеля и маппинг имён на userId

Месяц определяется модой дат колонки A: подпись в шапке живого июльского
листа врёт (A2 «Июнь 2026» при июльских датах), имя листа тоже не источник
истины. Привязка к сотруднику — по имени из шапки, не по позиции: в августе
порядок колонок другой. Ячейка с двумя интервалами и мусор не пишутся, но и
не роняют импорт — состав виден в предпросмотре.

Co-Authored-By: Claude Opus 5 (1M context) <noreply@anthropic.com>" -- backend/src/sheets.js backend/test/sheets.test.js backend/test/fixtures/schedule-july-2026.csv backend/test/fixtures/schedule-august-2026.csv
```

---

### Task 3: сетевой слой `createSheets`

**Files:**
- Modify: `backend/src/sheets.js` (дописать в конец)
- Test: `backend/test/sheets.test.js` (дописать)

**Interfaces:**
- Consumes: `parseTabs` (Task 1).
- Produces: `createSheets({ fetchImpl?, timeoutMs?, maxBytes? }) => { listTabs(sheetId) => Promise<Array<{name,gid}>>, fetchCsv(sheetId, gid) => Promise<string> }`; `SHEET_ID_RE`.

- [ ] **Step 1: Write the failing test**

Дописать в `backend/test/sheets.test.js`:

```js
import { createSheets, SHEET_ID_RE } from "../src/sheets.js";

const OK_ID = "1UMN5Wgxja43jtocAtVuXps5RE3RKGpUXe2CCfujpymQ";
function res(body, { status = 200, type = "text/csv" } = {}) {
  return { status, ok: status >= 200 && status < 300, headers: { get: () => type }, text: async () => body };
}

test("SHEET_ID_RE: живой id проходит, мусор и URL — нет", () => {
  assert.equal(SHEET_ID_RE.test(OK_ID), true);
  assert.equal(SHEET_ID_RE.test("https://docs.google.com/spreadsheets/d/" + OK_ID), false);
  assert.equal(SHEET_ID_RE.test("short"), false);
});

test("fetchCsv: URL строится сам, снаружи принимается только id", async () => {
  const seen = [];
  const s = createSheets({ fetchImpl: async (url) => { seen.push(url); return res("a,b\n"); } });
  const csv = await s.fetchCsv(OK_ID, "1171187536");
  assert.equal(csv, "a,b\n");
  assert.equal(seen[0], `https://docs.google.com/spreadsheets/d/${OK_ID}/export?format=csv&gid=1171187536`);
});

test("fetchCsv: HTML вместо CSV — ошибка про недоступную таблицу, а не молчаливый мусор", async () => {
  const s = createSheets({ fetchImpl: async () => res("<html>login</html>", { type: "text/html; charset=utf-8" }) });
  await assert.rejects(() => s.fetchCsv(OK_ID, "1"), /анонимно|CSV/);
});

test("fetchCsv: невалидный id и gid до сети не доходят", async () => {
  let called = 0;
  const s = createSheets({ fetchImpl: async () => { called++; return res("x"); } });
  await assert.rejects(() => s.fetchCsv("bad", "1"), /sheet_id/);
  await assert.rejects(() => s.fetchCsv(OK_ID, "abc"), /gid/);
  assert.equal(called, 0);
});

test("fetchCsv: HTTP-ошибка источника пробрасывается с кодом", async () => {
  const s = createSheets({ fetchImpl: async () => res("nope", { status: 401, type: "text/html" }) });
  await assert.rejects(() => s.fetchCsv(OK_ID, "1"), /401/);
});

test("listTabs: тянет htmlview и отдаёт карту листов", async () => {
  const html = 'items.push({name: "Расписание Август 2026", pageUrl: "https:\\/\\/x?gid=2054402531"});';
  const seen = [];
  const s = createSheets({ fetchImpl: async (url) => { seen.push(url); return res(html, { type: "text/html" }); } });
  assert.deepEqual(await s.listTabs(OK_ID), [{ name: "Расписание Август 2026", gid: "2054402531" }]);
  assert.equal(seen[0], `https://docs.google.com/spreadsheets/d/${OK_ID}/htmlview`);
});

test("лимит тела: слишком большой ответ отклоняется", async () => {
  const s = createSheets({ maxBytes: 10, fetchImpl: async () => res("0123456789012345") });
  await assert.rejects(() => s.fetchCsv(OK_ID, "1"), /велик/);
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `node --experimental-sqlite --test test/sheets.test.js`
Expected: FAIL — `createSheets is not a function`.

- [ ] **Step 3: Write minimal implementation**

Дописать в конец `backend/src/sheets.js`:

```js
// spreadsheetId, а не URL: снаружи URL не принимается вообще, иначе endpoint панели
// стал бы SSRF-примитивом (бекенд ходит из прод-сети).
export const SHEET_ID_RE = /^[A-Za-z0-9_-]{20,60}$/;
const GID_RE = /^\d{1,20}$/;
const BASE = "https://docs.google.com/spreadsheets/d";

export function createSheets({ fetchImpl = fetch, timeoutMs = 10000, maxBytes = 2000000 } = {}) {
  async function get(url, { expectCsv = false } = {}) {
    const ac = new AbortController();
    // Таймаут локальный: таймер живёт только внутри запроса и снимается в finally —
    // «новых таймеров в процессе» это не создаёт (event loop не держится).
    const timer = setTimeout(() => ac.abort(), timeoutMs);
    try {
      const r = await fetchImpl(url, { redirect: "follow", signal: ac.signal });
      const type = String((r.headers && r.headers.get("content-type")) || "");
      if (!r.ok) throw new Error(`источник ответил HTTP ${r.status}`);
      const body = await r.text();
      if (body.length > maxBytes) throw new Error(`ответ слишком велик (${body.length} байт)`);
      // Ловушка «страница логина», та же, что у HDE: на закрытую таблицу Google отдаёт
      // HTML, а не 403 — без этой проверки в парсер уехал бы HTML и месяц обнулился бы.
      if (expectCsv && !/text\/csv/i.test(type)) {
        throw new Error(`вместо CSV пришёл ${type || "неизвестный тип"} — таблица недоступна анонимно?`);
      }
      return body;
    } finally {
      clearTimeout(timer);
    }
  }
  function checkId(sheetId) {
    if (!SHEET_ID_RE.test(String(sheetId || ""))) throw new Error("невалидный sheet_id");
  }
  return {
    async listTabs(sheetId) {
      checkId(sheetId);
      return parseTabs(await get(`${BASE}/${sheetId}/htmlview`));
    },
    async fetchCsv(sheetId, gid) {
      checkId(sheetId);
      if (!GID_RE.test(String(gid || ""))) throw new Error("невалидный gid");
      return get(`${BASE}/${sheetId}/export?format=csv&gid=${gid}`, { expectCsv: true });
    },
  };
}
```

- [ ] **Step 4: Run test to verify it passes**

Run: `node --experimental-sqlite --test test/sheets.test.js`
Expected: PASS, 20 тестов.

- [ ] **Step 5: Commit**

```bash
git commit -m "feat(sheets): сетевой слой с таймаутом, лимитом тела и проверкой CSV

Единственная точка исходящих вызовов к docs.google.com. Снаружи принимается
только spreadsheetId (URL строится внутри) — иначе endpoint панели стал бы
SSRF-примитивом. HTML вместо CSV = ловушка «страница логина», та же, что у
HDE: без проверки типа в парсер уехал бы HTML и месяц обнулился бы.

Co-Authored-By: Claude Opus 5 (1M context) <noreply@anthropic.com>" -- backend/src/sheets.js backend/test/sheets.test.js
```

---

### Task 4: настройки импорта в `settings`

**Files:**
- Modify: `backend/src/app.js` (`settingsPayload` ~строка 176; `PATCH /panel/settings` ~строки 290-343)
- Test: `backend/test/app.test.js` (дописать)

**Interfaces:**
- Consumes: `getSetting`/`setSetting` (`db.js`), `SHEET_ID_RE` (Task 3).
- Produces: ключи `settings`: `sheet_id`, `sheet_name_map` (JSON-объект строкой), `sheet_tab_pattern`, `sheet_internship_hours`, `sheet_sync_enabled`; в `settingsPayload()` — те же имена, `sheet_name_map` уже распарсенным объектом, `sheet_sync_enabled` булевым.

- [ ] **Step 1: Write the failing test**

Дописать в `backend/test/app.test.js`:

```js
test("settings: дефолты импорта из таблицы", async () => {
  const db = openDb(":memory:");
  const r = await request(makeApp(db)).get("/panel/state").set("X-Plugin-Secret", SECRET).expect(200);
  assert.equal(r.body.settings.sheet_id, "");
  assert.deepEqual(r.body.settings.sheet_name_map, {});
  assert.equal(r.body.settings.sheet_tab_pattern, "Расписание {month} {year}");
  assert.equal(r.body.settings.sheet_internship_hours, "09:00-18:00");
  assert.equal(r.body.settings.sheet_sync_enabled, true);
});

test("settings: sheet_id и маппинг сохраняются, маппинг принимается JSON-строкой", async () => {
  const db = openDb(":memory:");
  const app = makeApp(db);
  await request(app).patch("/panel/settings").set("X-Plugin-Secret", SECRET)
    .send({ sheet_id: "1UMN5Wgxja43jtocAtVuXps5RE3RKGpUXe2CCfujpymQ", sheet_name_map: JSON.stringify({ "Бурденюк А.": "65" }) })
    .expect(200);
  const r = await request(app).get("/panel/state").set("X-Plugin-Secret", SECRET).expect(200);
  assert.equal(r.body.settings.sheet_id, "1UMN5Wgxja43jtocAtVuXps5RE3RKGpUXe2CCfujpymQ");
  assert.deepEqual(r.body.settings.sheet_name_map, { "Бурденюк А.": "65" });
});

test("settings: мусор в настройках импорта → 400 и ничего не записано", async () => {
  const db = openDb(":memory:");
  const app = makeApp(db);
  const bad = [
    { sheet_id: "https://docs.google.com/spreadsheets/d/x" },
    { sheet_name_map: JSON.stringify({ "Бурденюк А.": "не-число" }) },
    { sheet_name_map: "[1,2]" },
    { sheet_tab_pattern: "Расписание" },            // нет {month}/{year}
    { sheet_internship_hours: "9-18-20" },
  ];
  for (const body of bad) {
    await request(app).patch("/panel/settings").set("X-Plugin-Secret", SECRET).send(body).expect(400);
  }
  assert.equal(getSetting(db, "sheet_id", ""), "");
  assert.equal(getSetting(db, "sheet_name_map", ""), "");
});

test("settings: ночная синхронизация выключается строкой '0' (прокси form-encoding)", async () => {
  const db = openDb(":memory:");
  const app = makeApp(db);
  await request(app).patch("/panel/settings").set("X-Plugin-Secret", SECRET).send({ sheet_sync_enabled: "0" }).expect(200);
  const r = await request(app).get("/panel/state").set("X-Plugin-Secret", SECRET).expect(200);
  assert.equal(r.body.settings.sheet_sync_enabled, false);
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `node --experimental-sqlite --test test/app.test.js`
Expected: FAIL — `sheet_id` undefined.

- [ ] **Step 3: Write minimal implementation**

В `backend/src/app.js` добавить импорт `SHEET_ID_RE` (рядом с импортом `createStats`):

```js
import { SHEET_ID_RE } from "./sheets.js";
```

Перед `createApp` добавить нормализатор:

```js
// Маппинг «имя из шапки листа → HDE userId»: объект строк. Принимает и JSON-строку —
// прокси HDE.request form-урлкодирует тело и ломает вложенные структуры (как списки
// кандидатов выше). null = невалидно (400).
const SHEET_HOURS_RE = /^([01]\d|2[0-3]):[0-5]\d\s*-\s*([01]\d|2[0-3]):[0-5]\d$/;
function normalizeNameMap(v) {
  if (typeof v === "string") {
    try { v = JSON.parse(v); } catch { return null; }
  }
  if (!v || typeof v !== "object" || Array.isArray(v)) return null;
  const out = {};
  for (const [rawName, rawId] of Object.entries(v)) {
    const name = String(rawName).replace(/\s+/g, " ").trim();
    const id = String(rawId ?? "").trim();
    if (!name || name.length > 100 || !/^\d{1,20}$/.test(id)) return null;
    out[name] = id;
  }
  return out;
}
```

В `settingsPayload()` дописать перед закрывающей скобкой:

```js
      sheet_id: getSetting(db, "sheet_id", ""),
      sheet_name_map: normalizeNameMap(getSetting(db, "sheet_name_map", "{}")) || {},
      sheet_tab_pattern: getSetting(db, "sheet_tab_pattern", "Расписание {month} {year}"),
      sheet_internship_hours: getSetting(db, "sheet_internship_hours", "09:00-18:00"),
      sheet_sync_enabled: getSetting(db, "sheet_sync_enabled", "1") === "1",
```

В `PATCH /panel/settings`, после блока `numeric` (после строки `}` закрывающей цикл по `numeric`) и до первой записи в БД:

```js
    // Настройки импорта из Google-таблицы. Валидация до первой записи, как и остальные.
    const sheetStrings = {};
    if (req.body && req.body.sheet_id !== undefined) {
      const v = String(req.body.sheet_id).trim();
      // Только id, не ссылка: URL снаружи не принимается принципиально (SSRF).
      if (v && !SHEET_ID_RE.test(v)) return res.status(400).json({ error: "invalid sheet_id" });
      sheetStrings.sheet_id = v;
    }
    if (req.body && req.body.sheet_tab_pattern !== undefined) {
      const v = String(req.body.sheet_tab_pattern).trim();
      if (!v || v.length > 80 || !v.includes("{month}") || !v.includes("{year}")) {
        return res.status(400).json({ error: "invalid sheet_tab_pattern" });
      }
      sheetStrings.sheet_tab_pattern = v;
    }
    if (req.body && req.body.sheet_internship_hours !== undefined) {
      const v = String(req.body.sheet_internship_hours).trim();
      if (!SHEET_HOURS_RE.test(v)) return res.status(400).json({ error: "invalid sheet_internship_hours" });
      sheetStrings.sheet_internship_hours = v;
    }
    if (req.body && req.body.sheet_name_map !== undefined) {
      const map = normalizeNameMap(req.body.sheet_name_map);
      if (map === null) return res.status(400).json({ error: "invalid sheet_name_map" });
      sheetStrings.sheet_name_map = JSON.stringify(map);
    }
    let sheetSync;
    if (req.body && req.body.sheet_sync_enabled !== undefined) {
      const v = req.body.sheet_sync_enabled;
      sheetSync = (v === true || v === "1" || v === "true") ? "1" : "0";
    }
```

Ниже, рядом с остальными записями (после `for (const [key, value] of Object.entries(numeric)) …`):

```js
    for (const [key, value] of Object.entries(sheetStrings)) setSetting(db, key, value);
    if (sheetSync !== undefined) setSetting(db, "sheet_sync_enabled", sheetSync);
```

- [ ] **Step 4: Run test to verify it passes**

Run: `node --experimental-sqlite --test test/app.test.js`
Expected: PASS (все прежние тесты + 4 новых).

- [ ] **Step 5: Commit**

```bash
git commit -m "feat(panel): настройки импорта табеля из Google-таблицы

sheet_id (только id, не ссылка — URL снаружи не принимается принципиально),
маппинг имён на userId, шаблон имени листа, часы стажировки, выключатель
ночной синхронизации. Валидация целиком до первой записи, как у остальных
ключей; маппинг принимается и JSON-строкой — прокси HDE ломает вложенные
структуры.

Co-Authored-By: Claude Opus 5 (1M context) <noreply@anthropic.com>" -- backend/src/app.js backend/test/app.test.js
```

---

### Task 5: endpoints `preview` и `apply`

**Files:**
- Modify: `backend/src/app.js` (добавить `sheets` в деструктуризацию `createApp` ~строка 87; новые роуты после `POST /panel/schedule` ~строка 368)
- Test: `backend/test/app.test.js` (дописать)

**Interfaces:**
- Consumes: `createSheets`-совместимый объект `{ listTabs, fetchCsv }`, `parseCsv`, `parseTimesheet`, `mapToShifts`, `tabForMonth` (Tasks 1-3); `getShiftsMonth`, `replaceShiftsMonth`, `logErrorThrottled` (`db.js`); `normalizeShifts` (уже в `app.js`).
- Produces: `POST /panel/schedule/import/preview`, `POST /panel/schedule/import/apply`; внутренние `importPreview(month)` и `diffShifts(current, next)`, которыми пользуется Task 6.

- [ ] **Step 1: Write the failing test**

Дописать в `backend/test/app.test.js`:

```js
import { getShiftsMonth } from "../src/db.js";

const SHEET_ID = "1UMN5Wgxja43jtocAtVuXps5RE3RKGpUXe2CCfujpymQ";
const CSV_JULY = [
  '"",""',
  '"  Июнь 2026","   ","Бурденюк А.","Пискунов А."',
  '"01.07.2026","ср","ДН (08-20)","ТП (09-18)"',
  '"02.07.2026","чт","отпуск","П (09-18) и ( 21-07"',
  "",
].join("\n");

function stubSheets({ csv = CSV_JULY, tabs = [{ name: "Расписание Июль 2026", gid: "1171187536" }] } = {}) {
  const calls = [];
  return {
    calls,
    listTabs: async (id) => { calls.push(["listTabs", id]); return tabs; },
    fetchCsv: async (id, gid) => { calls.push(["fetchCsv", id, gid]); return csv; },
  };
}
function makeAppS(db, sheets, hde = stubHde()) {
  return createApp({ db, engine: stubEngine(), hde, sheets, secret: SECRET, hdeOrigin: "https://acc.example", now: () => 1000 });
}
function configure(db) {
  setSetting(db, "sheet_id", SHEET_ID);
  setSetting(db, "sheet_name_map", JSON.stringify({ "Бурденюк А.": "65", "Пискунов А.": "77" }));
}

test("preview: находит лист месяца, мапит имена, в БД не пишет", async () => {
  const db = openDb(":memory:");
  configure(db);
  const sheets = stubSheets();
  const r = await request(makeAppS(db, sheets)).post("/panel/schedule/import/preview")
    .set("X-Plugin-Secret", SECRET).send({ month: "2026-07" }).expect(200);
  assert.equal(r.body.month, "2026-07");
  assert.equal(r.body.gid, "1171187536");
  // ячейки: 65|07-01 смена, 77|07-01 смена, 65|07-02 отпуск; кривая ячейка Пискунова не попала
  assert.equal(r.body.count, 3);
  assert.deepEqual(r.body.ambiguous, [{ name: "Пискунов А.", date: "2026-07-02", value: "П (09-18) и ( 21-07" }]);
  assert.deepEqual(r.body.diff, { added: 3, changed: 0, removed: 0 });
  assert.equal(r.body.guard.ok, true);
  assert.equal(getShiftsMonth(db, "2026-07").length, 0); // preview не пишет
});

test("preview: несопоставленные имена не импортируются, а перечисляются", async () => {
  const db = openDb(":memory:");
  setSetting(db, "sheet_id", SHEET_ID);
  setSetting(db, "sheet_name_map", JSON.stringify({ "Бурденюк А.": "65" }));
  const r = await request(makeAppS(db, stubSheets())).post("/panel/schedule/import/preview")
    .set("X-Plugin-Secret", SECRET).send({ month: "2026-07" }).expect(200);
  assert.deepEqual(r.body.unmapped, ["Пискунов А."]);
  assert.deepEqual(r.body.names, ["Бурденюк А.", "Пискунов А."]);
  assert.equal(r.body.count, 2); // только ячейки Бурденюка: смена 07-01 и отпуск 07-02
});

test("preview: без sheet_id — 400, сети не касаемся", async () => {
  const db = openDb(":memory:");
  const sheets = stubSheets();
  await request(makeAppS(db, sheets)).post("/panel/schedule/import/preview")
    .set("X-Plugin-Secret", SECRET).send({ month: "2026-07" }).expect(400);
  assert.equal(sheets.calls.length, 0);
});

test("preview: лист месяца не найден — 200 с причиной и guard.ok=false", async () => {
  const db = openDb(":memory:");
  configure(db);
  const sheets = stubSheets({ tabs: [{ name: "Уроки", gid: "5" }] });
  const r = await request(makeAppS(db, sheets)).post("/panel/schedule/import/preview")
    .set("X-Plugin-Secret", SECRET).send({ month: "2026-09" }).expect(200);
  assert.equal(r.body.guard.ok, false);
  assert.match(r.body.guard.reason, /не найден/);
  assert.equal(r.body.count, 0);
  assert.equal(recentErrors(db, 10).length, 1); // причина видна в «Проблемах»
});

test("preview: месяц в листе не совпал с запрошенным — отказ (взяли не тот лист)", async () => {
  const db = openDb(":memory:");
  configure(db);
  const sheets = stubSheets({ tabs: [{ name: "Расписание Август 2026", gid: "2054402531" }] });
  const r = await request(makeAppS(db, sheets)).post("/panel/schedule/import/preview")
    .set("X-Plugin-Secret", SECRET).send({ month: "2026-08" }).expect(200);
  assert.equal(r.body.guard.ok, false);
  assert.match(r.body.guard.reason, /2026-07/); // CSV июльский, запрашивали август
  assert.equal(r.body.count, 0);
});

test("preview: HTML вместо CSV → 502 и запись в errors", async () => {
  const db = openDb(":memory:");
  configure(db);
  const sheets = { listTabs: async () => [{ name: "Расписание Июль 2026", gid: "1" }],
                   fetchCsv: async () => { throw new Error("вместо CSV пришёл text/html — таблица недоступна анонимно?"); } };
  await request(makeAppS(db, sheets)).post("/panel/schedule/import/preview")
    .set("X-Plugin-Secret", SECRET).send({ month: "2026-07" }).expect(502);
  assert.equal(recentErrors(db, 10).length, 1);
});

test("apply: пишет присланный месяц и не ходит в Google", async () => {
  const db = openDb(":memory:");
  const sheets = stubSheets();
  const shifts = [{ userId: "65", date: "2026-07-01", type: "shift", start: "08:00", end: "20:00" }];
  const r = await request(makeAppS(db, sheets)).post("/panel/schedule/import/apply")
    .set("X-Plugin-Secret", SECRET).send({ month: "2026-07", shifts: JSON.stringify(shifts) }).expect(200);
  assert.equal(r.body.count, 1);
  assert.equal(getShiftsMonth(db, "2026-07").length, 1);
  assert.equal(sheets.calls.length, 0);
});

test("apply: пустой список отклоняется — обнуление месяца не побочный эффект импорта", async () => {
  const db = openDb(":memory:");
  await request(makeAppS(db, stubSheets())).post("/panel/schedule/import/apply")
    .set("X-Plugin-Secret", SECRET).send({ month: "2026-07", shifts: "[]" }).expect(400);
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `node --experimental-sqlite --test test/app.test.js`
Expected: FAIL — 404 на `/panel/schedule/import/preview`.

- [ ] **Step 3: Write minimal implementation**

В `backend/src/app.js`: расширить импорт из `./sheets.js` и добавить `sheets` в параметры `createApp`.

```js
import { SHEET_ID_RE, parseCsv, parseTimesheet, mapToShifts, tabForMonth } from "./sheets.js";
```

```js
export function createApp({ db, engine, hde, sheets, secret, notifySecret, notifier, hdeOrigin, now = () => Math.floor(Date.now() / 1000), stats = createStats() }) {
```

После `app.post("/panel/schedule", saveSchedule);` добавить:

```js
  // — Импорт табеля из Google-таблицы —
  // Разделение preview/apply снимает две вещи: гонку «таблицу поправили между
  // просмотром и применением» (apply пишет ровно то, что человек видел) и затирание
  // месяца кривым парсом (replaceShiftsMonth меняет месяц целиком, а пустой месяц
  // делает всех «мягкими» и раскрывает окно раздачи в 24/7).

  function diffShifts(current, next) {
    const key = (r) => `${r.userId ?? r.user_id}|${r.date}`;
    const cur = new Map(current.map((r) => [key(r), r]));
    const nxt = new Map(next.map((r) => [key(r), r]));
    let added = 0, changed = 0, removed = 0;
    for (const [k, v] of nxt) {
      const c = cur.get(k);
      if (!c) { added++; continue; }
      if (c.type !== v.type || (c.start || "") !== (v.start || "") || (c.end || "") !== (v.end || "")) changed++;
    }
    for (const k of cur.keys()) if (!nxt.has(k)) removed++;
    return { added, changed, removed };
  }

  // Защита авто-применения (ручной путь её не использует — там решает человек).
  // unrecognized/ambiguous НЕ блокируют: кривая ячейка в живом листе уже есть, из-за
  // неё ночной импорт встал бы навсегда.
  function guardAuto({ count, currentCount, diff, error }) {
    if (error) return { ok: false, reason: error };
    if (!count) return { ok: false, reason: "разбор дал 0 ячеек" };
    if (currentCount > 0 && diff.removed > currentCount / 2 && diff.added < diff.removed / 4) {
      return { ok: false, reason: `снесло бы ${diff.removed} из ${currentCount} ячеек — похоже, взят не тот лист` };
    }
    return { ok: true, reason: "" };
  }

  // Общий путь preview и ночного прогона: сеть + разбор, БЕЗ записи.
  async function importPreview(month) {
    const sheetId = getSetting(db, "sheet_id", "");
    if (!SHEET_ID_RE.test(sheetId)) { const e = new Error("sheet_id не задан"); e.code = "config"; throw e; }
    const pattern = getSetting(db, "sheet_tab_pattern", "Расписание {month} {year}");
    const internshipHours = getSetting(db, "sheet_internship_hours", "09:00-18:00");
    const nameMap = (() => { try { return JSON.parse(getSetting(db, "sheet_name_map", "{}")); } catch { return {}; } })();
    const currentCount = getShiftsMonth(db, month).length;
    const base = { now: now(), month, gid: "", count: 0, shifts: [], names: [], unmapped: [],
                   unrecognized: [], ambiguous: [], foreignRows: [], diff: { added: 0, changed: 0, removed: currentCount } };

    const tab = tabForMonth(await sheets.listTabs(sheetId), month, pattern);
    if (tab.error) return { ...base, guard: { ok: false, reason: tab.error } };

    const parsed = parseTimesheet(parseCsv(await sheets.fetchCsv(sheetId, tab.gid)), { internshipHours });
    if (parsed.report.error) return { ...base, gid: tab.gid, guard: { ok: false, reason: parsed.report.error } };
    if (parsed.month !== month) {
      return { ...base, gid: tab.gid, guard: { ok: false, reason: `в листе даты месяца ${parsed.month}, а запрошен ${month}` } };
    }
    const { shifts, unmapped } = mapToShifts(parsed.cells, nameMap);
    const diff = diffShifts(getShiftsMonth(db, month), shifts);
    return {
      ...base, gid: tab.gid, count: shifts.length, shifts, names: parsed.names, unmapped,
      unrecognized: parsed.report.unrecognized, ambiguous: parsed.report.ambiguous,
      foreignRows: parsed.report.foreignRows, diff,
      guard: guardAuto({ count: shifts.length, currentCount, diff }),
    };
  }

  function mskMonthNow() {
    return new Date((now() + 3 * 3600) * 1000).toISOString().slice(0, 7);
  }

  app.post("/panel/schedule/import/preview", async (req, res) => {
    const month = String((req.body && req.body.month) || mskMonthNow());
    if (!MONTH_RE.test(month)) return res.status(400).json({ error: "invalid month" });
    try {
      const out = await importPreview(month);
      // Причину отказа пишем в журнал: «лист на месяц не найден» — это и есть сигнал
      // «график не заведён», он должен быть виден в «Проблемах», а не только на экране.
      if (!out.guard.ok) logErrorThrottled(db, "sheets", `импорт ${month}: ${out.guard.reason}`, now());
      res.json(out);
    } catch (e) {
      const msg = String((e && e.message) || e);
      logErrorThrottled(db, "sheets", `импорт ${month}: ${msg}`, now());
      res.status(e && e.code === "config" ? 400 : 502).json({ error: msg });
    }
  });

  app.post("/panel/schedule/import/apply", (req, res) => {
    const b = req.body || {};
    const month = String(b.month || "");
    if (!MONTH_RE.test(month)) return res.status(400).json({ error: "invalid month" });
    const shifts = normalizeShifts(b.shifts, month);
    if (shifts === null) return res.status(400).json({ error: "invalid shifts" });
    // Пустой импорт не применяем: обнулять месяц — осознанное действие через
    // POST /panel/schedule, а не побочный эффект импорта.
    if (!shifts.length) return res.status(400).json({ error: "empty import" });
    replaceShiftsMonth(db, month, shifts);
    res.json({ now: now(), ok: true, month, count: shifts.length });
  });
```

Примечание: `MONTH_RE`, `normalizeShifts`, `getShiftsMonth`, `replaceShiftsMonth`, `logErrorThrottled` уже есть в файле — новых импортов из `db.js` не требуется.

- [ ] **Step 4: Run test to verify it passes**

Run: `node --experimental-sqlite --test test/app.test.js`
Expected: PASS (прежние + 8 новых).

- [ ] **Step 5: Commit**

```bash
git commit -m "feat(panel): предпросмотр и применение импорта табеля

preview ходит в Google и ничего не пишет, apply пишет и никуда не ходит: так
снимаются гонка «таблицу поправили между просмотром и применением» и риск
затирания месяца кривым парсом. Пустой импорт отклоняется — обнулённый месяц
делает всех «мягкими» и раскрывает окно раздачи в 24/7.

Co-Authored-By: Claude Opus 5 (1M context) <noreply@anthropic.com>" -- backend/src/app.js backend/test/app.test.js
```

---

### Task 6: endpoint `run` для cron и карточка в «Проблемах»

**Files:**
- Modify: `backend/src/app.js` (новый роут после `apply`; `problems` в `GET /panel/state` ~строка 223)
- Test: `backend/test/app.test.js` (дописать)

**Interfaces:**
- Consumes: `importPreview`, `guardAuto`, `mskMonthNow` (Task 5).
- Produces: `POST /panel/schedule/import/run`; настройка `sheet_last_sync` (JSON `{ ts, months: [{ month, applied, count, reason }] }`); поле `problems.sheetSync` в `/panel/state`.

- [ ] **Step 1: Write the failing test**

Дописать в `backend/test/app.test.js`:

```js
// now() = 1000 (1970-01-01) не годится для «сегодня 31-е»: месяц берём из ts.
const TS_JULY_31 = Math.floor(Date.UTC(2026, 6, 31, 12, 0, 0) / 1000);
const TS_JULY_10 = Math.floor(Date.UTC(2026, 6, 10, 12, 0, 0) / 1000);
function makeAppTs(db, sheets, ts) {
  return createApp({ db, engine: stubEngine(), hde: stubHde(), sheets, secret: SECRET, hdeOrigin: "https://acc.example", now: () => ts });
}

test("run: применяет чистый импорт текущего месяца", async () => {
  const db = openDb(":memory:");
  configure(db);
  const r = await request(makeAppTs(db, stubSheets(), TS_JULY_10)).post("/panel/schedule/import/run")
    .set("X-Plugin-Secret", SECRET).send({}).expect(200);
  assert.deepEqual(r.body.months.map((m) => [m.month, m.applied, m.count]), [["2026-07", true, 3]]);
  assert.equal(getShiftsMonth(db, "2026-07").length, 3);
});

test("run: с 25-го числа берёт и следующий месяц", async () => {
  const db = openDb(":memory:");
  configure(db);
  const csvAug = ['"",""', '"  Август 2026","   ","Бурденюк А."', '"01.08.2026","сб","ДН (08-20)"', ""].join("\n");
  const sheets = {
    listTabs: async () => [{ name: "Расписание Июль 2026", gid: "1" }, { name: "Расписание Август 2026", gid: "2" }],
    fetchCsv: async (id, gid) => (gid === "2" ? csvAug : CSV_JULY),
  };
  const r = await request(makeAppTs(db, sheets, TS_JULY_31)).post("/panel/schedule/import/run")
    .set("X-Plugin-Secret", SECRET).send({}).expect(200);
  assert.deepEqual(r.body.months.map((m) => m.month), ["2026-07", "2026-08"]);
  assert.equal(getShiftsMonth(db, "2026-08").length, 1);
});

test("run: пустой разбор не применяется, месяц в БД цел", async () => {
  const db = openDb(":memory:");
  configure(db);
  setSetting(db, "sheet_name_map", JSON.stringify({ "Нет Такого": "1" })); // всё уйдёт в unmapped
  replaceShiftsMonth(db, "2026-07", [{ userId: "65", date: "2026-07-05", type: "shift", start: "09:00", end: "18:00" }]);
  const r = await request(makeAppTs(db, stubSheets(), TS_JULY_10)).post("/panel/schedule/import/run")
    .set("X-Plugin-Secret", SECRET).send({}).expect(200);
  assert.equal(r.body.months[0].applied, false);
  assert.match(r.body.months[0].reason, /0 ячеек/);
  assert.equal(getShiftsMonth(db, "2026-07").length, 1);
});

test("run: массовое удаление ячеек не применяется автоматически", async () => {
  const db = openDb(":memory:");
  configure(db);
  const rows = [];
  for (let d = 1; d <= 20; d++) rows.push({ userId: "65", date: `2026-07-${String(d).padStart(2, "0")}`, type: "shift", start: "09:00", end: "18:00" });
  replaceShiftsMonth(db, "2026-07", rows);
  const r = await request(makeAppTs(db, stubSheets(), TS_JULY_10)).post("/panel/schedule/import/run")
    .set("X-Plugin-Secret", SECRET).send({}).expect(200);
  assert.equal(r.body.months[0].applied, false);
  assert.match(r.body.months[0].reason, /не тот лист/);
  assert.equal(getShiftsMonth(db, "2026-07").length, 20);
});

test("run: sheet_sync_enabled=0 гасит ночной прогон, сети не касаемся", async () => {
  const db = openDb(":memory:");
  configure(db);
  setSetting(db, "sheet_sync_enabled", "0");
  const sheets = stubSheets();
  const r = await request(makeAppTs(db, sheets, TS_JULY_10)).post("/panel/schedule/import/run")
    .set("X-Plugin-Secret", SECRET).send({}).expect(200);
  assert.equal(r.body.skipped, "disabled");
  assert.equal(sheets.calls.length, 0);
});

test("run: итог последнего прогона виден в problems.sheetSync", async () => {
  const db = openDb(":memory:");
  configure(db);
  const app = makeAppTs(db, stubSheets(), TS_JULY_10);
  await request(app).post("/panel/schedule/import/run").set("X-Plugin-Secret", SECRET).send({}).expect(200);
  const st = await request(app).get("/panel/state").set("X-Plugin-Secret", SECRET).expect(200);
  assert.equal(st.body.problems.sheetSync.ts, TS_JULY_10);
  assert.equal(st.body.problems.sheetSync.months[0].applied, true);
  assert.equal(st.body.problems.scheduleEmptyMonth, false); // месяц залит
});

test("state: пустой текущий месяц в табеле виден в «Проблемах»", async () => {
  const db = openDb(":memory:");
  const st = await request(makeAppTs(db, stubSheets(), TS_JULY_10)).get("/panel/state")
    .set("X-Plugin-Secret", SECRET).expect(200);
  // Пустой месяц не авария, но табель молча выключается: все становятся «мягкими»,
  // окно раздачи раскрывается в 24/7. Признак локальный, 0 запросов куда-либо.
  assert.equal(st.body.problems.scheduleEmptyMonth, true);
});
```

Дописать в шапку файла импорт `replaceShiftsMonth` из `../src/db.js`.

- [ ] **Step 2: Run test to verify it fails**

Run: `node --experimental-sqlite --test test/app.test.js`
Expected: FAIL — 404 на `/panel/schedule/import/run`.

- [ ] **Step 3: Write minimal implementation**

В `backend/src/app.js` после роута `apply` добавить:

```js
  // Ночной прогон (системный cron на проде; в процессе Node таймеров не появляется).
  // Текущий месяц всегда, следующий — с 25-го числа: к этому времени лист следующего
  // месяца обычно уже заведён (августовский был готов 30 июля).
  app.post("/panel/schedule/import/run", async (req, res) => {
    if (getSetting(db, "sheet_sync_enabled", "1") !== "1") return res.json({ now: now(), skipped: "disabled" });
    let months = req.body && req.body.months;
    if (typeof months === "string") { try { months = JSON.parse(months); } catch { months = null; } }
    if (!Array.isArray(months) || !months.length) {
      const cur = mskMonthNow();
      const day = Number(new Date((now() + 3 * 3600) * 1000).toISOString().slice(8, 10));
      months = [cur];
      if (day >= 25) {
        const [y, m] = cur.split("-").map(Number);
        months.push(new Date(Date.UTC(y, m, 1)).toISOString().slice(0, 7));
      }
    }
    const out = [];
    for (const raw of months) {
      const month = String(raw);
      if (!MONTH_RE.test(month)) { out.push({ month, applied: false, count: 0, reason: "invalid month" }); continue; }
      try {
        const p = await importPreview(month);
        if (!p.guard.ok) {
          logErrorThrottled(db, "sheets", `ночной импорт ${month}: ${p.guard.reason}`, now());
          out.push({ month, applied: false, count: p.count, reason: p.guard.reason, unmapped: p.unmapped.length, skippedCells: p.unrecognized.length + p.ambiguous.length });
          continue;
        }
        replaceShiftsMonth(db, month, p.shifts);
        out.push({ month, applied: true, count: p.count, reason: "", unmapped: p.unmapped.length, skippedCells: p.unrecognized.length + p.ambiguous.length, diff: p.diff });
      } catch (e) {
        const msg = String((e && e.message) || e);
        logErrorThrottled(db, "sheets", `ночной импорт ${month}: ${msg}`, now());
        out.push({ month, applied: false, count: 0, reason: msg });
      }
    }
    const summary = { ts: now(), months: out };
    setSetting(db, "sheet_last_sync", JSON.stringify(summary));
    res.json({ now: now(), ...summary });
  });
```

В `GET /panel/state`, в объект `problems`, дописать:

```js
        sheetSync: (() => {
          // Локальное чтение метки последнего прогона: 0 запросов куда-либо.
          try { return JSON.parse(getSetting(db, "sheet_last_sync", "null")); } catch { return null; }
        })(),
        // Пустой текущий месяц в табеле: раздача не встаёт, но табель молча
        // выключается (все «мягкие», окно 24/7) — тихий регресс, нужен алярм.
        scheduleEmptyMonth: getShiftsMonth(db, mskMonthNow()).length === 0,
```

`mskMonthNow` объявлен через `function` ниже в теле `createApp` — объявление функции поднимается (hoisting), поэтому обращение из `/panel/state` корректно.

- [ ] **Step 4: Run test to verify it passes**

Run: `node --experimental-sqlite --test test/app.test.js`
Expected: PASS (прежние + 6 новых).

- [ ] **Step 5: Run the whole suite**

Run: `npm test`
Expected: PASS, без падений в `engine.test.js` и остальных.

- [ ] **Step 6: Commit**

```bash
git commit -m "feat(panel): ночной прогон импорта табеля под защитами

Endpoint для системного cron: текущий месяц всегда, следующий — с 25-го числа.
Авто-запись только при чистом разборе; пустой результат и массовое удаление
ячеек не применяются, причина уходит в errors и в problems.sheetSync. Кривые
ячейки прогон не блокируют — одна такая в живом листе уже есть.

Co-Authored-By: Claude Opus 5 (1M context) <noreply@anthropic.com>" -- backend/src/app.js backend/test/app.test.js
```

---

### Task 7: сборка в `server.js`, cron на проде, документация

**Files:**
- Modify: `backend/src/server.js` (сборка зависимостей, ~строки 25-55)
- Modify: `README.md` (раздел про табель смен / топологию)
- Modify: `CLAUDE.md` (список инвариантов)

**Interfaces:**
- Consumes: `createSheets` (Task 3), `createApp` с параметром `sheets` (Task 5).
- Produces: рабочий процесс, в котором endpoints импорта отвечают; строка crontab в README.

- [ ] **Step 1: Подключить `sheets` в `server.js`**

Добавить импорт рядом с остальными:

```js
import { createSheets } from "./sheets.js";
```

Перед `const app = createApp({` добавить:

```js
// Импорт табеля из Google-таблицы. Единственная точка исходящих вызовов к
// docs.google.com; настройки (id таблицы, маппинг имён) живут в SQLite, не в env.
const sheets = createSheets();
```

и передать в приложение:

```js
const app = createApp({
  db, engine, hde, notifier, sheets,
```

- [ ] **Step 2: Проверить, что процесс поднимается и роут отвечает**

Run (из `backend/`, с заполненным `.env`):

```bash
npm start &
sleep 2
curl -sS -X POST -H "X-Plugin-Secret: $PLUGIN_SECRET" -H "Content-Type: application/json" \
  -d '{"month":"2026-07"}' http://127.0.0.1:${PORT:-3000}/panel/schedule/import/preview | head -c 400
kill %1
```

Expected: JSON с полем `guard`. Без настроенного `sheet_id` — `{"error":"sheet_id не задан"}` и HTTP 400: это корректный ответ, роут жив.

- [ ] **Step 3: Живая проверка на реальной таблице (smoke)**

Настроить и прогнать предпросмотр на живой таблице:

```bash
curl -sS -X PATCH -H "X-Plugin-Secret: $PLUGIN_SECRET" -H "Content-Type: application/json" \
  -d '{"sheet_id":"1UMN5Wgxja43jtocAtVuXps5RE3RKGpUXe2CCfujpymQ"}' \
  http://127.0.0.1:${PORT:-3000}/panel/settings
curl -sS -X POST -H "X-Plugin-Secret: $PLUGIN_SECRET" -H "Content-Type: application/json" \
  -d '{"month":"2026-08"}' http://127.0.0.1:${PORT:-3000}/panel/schedule/import/preview
```

Expected: `gid: "2054402531"`, `month: "2026-08"`, непустой `names`, `count: 0` и весь список имён в `unmapped` (маппинг ещё не заполнен). Если `names` пуст или `guard.ok=false` с «лист не найден» — разбор раскладки разошёлся с живым листом: чинить парсер, а не подгонять фикстуру.

- [ ] **Step 4: Дописать в `README.md`**

В раздел про табель смен добавить подраздел (текст целиком):

```markdown
### Импорт табеля из Google-таблицы

Источник истины по графику — Google-таблица «005. Техподдержка_2026»: каждый месяц отдельный
лист «Расписание <Месяц> <Год>». Плагин находит лист месяца сам (карта «имя листа → gid» из
`/htmlview`) и переносит его в `shifts`.

Настройки (панель или `PATCH /panel/settings`, в env их нет):

| Ключ | Смысл |
|---|---|
| `sheet_id` | `spreadsheetId` таблицы. Только id, не ссылка |
| `sheet_name_map` | `{"Бурденюк А.": "65", …}` — имя из шапки листа → HDE `userId` |
| `sheet_tab_pattern` | шаблон имени листа, дефолт `Расписание {month} {year}` |
| `sheet_internship_hours` | часы ячейки «Стажировка», дефолт `09:00-18:00` |
| `sheet_sync_enabled` | `1`/`0` — выключатель ночного прогона (ручной импорт не гасит) |

Ночной прогон — системный cron на проде (в процессе Node таймеров не появляется). Сервер
слушает `127.0.0.1`, поэтому cron ходит напрямую, минуя nginx:

```
0 3 * * * curl -fsS -m 60 -X POST -H "X-Plugin-Secret: <PLUGIN_SECRET>" \
  http://127.0.0.1:<PORT>/panel/schedule/import/run >> /var/log/hde-assign-sync.log 2>&1
```

Путь внутренний, без префикса `/assign/`: его срезает nginx, а cron ходит на порт Express
напрямую. Прогон берёт текущий месяц, а с 25-го числа — ещё и следующий.

Автоматически применяется только чистый разбор. Не применяется и уходит в «Проблемы»: лист
месяца не найден или найден дважды, разбор дал 0 ячеек, месяц в листе не совпал с
запрошенным, импорт снёс бы больше половины уже заполненного месяца. Непонятые ячейки прогон
не блокируют — они пропускаются, их число видно в сводке.

**Ручные правки в панели живут до следующей ночи** и затираются данными листа: источник
истины — таблица.
```

Плюс в README, в перечень «Проблем» панели, добавить строку: «пустой текущий месяц в табеле (`problems.scheduleEmptyMonth`) — график не залит, раздача идёт по одному онлайн-статусу».

- [ ] **Step 5: Дописать инвариант в `CLAUDE.md`**

В список инвариантов добавить пункт:

```markdown
- **Импорт табеля из Google-таблицы (`sheets.js`)** — единственная точка исходящих вызовов к `docs.google.com`, 0 вызовов HDE. Лист месяца ищется по имени через карту из `/htmlview`: обращение `gviz&sheet=<имя>` живьём отдаёт ЧУЖОЙ лист (проверено 2026-07-30), поэтому только `gid`. Месяц берётся модой дат колонки A, а не подписи в шапке — в живом июльском листе A2 = «Июнь 2026» при июльских датах; привязка к сотруднику — по имени, а не по позиции колонки (в августе порядок другой). Снаружи принимается `spreadsheetId`, не URL (иначе роут — SSRF-примитив). `preview` ходит в сеть и не пишет, `apply` пишет и не ходит в сеть: это снимает гонку «таблицу поправили между просмотром и применением» и не даёт кривому парсу обнулить месяц (пустой месяц делает всех «мягкими» и раскрывает окно раздачи в 24/7 — тот же тихий регресс, что инцидент 2026-07-07 с пулом департаментов). HTML вместо CSV — ловушка «страница логина», ловится проверкой `content-type`, как у `hde.js`. Ночной прогон — системный cron, не таймер в процессе; авто-применение под защитами (пустой разбор, массовое удаление ячеек, лист не найден/неоднозначен), а кривые ячейки его НЕ блокируют — одна такая (`П (09-18) и ( 21-07`) в листе уже есть, и блокировка означала бы вечно стоящую синхронизацию.
```

- [ ] **Step 6: Commit**

```bash
git commit -m "feat(server): подключить импорт табеля, задокументировать cron и инвариант

Co-Authored-By: Claude Opus 5 (1M context) <noreply@anthropic.com>" -- backend/src/server.js README.md CLAUDE.md
```

---

### Task 8: панель — блок импорта на вкладке «График смен»

**Files:**
- Modify: `panel/plugin.html` (разметка вкладки ~строки 447-463; script-блок табеля ~строки 1334-1632)

**Interfaces:**
- Consumes: `POST /panel/schedule/import/preview`, `POST /panel/schedule/import/apply`, `PATCH /panel/settings`, `GET /panel/state` (Tasks 4-6); существующие в блоке `req`, `$`, `state`, `loadMonth`, `initError`, `guardDirty`.
- Produces: UI импорта. Новых зависимостей и внешних запросов нет; всё — по клику.

- [ ] **Step 1: Добавить разметку**

В `panel/plugin.html`, внутри `#shg-root`, после `<div class="shg-brushes" id="shg-brushes"></div>` вставить:

```html
    <div class="shg-import" id="shg-import">
      <button type="button" class="shg-btn" id="shg-imp-load">Загрузить из Google</button>
      <label class="shg-imp-sync"><input type="checkbox" id="shg-imp-sync"> ночная синхронизация</label>
      <span class="shg-imp-status" id="shg-imp-status"></span>
      <button type="button" class="shg-btn shg-btn-primary" id="shg-imp-apply" disabled>Применить импорт</button>
      <div class="shg-imp-report" id="shg-imp-report" hidden></div>
    </div>
```

В блок стилей раздела «График смен» (после правил `.shg td.shg-cell…`) добавить:

```css
  .shg-import { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; margin: 6px 0 10px; }
  .shg-imp-status { font-size: 12px; color: #4b5563; }
  .shg-imp-status.shg-imp-err { color: #b42318; font-weight: 600; }
  .shg-imp-report { flex: 1 1 100%; font-size: 12px; color: #4b5563; background: #f6f7f9; border-radius: 6px; padding: 6px 8px; }
  .shg-imp-report b { color: #1f2430; }
```

- [ ] **Step 2: Добавить логику в script-блок табеля**

В `panel/plugin.html`, в блоке табеля перед строкой `renderBrushes();` (в конце `main()`) вставить:

```js
  // — импорт из Google-таблицы —
  // Тот же принцип, что у «Обновить из HDE»: сеть только по клику. Предпросмотр
  // ничего не пишет; «Применить» отправляет ровно то, что показано на экране.
  var imported = null; // последний успешный предпросмотр: { month, shifts }

  function impStatus(text, isErr) {
    var el = $("shg-imp-status");
    el.textContent = text;
    el.className = "shg-imp-status" + (isErr ? " shg-imp-err" : "");
  }
  function impList(title, arr) {
    if (!arr || !arr.length) return "";
    var names = arr.map(function (x) { return typeof x === "string" ? x : (x.name + " " + x.date + ": " + x.value); });
    return "<div><b>" + title + " (" + arr.length + "):</b> " + names.join("; ") + "</div>";
  }
  function renderImport(r) {
    var box = $("shg-imp-report");
    // Данные листа — через textContent-безопасную сборку: имена берутся из чужой
    // таблицы, в innerHTML их пускать нельзя.
    var esc = function (s) { var d = document.createElement("div"); d.textContent = String(s); return d.innerHTML; };
    var html = "<div><b>Лист:</b> gid " + esc(r.gid || "—") + ", месяц " + esc(r.month)
      + ", ячеек " + esc(r.count) + " (+" + esc(r.diff.added) + " / ~" + esc(r.diff.changed) + " / −" + esc(r.diff.removed) + ")</div>";
    html += impList("не сопоставлены", (r.unmapped || []).map(esc));
    html += impList("непонятные ячейки", (r.ambiguous || []).concat(r.unrecognized || []).map(function (x) {
      return { name: esc(x.name), date: esc(x.date), value: esc(x.value) };
    }));
    if (!r.guard.ok) html += "<div><b>Автоприменение заблокировано:</b> " + esc(r.guard.reason) + "</div>";
    box.innerHTML = html;
    box.hidden = false;
  }

  $("shg-imp-load").addEventListener("click", function () {
    if (!guardDirty()) return;
    $("shg-imp-load").disabled = true;
    $("shg-imp-apply").disabled = true;
    imported = null;
    impStatus("читаю таблицу…");
    req("POST", "/panel/schedule/import/preview", { month: state.month }).then(function (r) {
      $("shg-imp-load").disabled = false;
      if (!r || !r.diff) { impStatus("не прочиталось: " + JSON.stringify(r), true); return; }
      renderImport(r);
      if (!r.count) { impStatus("в листе не нашлось ни одной ячейки для импорта", true); return; }
      imported = { month: r.month, shifts: r.shifts };
      $("shg-imp-apply").disabled = false;
      impStatus("готово к применению: " + r.count + " ячеек");
    }).catch(function (e) {
      $("shg-imp-load").disabled = false;
      impStatus("не прочиталось: " + ((e && e.message) || e), true);
    });
  });

  $("shg-imp-apply").addEventListener("click", function () {
    if (!imported) return;
    if (!confirm("Заменить график за " + imported.month + " данными таблицы? Текущие ячейки месяца будут перезаписаны.")) return;
    $("shg-imp-apply").disabled = true;
    // shifts JSON-строкой: form-encoding прокси HDE ломает вложенные структуры.
    req("POST", "/panel/schedule/import/apply", { month: imported.month, shifts: JSON.stringify(imported.shifts) }).then(function (r) {
      if (!r || r.ok !== true) { impStatus("не применилось: " + JSON.stringify(r), true); $("shg-imp-apply").disabled = false; return; }
      impStatus("применено: " + r.count + " ячеек");
      imported = null;
      loadMonth();
    }).catch(function (e) {
      $("shg-imp-apply").disabled = false;
      impStatus("не применилось: " + ((e && e.message) || e), true);
    });
  });

  // Состояние выключателя ночной синхронизации — из локального /panel/state.
  req("GET", "/panel/state").then(function (st) {
    var on = !!(st && st.settings && st.settings.sheet_sync_enabled);
    $("shg-imp-sync").checked = on;
    if (st && st.problems && st.problems.sheetSync) {
      var s = st.problems.sheetSync;
      var bad = (s.months || []).filter(function (m) { return !m.applied; });
      if (bad.length) impStatus("ночью не применилось: " + bad.map(function (m) { return m.month + " — " + m.reason; }).join("; "), true);
    }
  }).catch(function () {});

  $("shg-imp-sync").addEventListener("change", function (e) {
    var on = e.target.checked;
    req("PATCH", "/panel/settings", { sheet_sync_enabled: on ? "1" : "0" }).then(function () {
      impStatus(on ? "ночная синхронизация включена" : "ночная синхронизация выключена");
    }).catch(function (err) {
      e.target.checked = !on;
      impStatus("не переключилось: " + ((err && err.message) || err), true);
    });
  });
```

- [ ] **Step 3: Дописать подсказку в легенду вкладки**

В `<p class="shg-legend">` дописать в конец текста:

```
Источник истины по графику — Google-таблица: ночная синхронизация перезаписывает месяц её данными, поэтому ручные правки здесь живут до следующей ночи.
```

- [ ] **Step 4: Проверить в браузере**

Открыть `panel/plugin.html` через админку HDE (содержимое плагина обновляется вручную — инвариант проекта), вкладка «График смен»:

1. «Загрузить из Google» → в отчёте появились gid, месяц, дифф, список несопоставленных.
2. «Применить импорт» неактивна, пока предпросмотр не вернул ячейки.
3. После применения таблица месяца перерисовалась, бейдж без ошибки.
4. Переключатель «ночная синхронизация» меняет состояние и переживает перезагрузку страницы.

- [ ] **Step 5: Commit**

```bash
git commit -m "feat(panel): блок импорта табеля из Google-таблицы на вкладке графика

Сеть только по клику, как «Обновить из HDE». «Применить» активна лишь после
предпросмотра с непустым результатом; данные чужой таблицы выводятся через
экранирование, не сырым innerHTML. Подсказка про перезапись ручных правок
ночью — рядом с легендой.

Co-Authored-By: Claude Opus 5 (1M context) <noreply@anthropic.com>" -- panel/plugin.html
```

---

## Порядок и зависимости

1 → 2 → 3 — чистые функции и сеть в `sheets.js` (Task 2 использует `parseCsv` из Task 1; Task 3 — `parseTabs`).
4 → 5 → 6 — настройки, затем endpoints (Task 5 читает настройки Task 4; Task 6 переиспользует `importPreview` Task 5).
7 — сборка и документация, после 6.
8 — панель, после 6 (нужны все три endpoint'а).

Tasks 1-3 и Task 4 независимы между собой: их можно делать параллельно, если исполнителей несколько.

## Проверка результата целиком

```bash
cd backend && npm test
```

Плюс живой smoke из Task 7 (шаг 3) и ручная проверка панели из Task 8 (шаг 4).
