import { test } from "node:test";
import assert from "node:assert/strict";
import { onShiftAt, mskDateStr, mskMonthStr, mskHhmm, prevMonthStartStr } from "../src/schedule.js";

// — Табель смен (новое в Task 2) —
// МСК = UTC+3: ts для «1970-01-01 HH:MM МСК» = HH*3600 + MM*60 - 10800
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
