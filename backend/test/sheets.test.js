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
