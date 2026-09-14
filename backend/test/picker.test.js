import { test } from "node:test";
import assert from "node:assert/strict";
import { pickLeastLoaded, pickFairDaily, filterByChannel, filterCallCooldown } from "../src/picker.js";

const A = { id: "1", name: "Анна" }, B = { id: "2", name: "Борис" }, C = { id: "3", name: "Вера" };

// Раздачи «по кругу» отдельной функцией больше нет: при равных счётчиках её даёт
// тай-брейк по давности внутри pickFairDaily (Варианты 1 и 3).
test("равные счётчики: берётся самый давний — прежняя раздача по кругу", () => {
  assert.equal(pickFairDaily([A, B, C], {}, { 1: 300, 2: 100, 3: 200 }).id, "2");
});

test("равные счётчики: новичок без истории (ts=0) — первый в очереди", () => {
  assert.equal(pickFairDaily([A, B], {}, { 1: 300 }).id, "2");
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
  assert.equal(pickFairDaily([B, A], {}, {}).id, "1");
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

const candidates = [{ id: "1" }, { id: "2" }, { id: "3" }];
const policy = { tgOnly: new Set(["1"]), otherOnly: new Set(["2"]) };

test("filterByChannel: tg-заявку не получает «только прочие»", () => {
  assert.deepEqual(filterByChannel(candidates, policy, "tg").map((c) => c.id), ["1", "3"]);
});

test("filterByChannel: other-заявку не получает «только telegram»", () => {
  assert.deepEqual(filterByChannel(candidates, policy, "other").map((c) => c.id), ["2", "3"]);
});

test("filterByChannel: без метки и с незнакомым каналом фильтр не применяется", () => {
  assert.deepEqual(filterByChannel(candidates, policy, "").length, 3);
  assert.deepEqual(filterByChannel(candidates, policy, "max").length, 3);
});

test("filterByChannel: пустая политика пропускает всех", () => {
  assert.deepEqual(filterByChannel(candidates, {}, "tg").length, 3);
  assert.deepEqual(filterByChannel(candidates, null, "tg").length, 3);
});

test("filterCallCooldown убирает недавно получившего звонок", () => {
  const c = [{ id: "1" }, { id: "2" }];
  const out = filterCallCooldown(c, { 1: 950 }, { cooldownSec: 600, now: 1000 });
  assert.deepEqual(out.map((x) => x.id), ["2"]);
});

test("filterCallCooldown мягкий: в кулдауне все — не блокируем поток", () => {
  const c = [{ id: "1" }, { id: "2" }];
  const out = filterCallCooldown(c, { 1: 950, 2: 990 }, { cooldownSec: 600, now: 1000 });
  assert.deepEqual(out.map((x) => x.id), ["1", "2"]);
});

test("filterCallCooldown с cooldownSec=0 выключен", () => {
  const c = [{ id: "1" }];
  assert.deepEqual(filterCallCooldown(c, { 1: 999 }, { cooldownSec: 0, now: 1000 }).length, 1);
});
