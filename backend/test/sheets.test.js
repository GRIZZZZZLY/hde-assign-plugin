import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { parseCsv, parseTabs, tabForMonth, parseTimesheet, mapToShifts } from "../src/sheets.js";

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

test("tabForMonth: пустой список листов — «таблица недоступна», а не «лист не найден»", () => {
  // Закрытая таблица отдаёт 200 + HTML страницы логина → listTabs даёт [] — тот же
  // симптом, что у пустой, но реально доступной таблицы. Сообщение не должно намекать
  // на опечатку в шаблоне имени, если причина — доступ.
  const r = tabForMonth([], "2026-09");
  assert.match(r.error, /недоступна/);
  assert.doesNotMatch(r.error, /не найден/);
});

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
  assert.deepEqual(r.duplicates, []);
});

test("mapToShifts: дубль (userId,date) — две колонки на одного сотрудника — не роняет разбор", () => {
  // Живой сценарий: в шапке дважды «Бурденюк А.» (опечатка), либо два ключа
  // sheet_name_map случайно указывают на один и тот же id — после резолва в userId
  // оба случая неразличимы и ловятся одинаково.
  const cells = [
    { name: "Бурденюк А.", date: "2026-07-01", type: "shift", start: "08:00", end: "20:00" },
    { name: "Пискунов А.", date: "2026-07-01", type: "shift", start: "09:00", end: "18:00" },
  ];
  const r = mapToShifts(cells, { "Бурденюк А.": "65", "Пискунов А.": "65" }); // оба на 65
  assert.deepEqual(r.shifts, [{ userId: "65", date: "2026-07-01", type: "shift", start: "08:00", end: "20:00" }]); // первая ячейка осталась
  assert.deepEqual(r.duplicates, [{ userId: "65", date: "2026-07-01", name: "Пискунов А." }]);
});

// Тесты для сетевого слоя createSheets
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
