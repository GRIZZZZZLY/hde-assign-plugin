import { test } from "node:test";
import assert from "node:assert/strict";
import { pickRoundRobin, pickLeastLoaded, pickFairDaily } from "../src/picker.js";

const A = { id: "1", name: "Анна" }, B = { id: "2", name: "Борис" }, C = { id: "3", name: "Вера" };

test("round_robin: берёт самого давнего по last_assigned_ts", () => {
  assert.equal(pickRoundRobin([A, B, C], { 1: 300, 2: 100, 3: 200 }).id, "2");
});

test("round_robin: новичок без истории (ts=0) — первый в очереди", () => {
  assert.equal(pickRoundRobin([A, B], { 1: 300 }).id, "2");
});

test("round_robin: пустой список — null", () => {
  assert.equal(pickRoundRobin([], {}), null);
});

test("least_loaded: минимум тикетов в работе", () => {
  assert.equal(pickLeastLoaded([A, B, C], { 1: 5, 2: 2, 3: 9 }, {}).id, "2");
});

test("least_loaded: при равной нагрузке — тай-брейк по last_assigned_ts", () => {
  assert.equal(pickLeastLoaded([A, B], { 1: 3, 2: 3 }, { 1: 100, 2: 50 }).id, "2");
});

test("least_loaded: без записей о нагрузке считается 0", () => {
  assert.equal(pickLeastLoaded([A, B], { 1: 1 }, {}).id, "2");
});

test("детерминизм: полный тай — по id, стабильно", () => {
  assert.equal(pickRoundRobin([B, A], {}).id, "1");
  assert.equal(pickLeastLoaded([B, A], {}, {}).id, "1");
});

test("fair_daily: меньше назначено за день → тот и выбран", () => {
  assert.equal(pickFairDaily([A, B, C], { 1: 5, 2: 2, 3: 9 }, {}, {}).id, "2");
});

test("fair_daily: равные дневные счётчики → тай-брейк по давности", () => {
  assert.equal(pickFairDaily([A, B], { 1: 3, 2: 3 }, { 1: 100, 2: 50 }, {}).id, "2");
});

test("fair_daily: кулдаун исключает недавно получившего", () => {
  // now=100, B получил на 90 (10с назад) < cooldown 60 → B в кулдауне, берём A
  assert.equal(pickFairDaily([A, B], { 1: 5, 2: 0 }, { 1: 0, 2: 90 }, { cooldownSec: 60, now: 100 }).id, "1");
});

test("fair_daily: все в кулдауне → мягко игнорируется, выбор по счётчику", () => {
  assert.equal(pickFairDaily([A, B], { 1: 5, 2: 0 }, { 1: 95, 2: 90 }, { cooldownSec: 60, now: 100 }).id, "2");
});

test("fair_daily: пустой список — null", () => {
  assert.equal(pickFairDaily([], {}, {}, {}), null);
});

test("fair_daily: полный тай — по id, стабильно", () => {
  assert.equal(pickFairDaily([B, A], {}, {}, {}).id, "1");
});
