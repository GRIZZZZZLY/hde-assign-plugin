import { test } from "node:test";
import assert from "node:assert/strict";
import { parseSchedule, withinSchedule, SCHEDULE_TZ, onShiftAt, mskDateStr, mskMonthStr, mskHhmm, prevMonthStartStr } from "../src/schedule.js";

const VALID = { enabled: true, tz: "UTC", days: [1, 2, 3, 4, 5], start: "09:00", end: "18:00" };
// Хелпер: детерминированный epoch без Date.now().
const ts = (y, m, d, hh, mm) => Math.floor(Date.UTC(y, m - 1, d, hh, mm) / 1000);

test("parseSchedule: валидная настройка → нормализованный объект", () => {
  assert.deepEqual(parseSchedule(JSON.stringify(VALID)),
    { tz: "Europe/Moscow", days: [1, 2, 3, 4, 5], start: "09:00", end: "18:00" });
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
  ]) assert.equal(parseSchedule(JSON.stringify(bad)), null, JSON.stringify(bad));
});

test("withinSchedule: null-расписание → всегда в окне", () => {
  assert.equal(withinSchedule(null, 0), true);
});

test("withinSchedule: границы — start включительно, end исключительно", () => {
  const s = parseSchedule(JSON.stringify(VALID));
  // 2026-07-06 — понедельник (09:00 МСК = 06:00 UTC)
  assert.equal(withinSchedule(s, ts(2026, 7, 6, 5, 59)), false); // 08:59 МСК
  assert.equal(withinSchedule(s, ts(2026, 7, 6, 6, 0)), true);   // 09:00 МСК
  assert.equal(withinSchedule(s, ts(2026, 7, 6, 14, 59)), true); // 17:59 МСК
  assert.equal(withinSchedule(s, ts(2026, 7, 6, 15, 0)), false); // 18:00 МСК — end исключительно
});

test("withinSchedule: день вне списка → false", () => {
  const s = parseSchedule(JSON.stringify(VALID));
  assert.equal(withinSchedule(s, ts(2026, 7, 11, 12, 0)), false); // суббота
  assert.equal(withinSchedule(s, ts(2026, 7, 12, 12, 0)), false); // воскресенье
});

test("parseSchedule: tz всегда Europe/Moscow, ввод игнорируется", () => {
  assert.equal(SCHEDULE_TZ, "Europe/Moscow");
  const s = parseSchedule(JSON.stringify({ ...VALID, tz: "Asia/Almaty" }));
  assert.equal(s.tz, "Europe/Moscow");             // ввод Almaty проигнорирован
  assert.equal(withinSchedule(s, ts(2026, 7, 6, 5, 59)), false); // 08:59 МСК
  assert.equal(withinSchedule(s, ts(2026, 7, 6, 6, 0)), true);   // 09:00 МСК
});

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
