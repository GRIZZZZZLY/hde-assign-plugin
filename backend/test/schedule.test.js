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
