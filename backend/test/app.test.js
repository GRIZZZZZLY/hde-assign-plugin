import { test } from "node:test";
import assert from "node:assert/strict";
import request from "supertest";
import {
  openDb, getSetting, setSetting, queuePush, logResult, pendingTasks, recentErrors,
  getShiftsMonth, replaceShiftsMonth, slaAlertInsert, slaAlertClear,
  touchOperator, logAudit, recentAudit,
} from "../src/db.js";
import { createApp } from "../src/app.js";

const SECRET = "s3cret";
const NOTIFY_SECRET = "n0tify";

function stubNotifier({ currentId = () => 0, oldestId = () => 0, size = () => 0 } = {}) {
  const subs = [];
  return {
    subs,
    subscribe: (res, userId, lastEventId, minTs, tabId) => { subs.push({ res, userId, tabId }); return () => {}; },
    publish: () => {},
    currentId, oldestId, size,
  };
}

function stubEngine() {
  const submitted = [];
  return {
    submitted, submit: (t) => { submitted.push(t); return 1; }, queueIntervalMs: () => 120000, inWindow: () => true,
    distributionSummary: () => [{ id: "1", name: "Анна", assignedToday: 2, shift: "on_shift" }],
    droppedButtonHooks: () => 0,
  };
}
function stubHde(over = {}) {
  return {
    listAllStaff: async () => [{ id: "1", name: "Анна И", online: true }],
    listDepartments: async () => [{ id: "1", name: "Поддержка" }],
    countInWorkDetailed: async () => ({ counts: { 1: 3 }, statusesUsed: ["open", "6"] }),
    snapshot: () => ({ counters: { ticket: 0, staff: 0, load: 0, assign: 0, denied: 0 }, minuteWindow: 0, dayCount: 0, cooldownUntil: 0, lastOkTs: 0, lastError: null, budget: { perMin: 30, perDay: 1000 }, ...over }),
  };
}
function makeApp(db, engine = stubEngine(), hde = stubHde()) {
  return createApp({ db, engine, hde, secret: SECRET, hdeOrigin: "https://acc.example", now: () => 1000 });
}
function makeAppN(db, { engine = stubEngine(), hde = stubHde(), notifier = stubNotifier(), now = () => 1000 } = {}) {
  return createApp({
    db, engine, hde, notifier,
    secret: SECRET, notifySecret: NOTIFY_SECRET,
    hdeOrigin: "https://acc.example", now,
  });
}

function engineCapturing(calls) {
  return { ...stubEngine(), submit: (t, meta) => { calls.push([t, meta]); return 1; } };
}

test("webhook: без секрета 401, engine не тронут", async () => {
  const db = openDb(":memory:");
  const engine = stubEngine();
  await request(makeApp(db, engine)).post("/webhook").send({ ticket_id: "42" }).expect(401);
  assert.equal(engine.submitted.length, 0);
});

test("webhook: секрет в query, ticket_id в теле → submit", async () => {
  const db = openDb(":memory:");
  const engine = stubEngine();
  await request(makeApp(db, engine)).post(`/webhook?key=${SECRET}`).send({ ticket_id: "42" }).expect(200);
  assert.deepEqual(engine.submitted, ["42"]);
});

test("webhook: form-urlencoded с key и id в теле", async () => {
  const db = openDb(":memory:");
  const engine = stubEngine();
  await request(makeApp(db, engine)).post("/webhook").type("form").send(`key=${SECRET}&ticket_id=77`).expect(200);
  assert.deepEqual(engine.submitted, ["77"]);
});

test("webhook: без ticket_id → 400", async () => {
  const db = openDb(":memory:");
  await request(makeApp(db)).post(`/webhook?key=${SECRET}`).send({}).expect(400);
});

test("webhook: невалидный формат ticket_id (не число) → 400, engine не тронут", async () => {
  const db = openDb(":memory:");
  const engine = stubEngine();
  const res = await request(makeApp(db, engine)).post(`/webhook?key=${SECRET}`).send({ ticket_id: "abc<script>" }).expect(400);
  assert.equal(res.body.error, "invalid ticket_id");
  assert.equal(engine.submitted.length, 0);
});

function stubSla() {
  const pre = [], stop = [];
  return {
    pre, stop,
    onPreSla: async (t, body) => { pre.push([t, body]); return "published"; },
    onStaffReply: (t) => { stop.push(t); return "cleared"; },
  };
}
function makeAppSla(db, sla, engine = stubEngine()) {
  return createApp({ db, engine, hde: stubHde(), sla, secret: SECRET, hdeOrigin: "https://acc.example", now: () => 1000 });
}

test("webhook: без event — прежний путь в раздачу, sla не тронут", async () => {
  const db = openDb(":memory:");
  const sla = stubSla(), engine = stubEngine();
  await request(makeAppSla(db, sla, engine)).post(`/webhook?key=${SECRET}`).send({ ticket_id: "42" }).expect(200);
  assert.deepEqual(engine.submitted, ["42"]);
  assert.equal(sla.pre.length + sla.stop.length, 0);
});

// client_reply — главный путь доставки: событийное правило «Новый ответ в заявке»
// срабатывает за секунду, тогда как правила «Минут от последнего …» проверяются
// пачками раз в 10–15 минут. Роут обязан развести оба повода по своим обработчикам.
test("webhook: event=client_reply уходит в onClientReply, а не в pre_sla и не в раздачу", async () => {
  const db = openDb(":memory:");
  const calls = [];
  const engine = { ...stubEngine(), submit: (t) => { calls.push(["submit", t]); return 1; } };
  const sla = {
    onPreSla: (t, b) => { calls.push(["pre_sla", t, b.department]); return "published"; },
    onClientReply: (t, b) => { calls.push(["client_reply", t, b.department]); return "scheduled"; },
    onStaffReply: (t) => { calls.push(["staff_reply", t]); return "cleared"; },
  };
  const app = createApp({ db, engine, hde: stubHde(), sla, secret: SECRET, hdeOrigin: "https://acc.example", now: () => 1000 });
  await request(app).post(`/webhook?key=${SECRET}`)
    .send({ ticket_id: "42", event: "client_reply", owner_id: "98", department: "Оборудование" }).expect(200);
  assert.deepEqual(calls, [["client_reply", "42", "Оборудование"]], "ни раздачи, ни страховки");
});

test("webhook: незнакомый event по-прежнему 400, client_reply его не ослабил", async () => {
  const db = openDb(":memory:");
  const sla = { onPreSla: () => "published", onClientReply: () => "scheduled", onStaffReply: () => "noop" };
  const app = createApp({ db, engine: stubEngine(), hde: stubHde(), sla, secret: SECRET, hdeOrigin: "https://acc.example", now: () => 1000 });
  await request(app).post(`/webhook?key=${SECRET}`).send({ ticket_id: "42", event: "client_replay" }).expect(400);
  assert.ok(recentErrors(db, 10).some((e) => /неизвестный event/.test(e.message)));
});

test("webhook: event=pre_sla уходит в sla, а не в раздачу", async () => {
  const db = openDb(":memory:");
  const sla = stubSla(), engine = stubEngine();
  await request(makeAppSla(db, sla, engine))
    .post(`/webhook?key=${SECRET}`).send({ ticket_id: "42", event: "pre_sla", owner_id: "98" }).expect(200);
  assert.deepEqual(engine.submitted, [], "pre-SLA не назначает исполнителя");
  assert.equal(sla.pre.length, 1);
  assert.equal(sla.pre[0][0], "42");
  assert.equal(sla.pre[0][1].owner_id, "98");
});

test("webhook: event=staff_reply гасит отсчёт", async () => {
  const db = openDb(":memory:");
  const sla = stubSla(), engine = stubEngine();
  await request(makeAppSla(db, sla, engine))
    .post(`/webhook?key=${SECRET}`).send({ ticket_id: "42", event: "staff_reply" }).expect(200);
  assert.deepEqual(sla.stop, ["42"]);
  assert.deepEqual(engine.submitted, []);
});

// Опечатка в правиле диспетчера не должна ни назначать исполнителя, ни молча теряться.
test("webhook: незнакомый event → 400, запись в errors, ни раздачи, ни sla", async () => {
  const db = openDb(":memory:");
  const sla = stubSla(), engine = stubEngine();
  await request(makeAppSla(db, sla, engine))
    .post(`/webhook?key=${SECRET}`).send({ ticket_id: "42", event: "pre-sla" }).expect(400);
  assert.deepEqual(engine.submitted, []);
  assert.equal(sla.pre.length, 0);
  assert.ok(recentErrors(db, 10).some((e) => e.kind === "webhook" && /event/.test(e.message)));
});

test("webhook: event без собранного модуля sla → 503, не тихий успех", async () => {
  const db = openDb(":memory:");
  await request(makeApp(db)).post(`/webhook?key=${SECRET}`).send({ ticket_id: "42", event: "pre_sla" }).expect(503);
});

test("webhook: event в form-urlencoded (прокси HDE) тоже маршрутизируется", async () => {
  const db = openDb(":memory:");
  const sla = stubSla();
  await request(makeAppSla(db, sla)).post("/webhook").type("form")
    .send(`key=${SECRET}&ticket_id=77&event=staff_reply`).expect(200);
  assert.deepEqual(sla.stop, ["77"]);
});

// На нуле категории webhook держится индикатор «Не ОК никто не проставляет»
// (problems.webhooksLastHour). Стоп-вебхук pre-SLA приходит на КАЖДЫЙ ответ сотрудника
// в отделе — десятки раз в день; попадая в ту же категорию, он держал бы счётчик
// ненулевым круглосуточно, и единственный индикатор отказа внешнего ИИ-звена умер бы
// молча. Поэтому категория раздачи — только вебхуки без поля event.
test("stats: вебхуки pre-SLA считаются отдельной категорией и не оживляют индикатор раздачи", async () => {
  const db = openDb(":memory:");
  const app = makeAppSla(db, stubSla());
  await request(app).post(`/webhook?key=${SECRET}`).send({ ticket_id: "42", event: "staff_reply" }).expect(200);
  await request(app).post(`/webhook?key=${SECRET}`).send({ ticket_id: "43", event: "pre_sla", owner_id: "98" }).expect(200);

  let st = await request(app).get(`/stats?key=${SECRET}&format=json`).expect(200);
  assert.equal(st.body.stats.hour.webhook || 0, 0, "pre-SLA не считается вебхуком раздачи");
  assert.equal(st.body.stats.hour.webhook_sla, 2, "но и не теряется — своя категория");
  let ps = await request(app).get("/panel/state").set("X-Plugin-Secret", SECRET).expect(200);
  assert.equal(ps.body.problems.webhooksLastHour, 0, "индикатор жив: раздача действительно молчит");

  await request(app).post(`/webhook?key=${SECRET}`).send({ ticket_id: "44" }).expect(200);
  st = await request(app).get(`/stats?key=${SECRET}&format=json`).expect(200);
  assert.equal(st.body.stats.hour.webhook, 1, "обычный вебхук раздачи считается по-прежнему");
  ps = await request(app).get("/panel/state").set("X-Plugin-Secret", SECRET).expect(200);
  assert.equal(ps.body.problems.webhooksLastHour, 1);
});

test("health: без авторизации, ok:true", async () => {
  const db = openDb(":memory:");
  const res = await request(makeApp(db)).get("/health").expect(200);
  assert.equal(res.body.ok, true);
});

test("panel/state: 401 без секрета; с секретом отдаёт состояние и бейдж ok", async () => {
  const db = openDb(":memory:");
  await request(makeApp(db)).get("/panel/state").expect(401);
  const res = await request(makeApp(db)).get("/panel/state").set("X-Plugin-Secret", SECRET).expect(200);
  assert.equal(res.body.badge, "ok");
  assert.equal(res.body.settings.algorithm, "fair_shift");
  assert.equal(res.body.settings.enabled, true);
  assert.deepEqual(res.body.queue, []);
});

test("panel/state: очередь непуста → badge warn", async () => {
  const db = openDb(":memory:");
  queuePush(db, "42", 900);
  const res = await request(makeApp(db)).get("/panel/state").set("X-Plugin-Secret", SECRET).expect(200);
  assert.equal(res.body.badge, "warn");
  assert.equal(res.body.queue.length, 1);
});

test("panel/state: failed в журнале → badge error, попадает в problems", async () => {
  const db = openDb(":memory:");
  logResult(db, { ticketId: "42", result: "failed", reason: "HTTP 500 (попыток: 6)" }, 990);
  const res = await request(makeApp(db)).get("/panel/state").set("X-Plugin-Secret", SECRET).expect(200);
  assert.equal(res.body.badge, "error");
  assert.equal(res.body.problems.failed[0].ticket_id, "42");
});

test("panel/settings: смена алгоритма и enabled, мусор отклоняется", async () => {
  const db = openDb(":memory:");
  const app = makeApp(db);
  const res = await request(app).patch("/panel/settings").set("X-Plugin-Secret", SECRET)
    .send({ algorithm: "least_loaded", enabled: false }).expect(200);
  assert.equal(res.body.settings.algorithm, "least_loaded");
  assert.equal(res.body.settings.enabled, false);
  await request(app).patch("/panel/settings").set("X-Plugin-Secret", SECRET)
    .send({ algorithm: "bogus" }).expect(400);
});

test("panel/settings: строковый enabled (form-urlencoded от прокси HDE) — 'false'/'0' выключают", async () => {
  const db = openDb(":memory:");
  const app = makeApp(db);
  async function patchEnabled(value) {
    const res = await request(app).patch("/panel/settings").set("X-Plugin-Secret", SECRET)
      .type("form").send(`enabled=${value}`).expect(200);
    return res.body.settings.enabled;
  }
  assert.equal(await patchEnabled("false"), false);
  assert.equal(await patchEnabled("true"), true);
  assert.equal(await patchEnabled("0"), false);
  assert.equal(await patchEnabled("1"), true);
});

test("stats: авторизация ключом, json-формат содержит hde-бюджет", async () => {
  const db = openDb(":memory:");
  const app = makeApp(db);
  await request(app).get("/stats").expect(401);
  const res = await request(app).get(`/stats?key=${SECRET}&format=json`).expect(200);
  assert.equal(res.body.hde.budget.perMin, 30);
});

test("panel/settings: списки exclude/pilot сохраняются и отдаются в state", async () => {
  const db = openDb(":memory:");
  const app = makeApp(db);
  const res = await request(app).patch("/panel/settings").set("X-Plugin-Secret", SECRET)
    .send({ exclude_users: [{ id: "10", name: "Бот" }], pilot_users: [] }).expect(200);
  assert.deepEqual(res.body.settings.exclude_users, [{ id: "10", name: "Бот" }]);
  assert.deepEqual(res.body.settings.pilot_users, []);
  const st = await request(app).get("/panel/state").set("X-Plugin-Secret", SECRET).expect(200);
  assert.deepEqual(st.body.settings.exclude_users, [{ id: "10", name: "Бот" }]);
});

// Редактор «Не в раздаче» во вкладке «График смен» шлёт список JSON-строкой: прокси
// HDE.request form-encoding'ом ломает вложенные структуры (так же шлются shifts и
// sheet_name_map). Разбор строки есть в normalizeUserList, но именно для exclude_users
// он до этого не проверялся — а на этом контракте держится вся правка списка из панели.
test("panel/settings: exclude_users принимается JSON-строкой (форма из панели)", async () => {
  const db = openDb(":memory:");
  const app = makeApp(db);
  const res = await request(app).patch("/panel/settings").set("X-Plugin-Secret", SECRET)
    .send({ exclude_users: JSON.stringify([{ id: "10", name: "Бот" }, { id: 77, name: "Уволенный" }]) })
    .expect(200);
  assert.deepEqual(res.body.settings.exclude_users, [{ id: "10", name: "Бот" }, { id: "77", name: "Уволенный" }]);
  // Снятие всех галок — пустой список, а не отказ: иначе последнего исключённого не вернуть.
  const empty = await request(app).patch("/panel/settings").set("X-Plugin-Secret", SECRET)
    .send({ exclude_users: JSON.stringify([]) }).expect(200);
  assert.deepEqual(empty.body.settings.exclude_users, []);
});

test("panel/settings: мусор в списках → 400, ничего не записано", async () => {
  const db = openDb(":memory:");
  const app = makeApp(db);
  await request(app).patch("/panel/settings").set("X-Plugin-Secret", SECRET)
    .send({ exclude_users: "10,20" }).expect(400); // не массив
  await request(app).patch("/panel/settings").set("X-Plugin-Secret", SECRET)
    .send({ exclude_users: [{ id: "abc" }] }).expect(400); // id не цифры
  await request(app).patch("/panel/settings").set("X-Plugin-Secret", SECRET)
    .send({ pilot_users: [{ name: "без id" }] }).expect(400);
  const st = await request(app).get("/panel/state").set("X-Plugin-Secret", SECRET).expect(200);
  assert.deepEqual(st.body.settings.exclude_users, []);
});

test("panel/settings: name обрезается до 100 символов, id нормализуется в строку", async () => {
  const db = openDb(":memory:");
  const app = makeApp(db);
  const res = await request(app).patch("/panel/settings").set("X-Plugin-Secret", SECRET)
    .send({ pilot_users: [{ id: 7, name: "x".repeat(150) }] }).expect(200);
  assert.equal(res.body.settings.pilot_users[0].id, "7");
  assert.equal(res.body.settings.pilot_users[0].name.length, 100);
});

test("panel/staff: отдаёт полный список сотрудников", async () => {
  const db = openDb(":memory:");
  const res = await request(makeApp(db)).get("/panel/staff").set("X-Plugin-Secret", SECRET).expect(200);
  assert.deepEqual(res.body.staff, [{ id: "1", name: "Анна И", online: true, excluded: false }]);
  await request(makeApp(db)).get("/panel/staff").expect(401); // без секрета
});

test("panel/staff: помечает excluded по настройке exclude_users", async () => {
  const db = openDb(":memory:");
  setSetting(db, "exclude_users", JSON.stringify([{ id: "2", name: "" }]));
  const hde = {
    ...stubHde(),
    listAllStaff: async () => [
      { id: "1", name: "Анна И", online: true },
      { id: "2", name: "Бот", online: false },
    ],
  };
  const res = await request(makeApp(db, stubEngine(), hde)).get("/panel/staff").set("X-Plugin-Secret", SECRET).expect(200);
  const byId = Object.fromEntries(res.body.staff.map((u) => [u.id, u]));
  assert.equal(byId["1"].excluded, false);
  assert.equal(byId["2"].excluded, true);
});

test("panel/staff: budget → 503, прочая ошибка HDE → 502", async () => {
  const db = openDb(":memory:");
  const budgetHde = { ...stubHde(), listAllStaff: async () => { const e = new Error("лимит"); e.code = "budget"; throw e; } };
  const res1 = await request(makeApp(db, stubEngine(), budgetHde)).get("/panel/staff").set("X-Plugin-Secret", SECRET).expect(503);
  assert.equal(res1.body.error, "budget");
  const brokenHde = { ...stubHde(), listAllStaff: async () => { const e = new Error("HTTP 500"); e.code = "http"; throw e; } };
  await request(makeApp(db, stubEngine(), brokenHde)).get("/panel/staff").set("X-Plugin-Secret", SECRET).expect(502);
});

test("panel/staff: подтягивает имена в сохранённые списки (посев из env — без имён)", async () => {
  const db = openDb(":memory:");
  setSetting(db, "exclude_users", JSON.stringify([{ id: "1", name: "" }, { id: "77", name: "Уволенный" }]));
  const app = makeApp(db);
  await request(app).get("/panel/staff").set("X-Plugin-Secret", SECRET).expect(200);
  const st = await request(app).get("/panel/state").set("X-Plugin-Secret", SECRET).expect(200);
  assert.deepEqual(st.body.settings.exclude_users, [
    { id: "1", name: "Анна И" },      // имя пришло из listAllStaff
    { id: "77", name: "Уволенный" },  // в staff нет — имя не тронуто
  ]);
});

test("panel/echo: отражает заголовки/тело, секрет и cookie замазаны", async () => {
  const db = openDb(":memory:");
  const res = await request(makeApp(db)).post("/panel/echo").set("X-Plugin-Secret", SECRET)
    .set("X-Probe", "42").set("Cookie", "sid=secret-value").send({ a: 1 }).expect(200);
  assert.equal(res.body.headers["x-probe"], "42");
  assert.equal(res.body.headers["x-plugin-secret"], "[redacted]");
  assert.equal(res.body.headers["cookie"], "[redacted]");
  assert.deepEqual(res.body.body, { a: 1 });
  await request(makeApp(db)).post("/panel/echo").expect(401);
});

test("panel/settings: max_in_work — валидация и отдача в state", async () => {
  const db = openDb(":memory:");
  const app = makeApp(db);
  const res = await request(app).patch("/panel/settings").set("X-Plugin-Secret", SECRET)
    .send({ max_in_work: 5 }).expect(200);
  assert.equal(res.body.settings.max_in_work, 5);
  await request(app).patch("/panel/settings").set("X-Plugin-Secret", SECRET)
    .type("form").send("max_in_work=7").expect(200); // строка от прокси HDE
  const st = await request(app).get("/panel/state").set("X-Plugin-Secret", SECRET).expect(200);
  assert.equal(st.body.settings.max_in_work, 7);
  await request(app).patch("/panel/settings").set("X-Plugin-Secret", SECRET)
    .send({ max_in_work: "abc" }).expect(400);
  await request(app).patch("/panel/settings").set("X-Plugin-Secret", SECRET)
    .send({ max_in_work: -1 }).expect(400);
  await request(app).patch("/panel/settings").set("X-Plugin-Secret", SECRET)
    .send({ max_in_work: 1000 }).expect(400);
});

test("panel/settings: department_ids сохраняется; пустой пул и мусор → 400", async () => {
  const db = openDb(":memory:");
  const app = makeApp(db);
  const res = await request(app).patch("/panel/settings").set("X-Plugin-Secret", SECRET)
    .send({ department_ids: [{ id: "3", name: "Оборудование" }] }).expect(200);
  assert.deepEqual(res.body.settings.department_ids, [{ id: "3", name: "Оборудование" }]);
  await request(app).patch("/panel/settings").set("X-Plugin-Secret", SECRET)
    .send({ department_ids: [] }).expect(400); // пустой пул запрещён
  await request(app).patch("/panel/settings").set("X-Plugin-Secret", SECRET)
    .send({ department_ids: [{ id: "x" }] }).expect(400);
});

test("panel/departments: список + подтяжка имён в пул", async () => {
  const db = openDb(":memory:");
  setSetting(db, "department_ids", JSON.stringify([{ id: "1", name: "" }]));
  const app = makeApp(db);
  const res = await request(app).get("/panel/departments").set("X-Plugin-Secret", SECRET).expect(200);
  assert.deepEqual(res.body.departments, [{ id: "1", name: "Поддержка" }]);
  const st = await request(app).get("/panel/state").set("X-Plugin-Secret", SECRET).expect(200);
  assert.deepEqual(st.body.settings.department_ids, [{ id: "1", name: "Поддержка" }]);
  const budgetHde = { ...stubHde(), listDepartments: async () => { const e = new Error("x"); e.code = "budget"; throw e; } };
  await request(makeApp(db, stubEngine(), budgetHde)).get("/panel/departments").set("X-Plugin-Secret", SECRET).expect(503);
});

test("panel/settings: списки JSON-строкой (form-urlencoded не переживает пустой массив)", async () => {
  const db = openDb(":memory:");
  setSetting(db, "pilot_users", JSON.stringify([{ id: "98", name: "Игорь" }]));
  const app = makeApp(db);
  const res = await request(app).patch("/panel/settings").set("X-Plugin-Secret", SECRET)
    .type("form").send("pilot_users=[]").expect(200); // очистка пилота через прокси HDE
  assert.deepEqual(res.body.settings.pilot_users, []);
  await request(app).patch("/panel/settings").set("X-Plugin-Secret", SECRET)
    .type("form").send(`exclude_users=${encodeURIComponent(JSON.stringify([{ id: "7", name: "Бот" }]))}`).expect(200);
  const st = await request(app).get("/panel/state").set("X-Plugin-Secret", SECRET).expect(200);
  assert.deepEqual(st.body.settings.exclude_users, [{ id: "7", name: "Бот" }]);
  await request(app).patch("/panel/settings").set("X-Plugin-Secret", SECRET)
    .type("form").send("department_ids=[]").expect(400); // пустой пул запрещён и строкой
  await request(app).patch("/panel/settings").set("X-Plugin-Secret", SECRET)
    .type("form").send("pilot_users=не-json").expect(400);
});

test("panel/load: снимок нагрузки; 401 без секрета", async () => {
  const db = openDb(":memory:");
  const res = await request(makeApp(db)).get("/panel/load").set("X-Plugin-Secret", SECRET).expect(200);
  assert.deepEqual(res.body.counts, { 1: 3 });
  assert.deepEqual(res.body.statusesUsed, ["open", "6"]);
  await request(makeApp(db)).get("/panel/load").expect(401);
});

test("panel/load: budget → 503, прочая ошибка HDE → 502", async () => {
  const db = openDb(":memory:");
  const budgetHde = { ...stubHde(), countInWorkDetailed: async () => { const e = new Error("лимит"); e.code = "budget"; throw e; } };
  const r1 = await request(makeApp(db, stubEngine(), budgetHde)).get("/panel/load").set("X-Plugin-Secret", SECRET).expect(503);
  assert.equal(r1.body.error, "budget");
  const brokenHde = { ...stubHde(), countInWorkDetailed: async () => { const e = new Error("HTTP 500"); e.code = "http"; throw e; } };
  await request(makeApp(db, stubEngine(), brokenHde)).get("/panel/load").set("X-Plugin-Secret", SECRET).expect(502);
});

test("panel/settings: algorithm fair_shift принимается, round_robin больше нет", async () => {
  const db = openDb(":memory:");
  const app = makeApp(db);
  const res = await request(app).patch("/panel/settings").set("X-Plugin-Secret", SECRET)
    .send({ algorithm: "fair_shift" }).expect(200);
  assert.equal(res.body.settings.algorithm, "fair_shift");
  // Вариант 1 заменён: прежнее значение должно отвергаться, а не молча сохраняться.
  await request(app).patch("/panel/settings").set("X-Plugin-Secret", SECRET)
    .send({ algorithm: "round_robin" }).expect(400);
});

test("panel/settings: algorithm fair_daily принимается", async () => {
  const db = openDb(":memory:");
  const app = makeApp(db);
  const res = await request(app).patch("/panel/settings").set("X-Plugin-Secret", SECRET)
    .send({ algorithm: "fair_daily" }).expect(200);
  assert.equal(res.body.settings.algorithm, "fair_daily");
});

test("panel/settings: state отдаёт дефолты fair_* при пустой БД", async () => {
  const db = openDb(":memory:");
  const app = makeApp(db);
  const st = await request(app).get("/panel/state").set("X-Plugin-Secret", SECRET).expect(200);
  assert.equal(st.body.settings.fair_max_in_work, 10);
  assert.equal(st.body.settings.fair_cooldown_sec, 120); // дефолт: защита от «бурста на вернувшегося»
  assert.equal(st.body.settings.fair_window_sec, 0);
});

test("panel/settings: fair_* — валидация, строки от прокси, отдача в state", async () => {
  const db = openDb(":memory:");
  const app = makeApp(db);
  const res = await request(app).patch("/panel/settings").set("X-Plugin-Secret", SECRET)
    .send({ fair_max_in_work: 8, fair_cooldown_sec: 120, fair_window_sec: 43200 }).expect(200);
  assert.equal(res.body.settings.fair_max_in_work, 8);
  assert.equal(res.body.settings.fair_cooldown_sec, 120);
  assert.equal(res.body.settings.fair_window_sec, 43200);
  await request(app).patch("/panel/settings").set("X-Plugin-Secret", SECRET)
    .type("form").send("fair_max_in_work=5&fair_cooldown_sec=0&fair_window_sec=0").expect(200); // строки прокси HDE
  const st = await request(app).get("/panel/state").set("X-Plugin-Secret", SECRET).expect(200);
  assert.equal(st.body.settings.fair_max_in_work, 5);
  // граничные значения — верхние пределы должны приниматься
  const boundary = await request(app).patch("/panel/settings").set("X-Plugin-Secret", SECRET)
    .send({ fair_max_in_work: 1000, fair_cooldown_sec: 86400, fair_window_sec: 604800 }).expect(200);
  assert.equal(boundary.body.settings.fair_max_in_work, 1000);
  assert.equal(boundary.body.settings.fair_cooldown_sec, 86400);
  assert.equal(boundary.body.settings.fair_window_sec, 604800);
  // fair_max_in_work=0 — валидное значение
  const zeroMax = await request(app).patch("/panel/settings").set("X-Plugin-Secret", SECRET)
    .send({ fair_max_in_work: 0 }).expect(200);
  assert.equal(zeroMax.body.settings.fair_max_in_work, 0);
  for (const bad of [
    { fair_max_in_work: -1 }, { fair_max_in_work: 1001 }, { fair_max_in_work: "abc" },
    { fair_cooldown_sec: -1 }, { fair_cooldown_sec: 86401 },
    { fair_window_sec: -1 }, { fair_window_sec: 604801 }, { fair_window_sec: 1.5 },
  ]) {
    await request(app).patch("/panel/settings").set("X-Plugin-Secret", SECRET).send(bad).expect(400);
  }
});

test("PATCH принимает trigger_mode и отбивает мусор", async () => {
  const db = openDb(":memory:");
  const app = makeApp(db);
  const res = await request(app).patch("/panel/settings").set("X-Plugin-Secret", SECRET)
    .send({ trigger_mode: "tg_button" }).expect(200);
  assert.equal(res.body.settings.trigger_mode, "tg_button");
  await request(app).patch("/panel/settings").set("X-Plugin-Secret", SECRET)
    .send({ trigger_mode: "нечто" }).expect(400);
  assert.equal(getSetting(db, "trigger_mode", "not_ok_all"), "tg_button"); // мусор не перезаписал
});

test("PATCH принимает списки каналов и call_cooldown_sec", async () => {
  const db = openDb(":memory:");
  const app = makeApp(db);
  const res = await request(app).patch("/panel/settings").set("X-Plugin-Secret", SECRET)
    .send({ channel_tg_only: [{ id: "5", name: "Анна" }], call_cooldown_sec: 900 }).expect(200);
  assert.deepEqual(res.body.settings.channel_tg_only, [{ id: "5", name: "Анна" }]);
  assert.equal(res.body.settings.call_cooldown_sec, 900);
  await request(app).patch("/panel/settings").set("X-Plugin-Secret", SECRET)
    .send({ call_cooldown_sec: 99999 }).expect(400);
  // Прокси HDE доставляет списки строкой — очистка должна доезжать (как у существующих списков).
  const res2 = await request(app).patch("/panel/settings").set("X-Plugin-Secret", SECRET)
    .send({ channel_tg_only: "[]" }).expect(200);
  assert.deepEqual(res2.body.settings.channel_tg_only, []);
});

test("panel/state отдаёт счётчик отброшенных кнопочных вебхуков", async () => {
  const db = openDb(":memory:");
  const engine = { ...stubEngine(), droppedButtonHooks: () => 7 };
  const res = await request(makeApp(db, engine)).get("/panel/state").set("X-Plugin-Secret", SECRET).expect(200);
  assert.equal(res.body.problems.droppedButtonHooks, 7);
});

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

test("events: без ключа → 401", async () => {
  const db = openDb(":memory:");
  await request(makeAppN(db)).get("/events?user=7").expect(401);
});

test("events: неверный user → 400", async () => {
  const db = openDb(":memory:");
  await request(makeAppN(db)).get(`/events?key=${NOTIFY_SECRET}&user=abc`).expect(400);
});

test("events: валидный запрос → SSE-заголовки и подписка", async () => {
  const db = openDb(":memory:");
  const notifier = stubNotifier();
  const req0 = request(makeAppN(db, { notifier }))
    .get(`/events?key=${NOTIFY_SECRET}&user=7`)
    .buffer(false); // не ждать конца потока
  // Дать серверу записать заголовки, затем прервать соединение.
  const res = await new Promise((resolve, reject) => {
    const r = req0.end(() => {});
    r.on("response", (response) => { response.destroy(); resolve(response); });
    r.on("error", () => {}); // destroy рвёт соединение — ошибку глотаем
    setTimeout(() => reject(new Error("нет ответа")), 2000);
  });
  assert.equal(res.headers["content-type"], "text/event-stream");
  assert.equal(res.headers["x-accel-buffering"], "no");
  assert.equal(notifier.subs.length, 1);
  assert.equal(notifier.subs[0].userId, "7");
});

// Помощник: снять SSE-поток (с опциональным Last-Event-ID) и вернуть тело,
// накопленное до принудительного destroy соединения.
async function readSseBody(app, path, lastEventId) {
  let req0 = request(app).get(path).buffer(false);
  if (lastEventId !== undefined) req0 = req0.set("Last-Event-ID", String(lastEventId));
  return new Promise((resolve, reject) => {
    let body = "";
    const r = req0.end(() => {});
    r.on("response", (response) => {
      response.on("data", (chunk) => { body += chunk.toString(); });
      setTimeout(() => { response.destroy(); resolve(body); }, 200);
    });
    r.on("error", () => {}); // destroy рвёт соединение — ошибку глотаем
    setTimeout(() => reject(new Error("нет ответа")), 2000);
  });
}

test("events: рестарт бекенда — Last-Event-ID больше currentId буфера → DB-догон", async () => {
  const db = openDb(":memory:");
  logResult(db, { ticketId: "42", userId: "7", result: "assigned" }, 900); // в окне (now=1000, catchup 600 → since 400)
  const notifier = stubNotifier({ currentId: () => 0 }); // буфер обнулился после рестарта
  const body = await readSseBody(makeAppN(db, { notifier }), `/events?key=${NOTIFY_SECRET}&user=7`, 42);
  assert.ok(body.includes('"ticketId":"42"'), "ожидался DB-догон при устаревшем буфере");
});

test("events: Last-Event-ID не превышает currentId (буфер жив) — DB-догон НЕ делается", async () => {
  const db = openDb(":memory:");
  logResult(db, { ticketId: "42", userId: "7", result: "assigned" }, 900); // в окне
  const notifier = stubNotifier({ currentId: () => 100 }); // буфер актуален, id клиента (42) не превышает его
  const body = await readSseBody(makeAppN(db, { notifier }), `/events?key=${NOTIFY_SECRET}&user=7`, 42);
  assert.ok(!body.includes('"ticketId":"42"'), "буфер жив (id клиента <= currentId) — DB-догон не должен срабатывать");
});

// Разрыв, который кольцевой буфер уже не покрывает: агент был отключён дольше, чем
// живёт буфер (при буре назначений это минуты). Без DB-догона его события пропадали
// молча — Last-Event-ID есть, значит первый коннект «не первый», и журнал не читался.
test("events: разрыв шире кольцевого буфера → DB-догон", async () => {
  const db = openDb(":memory:");
  logResult(db, { ticketId: "42", userId: "7", result: "assigned" }, 900); // в окне (now=1000, catchup 600)
  const notifier = stubNotifier({ currentId: () => 100, oldestId: () => 51 }); // 43..50 вытеснены
  const body = await readSseBody(makeAppN(db, { notifier }), `/events?key=${NOTIFY_SECRET}&user=7`, 42);
  assert.ok(body.includes('"ticketId":"42"'), "события 43..50 из буфера не восстановить — нужен догон из журнала");
});

test("events: буфер покрывает разрыв — DB-догон НЕ делается", async () => {
  const db = openDb(":memory:");
  logResult(db, { ticketId: "42", userId: "7", result: "assigned" }, 900); // в окне
  const notifier = stubNotifier({ currentId: () => 100, oldestId: () => 43 }); // 43 = lastEventId+1, дыры нет
  const body = await readSseBody(makeAppN(db, { notifier }), `/events?key=${NOTIFY_SECRET}&user=7`, 42);
  assert.ok(!body.includes('"ticketId":"42"'), "replay из буфера пропуск закрывает — журнал читать не нужно");
});

// Догон повторялся на КАЖДОМ новом потоке: HDE пересоздаёт iframe плагина при
// навигации, и агент получал заново все назначения за 600 сек — «после обновления
// страницы уведомления снова появляются» (жалоба 2026-09-08). Клиент теперь передаёт
// since — метку последнего события, которое человек уже видел.
test("events: since — догоняем только то, что новее переданной метки", async () => {
  const db = openDb(":memory:");
  logResult(db, { ticketId: "500", userId: "7", result: "assigned" }, 800); // уже видел
  logResult(db, { ticketId: "600", userId: "7", result: "assigned" }, 950); // пропустил
  const body = await readSseBody(makeAppN(db), `/events?key=${NOTIFY_SECRET}&user=7&since=900`);
  assert.ok(!body.includes('"ticketId":"500"'), "виденное не показываем второй раз");
  assert.ok(body.includes('"ticketId":"600"'), "пропущенное за время обрыва — показываем");
});

test("events: событие ровно с меткой since считается уже виденным", async () => {
  const db = openDb(":memory:");
  logResult(db, { ticketId: "700", userId: "7", result: "assigned" }, 950);
  const body = await readSseBody(makeAppN(db), `/events?key=${NOTIFY_SECRET}&user=7&since=950`);
  assert.ok(!body.includes('"ticketId":"700"'), "since — граница включительно, иначе последнее событие дублируется на каждом реконнекте");
});

test("events: since глубже окна догона не вытаскивает старую историю", async () => {
  const db = openDb(":memory:");
  logResult(db, { ticketId: "800", userId: "7", result: "assigned" }, 300); // вне окна (now=1000, окно 600)
  logResult(db, { ticketId: "900", userId: "7", result: "assigned" }, 500); // в окне
  const body = await readSseBody(makeAppN(db), `/events?key=${NOTIFY_SECRET}&user=7&since=1`);
  assert.ok(!body.includes('"ticketId":"800"'), "окно догона остаётся потолком: агент не получает вчерашние заявки");
  assert.ok(body.includes('"ticketId":"900"'));
});

test("events: догнанные события помечены catchup, живые — нет", async () => {
  const db = openDb(":memory:");
  logResult(db, { ticketId: "111", userId: "7", result: "assigned" }, 950);
  const body = await readSseBody(makeAppN(db), `/events?key=${NOTIFY_SECRET}&user=7`);
  assert.ok(body.includes('"catchup":true'), "клиенту нужен признак, чтобы свернуть пачку в один тост и не звенеть на каждую");
});

// Догон не должен возвращать то, что уже мусор. Заявку могли удалить (события удаления
// среди 23 событий диспетчера нет, стоп-вебхук по ней не придёт никогда) или закрыть
// молча — отсчёт в обоих случаях остаётся непогашенным. Живой случай 2026-09-11: ложный
// «истёк» по #202750 висел час. Клиент такие узлы снимает сам, но при реконнекте бекенд
// присылал их заново — и через пару секунд тост возвращался. Окно то же, что у клиента.
test("events: давно просроченный алярм pre-SLA в догон не попадает", async () => {
  const db = openDb(":memory:");
  const nowTs = 1_700_000_000;
  slaAlertInsert(db, { ticketId: "10", userId: "7", title: "свежий", firedTs: nowTs - 200, deadlineTs: nowTs - 20 });
  slaAlertInsert(db, { ticketId: "11", userId: "7", title: "давний", firedTs: nowTs - 5000, deadlineTs: nowTs - 4000 });
  const body = await readSseBody(makeAppN(db, { now: () => nowTs }), `/events?key=${NOTIFY_SECRET}&user=7`);
  assert.ok(body.includes('"ticketId":"10"'), "только что просроченный отдаётся: SLA после нуля горит сильнее");
  assert.ok(!body.includes('"ticketId":"11"'), "просроченный сверх окна — мусор, а не предупреждение");
});

test("events: при подключении отдаются живые алярмы pre-SLA", async () => {
  const db = openDb(":memory:");
  slaAlertInsert(db, { ticketId: "42", userId: "7", title: "Тема", firedTs: 950, deadlineTs: 1130 });
  const body = await readSseBody(makeAppN(db), `/events?key=${NOTIFY_SECRET}&user=7`);
  assert.ok(body.includes("event: pre_sla"), "именованное событие");
  assert.ok(body.includes('"deadlineTs":1130'));
  assert.ok(body.includes('"catchup":true'));
});

// Отсчёт висит до ответа или до крестика, а значит переживает и перезагрузку страницы:
// истёкший, но непогашенный алярм при подключении отдаётся заново. Погашенный — нет,
// по нему уже ответили.
test("events: просроченный алярм в догон идёт, погашенный — нет", async () => {
  const db = openDb(":memory:");
  slaAlertInsert(db, { ticketId: "1", userId: "7", title: "", firedTs: 700, deadlineTs: 880 }); // дедлайн прошёл
  slaAlertInsert(db, { ticketId: "2", userId: "7", title: "", firedTs: 950, deadlineTs: 1130 });
  slaAlertClear(db, "2", 990);                                                                  // погашен
  const body = await readSseBody(makeAppN(db), `/events?key=${NOTIFY_SECRET}&user=7`);
  assert.ok(body.includes('"ticketId":"1"'), "непогашенный отсчёт восстанавливается и после нуля");
  assert.ok(!body.includes('"ticketId":"2"'), "погашенный не возвращается");
});

// Идентификатор вкладки решает, чей поток вытеснять: без него вытеснение шло по агенту
// и при четвёртой вкладке превращалось в карусель (19.09.2026, 310 подключений за 5 мин).
test("events: идентификатор вкладки доезжает до подписки", async () => {
  const db = openDb(":memory:");
  const notifier = stubNotifier();
  await readSseBody(makeAppN(db, { notifier }), `/events?key=${NOTIFY_SECRET}&user=7&tab=abc-123`);
  assert.equal(notifier.subs[0].tabId, "abc-123");
});

test("events: идентификатор вкладки чистится от лишних символов и длины", async () => {
  const db = openDb(":memory:");
  const notifier = stubNotifier();
  const dirty = encodeURIComponent("<x>&'\"" + "y".repeat(80));
  await readSseBody(makeAppN(db, { notifier }), `/events?key=${NOTIFY_SECRET}&user=7&tab=${dirty}`);
  assert.equal(notifier.subs[0].tabId, "x" + "y".repeat(63));
});

// Список горящих — единственный ответ на вопрос «что уже снято». Без него снятие висело
// на доставке одного pre_sla_clear, а тост отсчёта по времени не гаснет: потерянный
// фрейм оставлял на экране вечное «SLA истёк» (заявка 204803, 19.09.2026).
test("events: при подключении отдаётся список горящих отсчётов", async () => {
  const db = openDb(":memory:");
  slaAlertInsert(db, { ticketId: "1", userId: "7", title: "", firedTs: 950, deadlineTs: 1130 });
  slaAlertInsert(db, { ticketId: "2", userId: "7", title: "", firedTs: 950, deadlineTs: 1130 });
  slaAlertClear(db, "2", 990);
  const body = await readSseBody(makeAppN(db), `/events?key=${NOTIFY_SECRET}&user=7`);
  assert.ok(body.includes("event: pre_sla_sync"), "именованное событие сверки");
  assert.ok(body.includes('"ticketIds":["1"]'), "в списке только непогашенный");
});

// Пустой список — самый частый случай: гасить нечего, значит на экране не должно остаться
// ничего. Молчание тут читалось бы клиентом как «сверки не было», и узел остался бы висеть.
test("events: список горящих отдаётся и когда он пуст", async () => {
  const db = openDb(":memory:");
  const body = await readSseBody(makeAppN(db), `/events?key=${NOTIFY_SECRET}&user=7`);
  assert.ok(body.includes('event: pre_sla_sync\ndata: {"ticketIds":[]}'), "пустая сверка уходит");
});

// Сверка идёт ПОСЛЕ replay буфера, и это существенно: буфер отдаёт pre_sla, не зная,
// погашен ли алярм, — то есть сам же воскрешает снятый отсчёт.
test("events: сверка идёт после replay буфера", async () => {
  const db = openDb(":memory:");
  const notifier = stubNotifier();
  notifier.subscribe = (res) => { res.write("event: pre_sla\ndata: {\"ticketId\":\"9\"}\n\n"); return () => {}; };
  const body = await readSseBody(makeAppN(db, { notifier }), `/events?key=${NOTIFY_SECRET}&user=7`);
  assert.ok(body.indexOf('"ticketId":"9"') < body.indexOf("pre_sla_sync"), "сначала replay, потом сверка");
});

// Граница считается от ДЕДЛАЙНА, а не от момента срабатывания: именно дедлайн отвечает
// на вопрос «это ещё предупреждение или уже мусор».
test("events: воскрешение считается от дедлайна, а не от fired_ts", async () => {
  const db = openDb(":memory:");
  const nowTs = 200000;
  // Сработал 31 минуту назад, но дедлайн — 28 минут назад: внутри окна, отдаём.
  slaAlertInsert(db, { ticketId: "1", userId: "7", title: "", firedTs: nowTs - 1860, deadlineTs: nowTs - 1680 });
  slaAlertInsert(db, { ticketId: "2", userId: "7", title: "", firedTs: nowTs - 3600, deadlineTs: nowTs - 3420 });
  const body = await readSseBody(makeAppN(db, { now: () => nowTs }), `/events?key=${NOTIFY_SECRET}&user=7`);
  assert.ok(body.includes('"ticketId":"1"'), "отбор в SQL по fired_ts берётся с запасом, режет дедлайн");
  assert.ok(!body.includes('"ticketId":"2"'), "часовой давности — уже не предупреждение");
});

// Живой отсчёт нужен агенту независимо от того, видел ли он его раньше: перезагрузил
// страницу — счётчик должен появиться снова. Поэтому since алярмы не отсекает.
test("events: since не отсекает живой алярм, в отличие от назначений", async () => {
  const db = openDb(":memory:");
  logResult(db, { ticketId: "5", userId: "7", result: "assigned" }, 950);
  slaAlertInsert(db, { ticketId: "42", userId: "7", title: "", firedTs: 950, deadlineTs: 1130 });
  const body = await readSseBody(makeAppN(db), `/events?key=${NOTIFY_SECRET}&user=7&since=990`);
  assert.ok(!body.includes('"ticketId":"5"'), "назначение агент уже видел");
  assert.ok(body.includes('"ticketId":"42"'), "а отсчёт всё ещё идёт");
});

// Главное требование задачи: живой pre-SLA алярм отдаётся независимо от Last-Event-ID,
// а не только когда сработал догон назначений. Буфер жив (currentId > lastEventId) —
// DB-догон назначений НЕ выполняется (см. "events: Last-Event-ID не превышает currentId
// (буфер жив) — DB-догон НЕ делается"), но алярм всё равно должен приехать: без этого
// теста перенос цикла pre_sla внутрь if(!lastEventId || bufferStale || gapBeyondBuffer)
// прошёл бы незамеченным.
test("events: буфер жив (Last-Event-ID есть) — DB-догон назначений не делается, а живой pre-SLA алярм приезжает всё равно", async () => {
  const db = openDb(":memory:");
  logResult(db, { ticketId: "42", userId: "7", result: "assigned" }, 900); // в окне, но буфер жив
  slaAlertInsert(db, { ticketId: "99", userId: "7", title: "", firedTs: 950, deadlineTs: 1130 });
  const notifier = stubNotifier({ currentId: () => 100 }); // буфер актуален, id клиента (42) не превышает его
  const body = await readSseBody(makeAppN(db, { notifier }), `/events?key=${NOTIFY_SECRET}&user=7`, 42);
  assert.ok(!body.includes('"ticketId":"42"'), "буфер жив — DB-догон назначений не должен срабатывать");
  assert.ok(body.includes("event: pre_sla"), "живой алярм отдаётся вне зависимости от Last-Event-ID");
  assert.ok(body.includes('"deadlineTs":1130'));
});

test("panel/state: preSlaLastDay считает выстрелы и снятия за сутки", async () => {
  const db = openDb(":memory:");
  slaAlertInsert(db, { ticketId: "1", userId: "7", title: "", firedTs: 950, deadlineTs: 1130 });
  slaAlertInsert(db, { ticketId: "2", userId: "7", title: "", firedTs: 960, deadlineTs: 1140 });
  slaAlertClear(db, "1", 970);
  const r = await request(makeApp(db)).get("/panel/state").set("X-Plugin-Secret", SECRET).expect(200);
  assert.deepEqual(r.body.problems.preSlaLastDay, { fired: 2, cleared: 1 });
});

// Число живых SSE-подписчиков: «уведомления не приходят» не имело ни одного признака
// в панели — 0 подключений при работающей раздаче выглядел как здоровая система.
test("panel/state: problems.sseSubscribers — число живых SSE-подписчиков", async () => {
  const db = openDb(":memory:");
  const notifier = stubNotifier({ size: () => 3 });
  const res = await request(makeAppN(db, { notifier })).get("/panel/state").set("X-Plugin-Secret", SECRET).expect(200);
  assert.equal(res.body.problems.sseSubscribers, 3);
});

test("panel/state: без notifier problems.sseSubscribers = 0, а не падение", async () => {
  const db = openDb(":memory:");
  const res = await request(makeApp(db)).get("/panel/state").set("X-Plugin-Secret", SECRET).expect(200);
  assert.equal(res.body.problems.sseSubscribers, 0);
});

test("panel/state: содержит distribution из engine", async () => {
  const db = openDb(":memory:");
  const res = await request(makeApp(db)).get("/panel/state").set("X-Plugin-Secret", SECRET).expect(200);
  assert.deepEqual(res.body.distribution, [{ id: "1", name: "Анна", assignedToday: 2, shift: "on_shift" }]);
});

test("вебхук передаёт метки в engine.submit", async () => {
  const db = openDb(":memory:");
  const calls = [];
  await request(makeApp(db, engineCapturing(calls))).post(`/webhook?key=${SECRET}`)
    .send({ ticket_id: "10", channel: "tg", kind: "call" }).expect(200);
  assert.deepEqual(calls, [["10", { channel: "tg", kind: "call", via: "" }]]);
});

// Пустой график на следующий месяц должен быть виден ЗАРАНЕЕ: 1-го числа в 00:00
// пустой табель молча раскрывает окно раздачи в 24/7 и делает кандидатом любого,
// кто просто не закрыл браузер. Порог 25-е — как у ночного импорта.
test("problems: с 25-го числа виден пустой следующий месяц", async () => {
  const db = openDb(":memory:");
  const t25 = Math.floor(Date.UTC(2026, 8, 25, 9, 0, 0) / 1000);  // 25.09.2026 12:00 МСК
  const t24 = Math.floor(Date.UTC(2026, 8, 24, 9, 0, 0) / 1000);  // 24.09.2026 12:00 МСК
  const app25 = createApp({ db, engine: stubEngine(), hde: stubHde(), secret: SECRET, hdeOrigin: "https://acc.example", now: () => t25 });
  const app24 = createApp({ db, engine: stubEngine(), hde: stubHde(), secret: SECRET, hdeOrigin: "https://acc.example", now: () => t24 });
  let r = await request(app25).get("/panel/state").set("X-Plugin-Secret", SECRET).expect(200);
  assert.equal(r.body.problems.scheduleNextMonthMissing, true);
  r = await request(app24).get("/panel/state").set("X-Plugin-Secret", SECRET).expect(200);
  assert.equal(r.body.problems.scheduleNextMonthMissing, false, "до 25-го не алярмим");

  replaceShiftsMonth(db, "2026-10", [{ userId: "1", date: "2026-10-01", type: "shift", start: "09:00", end: "18:00" }]);
  r = await request(app25).get("/panel/state").set("X-Plugin-Secret", SECRET).expect(200);
  assert.equal(r.body.problems.scheduleNextMonthMissing, false, "график заведён — алярм снят");
});

// Отказ внешнего ИИ-звена (n8n) невидим напрямую: ни метрик, ни health, учётка HDE
// общая с плагином. Судить можно только по нашему потоку — сколько вебхуков пришло
// за час и какая доля раздач доехала страховкой.
test("/panel/state отдаёт поток вебхуков и долю страховки", async () => {
  const db = openDb(":memory:");
  logResult(db, { ticketId: "1", result: "assigned" }, 900);
  logResult(db, { ticketId: "2", result: "assigned", via: "fallback" }, 950);
  logResult(db, { ticketId: "3", result: "assigned", via: "fallback" }, 1000 - 90000); // сутки назад
  const r = await request(makeApp(db)).get("/panel/state").set("X-Plugin-Secret", SECRET).expect(200);
  assert.deepEqual(r.body.problems.assignedLastDay, { total: 2, fallback: 1 });
  assert.equal(typeof r.body.problems.webhooksLastHour, "number");
});

// via — метка страховочного правила диспетчера («заявку 10 минут никто не взял»).
// Единственное валидное значение "fallback"; всё прочее → "" по тому же принципу,
// что у kind: кривая метка не должна стоить заявки.
test("вебхук передаёт метку страховки via=fallback", async () => {
  const db = openDb(":memory:");
  const calls = [];
  const app = makeApp(db, engineCapturing(calls));
  await request(app).post(`/webhook?key=${SECRET}`).send({ ticket_id: "10", channel: "other", via: "fallback" }).expect(200);
  await request(app).post(`/webhook?key=${SECRET}`).send({ ticket_id: "11", via: "FALLBACK!" }).expect(200);
  assert.deepEqual(calls.map((c) => c[1].via), ["fallback", ""]);
  assert.equal(recentErrors(db, 10).filter((e) => /метка via/.test(e.message)).length, 1);
});

// Незнакомый kind должен давать "", а не "chat": непустой kind движок трактует как
// кнопочный повод и в дефолтном режиме not_ok_all отбрасывает вебхук молча — то есть
// опечатка в правиле «Не ОК» стоила бы заявки. "" безопасно в обоих режимах.
test("вебхук нормализует кривые метки, а не отбивает заявку", async () => {
  const db = openDb(":memory:");
  const calls = [];
  await request(makeApp(db, engineCapturing(calls))).post(`/webhook?key=${SECRET}`)
    .send({ ticket_id: "10", channel: "ЖУТЬ!!", kind: "voice" }).expect(200);
  assert.deepEqual(calls, [["10", { channel: "", kind: "", via: "" }]]);
  assert.equal(recentErrors(db, 10).length, 2); // обе кривые метки попали в «Проблемы»
});

test("незнакомый kind не превращает повод «Не ОК» в кнопочный", async () => {
  const db = openDb(":memory:");
  const calls = [];
  const app = makeApp(db, engineCapturing(calls));
  // "chat" сделал бы этот вебхук кнопочным поводом, и в дефолтном not_ok_all
  // движок отбросил бы его молча — заявка потерялась бы из-за опечатки в правиле.
  await request(app).post(`/webhook?key=${SECRET}`).send({ ticket_id: "10", kind: "Call" }).expect(200);
  await request(app).post(`/webhook?key=${SECRET}`).send({ ticket_id: "11", kind: "voice" }).expect(200);
  assert.deepEqual(calls.map((c) => c[1].kind), ["", ""]);
});

// Реалистичный триггер: правило шлёт "channel":"Telegram" с большой буквы — метка
// не проходит CHANNEL_RE на КАЖДОМ сообщении клиента. Без троттла одно сообщение
// заняло бы все 10 слотов recentErrors и вытеснило бы из «Проблем» всё остальное.
test("поток вебхуков с одной и той же кривой меткой не затапливает «Проблемы»", async () => {
  const db = openDb(":memory:");
  const app = makeApp(db, engineCapturing([]));
  for (let i = 0; i < 5; i++) {
    await request(app).post(`/webhook?key=${SECRET}`).send({ ticket_id: String(10 + i), channel: "Telegram" }).expect(200);
  }
  await request(app).post(`/webhook?key=${SECRET}`).send({ ticket_id: "99", kind: "voice" }).expect(200);
  const msgs = recentErrors(db, 10).map((er) => er.message);
  assert.equal(msgs.filter((m) => m.includes("Telegram")).length, 1); // повтор задросселирован
  assert.equal(msgs.filter((m) => m.includes("voice")).length, 1);    // другая ошибка видна
});

test("границы CHANNEL_RE: 16 символов валидно, 17 — нет, верхний регистр — нет", async () => {
  const db = openDb(":memory:");
  const calls = [];
  const app = makeApp(db, engineCapturing(calls));
  const ok16 = "abcdefghij012345";       // ровно 16 — валидно
  const bad17 = ok16 + "6";              // 17 — за границей
  await request(app).post(`/webhook?key=${SECRET}`).send({ ticket_id: "10", channel: ok16 }).expect(200);
  await request(app).post(`/webhook?key=${SECRET}`).send({ ticket_id: "11", channel: bad17 }).expect(200);
  await request(app).post(`/webhook?key=${SECRET}`).send({ ticket_id: "12", channel: "Telegram" }).expect(200);
  assert.deepEqual(calls.map((c) => c[1].channel), [ok16, "", ""]);
  // Обе невалидные метки видны админу в «Проблемах», заявки при этом приняты.
  assert.equal(recentErrors(db, 10).filter((er) => er.kind === "webhook").length, 2);
});

test("вебхук без меток работает как раньше", async () => {
  const db = openDb(":memory:");
  const calls = [];
  await request(makeApp(db, engineCapturing(calls))).post(`/webhook?key=${SECRET}`)
    .send({ ticket_id: "10" }).expect(200);
  assert.deepEqual(calls, [["10", { channel: "", kind: "", via: "" }]]);
  assert.equal(recentErrors(db, 10).length, 0);
});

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

test("preview: сотрудник полностью пропал из импорта (переименование в шапке) — guard.ok=false с id", async () => {
  const db = openDb(":memory:");
  configure(db);
  // Текущий месяц: 65 и 77 (останутся в импорте) + 99 — «старый» сотрудник, чьих
  // ячеек в CSV_JULY нет вовсе (представляет переименование в шапке листа). Removed
  // от него — 2 из currentCount=4: половину не пробивает (2 > 2 ложно), поэтому
  // старая проверка «массового удаления» его бы пропустила (C2).
  replaceShiftsMonth(db, "2026-07", [
    { userId: "65", date: "2026-07-01", type: "shift", start: "08:00", end: "20:00" },
    { userId: "77", date: "2026-07-01", type: "shift", start: "09:00", end: "18:00" },
    { userId: "99", date: "2026-07-03", type: "shift", start: "09:00", end: "18:00" },
    { userId: "99", date: "2026-07-04", type: "shift", start: "09:00", end: "18:00" },
  ]);
  const r = await request(makeAppS(db, stubSheets())).post("/panel/schedule/import/preview")
    .set("X-Plugin-Secret", SECRET).send({ month: "2026-07" }).expect(200);
  assert.equal(r.body.guard.ok, false);
  assert.match(r.body.guard.reason, /99/);
  assert.match(r.body.guard.reason, /переименование|шапк/);
  // диагностика по-прежнему считается — админ видит происходящее, а не просто отказ
  assert.equal(r.body.count, 3);
  assert.equal(r.body.diff.removed, 2);
});

test("preview: дубль колонок на одного сотрудника — guard.ok=false, разбор не падает", async () => {
  const db = openDb(":memory:");
  setSetting(db, "sheet_id", SHEET_ID);
  // Опечатка в маппинге: оба имени шапки указывают на один id — неотличимо от
  // дублирующейся фамилии в самой шапке (I6).
  setSetting(db, "sheet_name_map", JSON.stringify({ "Бурденюк А.": "65", "Пискунов А.": "65" }));
  const r = await request(makeAppS(db, stubSheets())).post("/panel/schedule/import/preview")
    .set("X-Plugin-Secret", SECRET).send({ month: "2026-07" }).expect(200);
  assert.equal(r.body.guard.ok, false);
  assert.match(r.body.guard.reason, /дубл/);
  assert.equal(r.body.duplicates.length, 1);
  assert.equal(r.body.duplicates[0].userId, "65");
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

test("run: sheet_id не задан (неконфигурированная установка) — тихий skip, ни ошибок, ни sheet_last_sync", async () => {
  // sheet_sync_enabled=1 по умолчанию — без этой развилки свежая установка каждую
  // ночь писала бы «sheet_id не задан» в errors, забивая троттл-окно recentErrors
  // одним и тем же сообщением (I4).
  const db = openDb(":memory:");
  const sheets = stubSheets();
  const r = await request(makeAppTs(db, sheets, TS_JULY_10)).post("/panel/schedule/import/run")
    .set("X-Plugin-Secret", SECRET).send({}).expect(200);
  assert.equal(r.body.skipped, "unconfigured");
  assert.equal(sheets.calls.length, 0);
  assert.equal(recentErrors(db, 10).length, 0);
  assert.equal(getSetting(db, "sheet_last_sync", "null"), "null");
});

test("preview: сбой записи в errors внутри catch не роняет обработчик (двойной сбой, m11)", async () => {
  const db = openDb(":memory:");
  configure(db);
  // HTML вместо CSV заставляет preview бросить и попасть в catch, где обработчик
  // пытается записать причину в errors через logErrorThrottled — а этот самый
  // INSERT мы и ломаем, имитируя SQLITE_FULL/повреждённую таблицу errors.
  const poisoned = new Proxy(db, {
    get(target, prop) {
      if (prop === "prepare") {
        return (sql) => {
          if (sql.includes("INSERT INTO errors")) return { run: () => { throw new Error("errors table insane"); } };
          return target.prepare(sql);
        };
      }
      const v = target[prop];
      return typeof v === "function" ? v.bind(target) : v;
    },
  });
  const sheets = { listTabs: async () => [{ name: "Расписание Июль 2026", gid: "1" }],
                   fetchCsv: async () => { throw new Error("вместо CSV пришёл text/html — таблица недоступна анонимно?"); } };
  const app = createApp({ db: poisoned, engine: stubEngine(), hde: stubHde(), sheets, secret: SECRET, hdeOrigin: "https://acc.example", now: () => 1000 });
  const r = await request(app).post("/panel/schedule/import/preview")
    .set("X-Plugin-Secret", SECRET).send({ month: "2026-07" }).expect(502);
  assert.match(r.body.error, /CSV/);
});

test("run: сбой финальной записи sheet_last_sync не роняет процесс, отвечает 502 (m11)", async () => {
  const db = openDb(":memory:");
  configure(db); // пишет sheet_id/sheet_name_map ДО подмены db — этим записям ничего не грозит
  const poisoned = new Proxy(db, {
    get(target, prop) {
      if (prop === "prepare") {
        return (sql) => {
          if (sql.startsWith("INSERT INTO settings")) return { run: () => { throw new Error("диск полон"); } };
          return target.prepare(sql);
        };
      }
      const v = target[prop];
      return typeof v === "function" ? v.bind(target) : v;
    },
  });
  const app = createApp({ db: poisoned, engine: stubEngine(), hde: stubHde(), sheets: stubSheets(), secret: SECRET, hdeOrigin: "https://acc.example", now: () => TS_JULY_10 });
  const r = await request(app).post("/panel/schedule/import/run")
    .set("X-Plugin-Secret", SECRET).send({}).expect(502);
  assert.match(r.body.error, /диск полон/);
  // Импорт ячеек (INSERT INTO shifts) успел выполниться до того, как упала запись
  // метки прогона — это не бага, просто последняя строчка обработчика сломана.
  assert.equal(getShiftsMonth(db, "2026-07").length, 3);
  assert.equal(getSetting(db, "sheet_last_sync", "null"), "null");
});

test("panel/schedule: тело больше дефолтных 100 КБ express проходит (лимит поднят до 1mb, m7)", async () => {
  const db = openDb(":memory:");
  const app = makeApp(db);
  // 31 день × 100 «сотрудников» — заведомо больше 100 КБ (дефолт express), заведомо
  // меньше 1 МБ (новый лимит). Реалистичная причина роста — штат ближе к ~22+.
  const shifts = [];
  for (let d = 1; d <= 31; d++) {
    for (let u = 1; u <= 100; u++) {
      shifts.push({ userId: String(u), date: `2026-07-${String(d).padStart(2, "0")}`, type: "shift", start: "09:00", end: "18:00" });
    }
  }
  const body = { month: "2026-07", shifts: JSON.stringify(shifts) };
  const size = Buffer.byteLength(JSON.stringify(body));
  assert.ok(size > 100 * 1024 && size < 1024 * 1024, `фикстура должна быть между 100КБ и 1МБ, была ${size}`);
  const r = await request(app).post("/panel/schedule").set("X-Plugin-Secret", SECRET).send(body).expect(200);
  assert.equal(r.body.count, shifts.length);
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

// ——— Кто что менял (settings_audit). Инцидент 2026-09-24: раздачу выключили на ночь,
// автора не знал никто, утром её «чинили» настройками HDE и сломали второй раз.

function engineSkips(skips = 0) {
  const calls = { reset: 0 };
  return { calls, engine: { ...stubEngine(), disabledSkips: () => skips, resetDisabledSkips: () => { calls.reset++; } } };
}

test("audit: выключение раздачи пишется с автором из заголовка и именем из базы", async () => {
  const db = openDb(":memory:");
  setSetting(db, "exclude_users", JSON.stringify([{ id: "65", name: "Игорь Пискунов" }]));
  await request(makeApp(db)).patch("/panel/settings")
    .set("X-Plugin-Secret", SECRET).set("X-Actor-Id", "65").send({ enabled: "false" }).expect(200);
  const rows = recentAudit(db, 10);
  assert.equal(rows.length, 1);
  assert.deepEqual(
    { ts: rows[0].ts, actor_id: rows[0].actor_id, actor_name: rows[0].actor_name, action: rows[0].action, detail: rows[0].detail },
    { ts: 1000, actor_id: "65", actor_name: "Игорь Пискунов", action: "settings", detail: "Раздача: вкл → выкл" },
  );
});

test("audit: без заголовка или с мусором в нём — автор пустой (не из панели)", async () => {
  const db = openDb(":memory:");
  await request(makeApp(db)).patch("/panel/settings").set("X-Plugin-Secret", SECRET).send({ algorithm: "fair_daily" }).expect(200);
  await request(makeApp(db)).patch("/panel/settings")
    .set("X-Plugin-Secret", SECRET).set("X-Actor-Id", "65; DROP").send({ algorithm: "least_loaded" }).expect(200);
  assert.deepEqual(recentAudit(db, 10).map((r) => [r.actor_id, r.detail]), [
    ["", "Алгоритм: поровну за день → кому меньше в работе"],
    ["", "Алгоритм: поровну со смены → поровну за день"],
  ]);
});

test("audit: сохранение без фактических изменений запись не плодит", async () => {
  const db = openDb(":memory:");
  await request(makeApp(db)).patch("/panel/settings")
    .set("X-Plugin-Secret", SECRET).set("X-Actor-Id", "65").send({ enabled: "true", max_in_work: "0" }).expect(200);
  assert.equal(recentAudit(db, 10).length, 0);
});

test("audit: списки показываются именами — кого добавили и кого убрали", async () => {
  const db = openDb(":memory:");
  setSetting(db, "exclude_users", JSON.stringify([{ id: "1", name: "Анна" }]));
  await request(makeApp(db)).patch("/panel/settings").set("X-Plugin-Secret", SECRET).set("X-Actor-Id", "65")
    .send({ exclude_users: [{ id: "2", name: "Борис" }] }).expect(200);
  assert.equal(recentAudit(db, 1)[0].detail, "Не в раздаче: +Борис, −Анна");
});

test("audit: смена enabled видна в /panel/state вместе с числом пропущенных заявок", async () => {
  const db = openDb(":memory:");
  touchOperator(db, "37089", "Евгений Никитенко", 1);
  const { calls, engine } = engineSkips(12);
  const app = makeApp(db, engine);
  await request(app).patch("/panel/settings")
    .set("X-Plugin-Secret", SECRET).set("X-Actor-Id", "37089").send({ enabled: false }).expect(200);
  assert.equal(calls.reset, 1); // счёт пропущенных начинается с момента выключения
  const r = await request(app).get("/panel/state").set("X-Plugin-Secret", SECRET).expect(200);
  assert.deepEqual(r.body.problems.enabledChange, { ts: 1000, actorId: "37089", actorName: "Евгений Никитенко", on: false });
  assert.equal(r.body.problems.skippedWhileDisabled, 12);
});

test("audit: смена другой настройки счёт пропущенных не сбрасывает", async () => {
  const db = openDb(":memory:");
  const { calls, engine } = engineSkips(3);
  await request(makeApp(db, engine)).patch("/panel/settings").set("X-Plugin-Secret", SECRET).send({ algorithm: "fair_daily" }).expect(200);
  assert.equal(calls.reset, 0);
});

test("audit: сохранение табеля пишет месяц и разницу, пустое сохранение — нет", async () => {
  const db = openDb(":memory:");
  const app = makeApp(db);
  const shifts = [{ userId: "65", date: "2026-09-01", type: "shift", start: "09:00", end: "18:00" }];
  await request(app).post("/panel/schedule").set("X-Plugin-Secret", SECRET).set("X-Actor-Id", "65")
    .send({ month: "2026-09", shifts }).expect(200);
  await request(app).post("/panel/schedule").set("X-Plugin-Secret", SECRET).set("X-Actor-Id", "65")
    .send({ month: "2026-09", shifts }).expect(200);
  assert.deepEqual(recentAudit(db, 10).map((r) => [r.action, r.detail]), [["schedule_save", "2026-09: +1 ~0 −0"]]);
});

test("audit: применение импорта и ночной импорт пишутся разными действиями", async () => {
  const db = openDb(":memory:");
  configure(db);
  const shifts = [{ userId: "65", date: "2026-07-01", type: "shift", start: "09:00", end: "18:00" }];
  await request(makeAppS(db, stubSheets())).post("/panel/schedule/import/apply")
    .set("X-Plugin-Secret", SECRET).set("X-Actor-Id", "65").send({ month: "2026-07", shifts }).expect(200);
  await request(makeAppTs(db, stubSheets(), TS_JULY_10)).post("/panel/schedule/import/run")
    .set("X-Plugin-Secret", SECRET).send({}).expect(200);
  assert.deepEqual(recentAudit(db, 10).map((r) => [r.action, r.actor_id, r.detail]), [
    ["schedule_import_auto", "", "2026-07: +2 ~1 −0"],
    ["schedule_import", "65", "2026-07: +1 ~0 −0"],
  ]);
});

test("audit: GET /panel/audit отдаёт записи свежими сверху и требует секрет", async () => {
  const db = openDb(":memory:");
  logAudit(db, { actorId: "1", action: "settings", detail: "первая" }, 10);
  logAudit(db, { actorId: "2", action: "settings", detail: "вторая" }, 20);
  const app = makeApp(db);
  await request(app).get("/panel/audit").expect(401);
  const r = await request(app).get("/panel/audit").set("X-Plugin-Secret", SECRET).expect(200);
  assert.deepEqual(r.body.rows.map((x) => x.detail), ["вторая", "первая"]);
});

test("audit: каждое изменение уходит строкой в stdout", async () => {
  const db = openDb(":memory:");
  const lines = [];
  const app = createApp({ db, engine: stubEngine(), hde: stubHde(), secret: SECRET, hdeOrigin: "https://acc.example", now: () => 1000, logLine: (m) => lines.push(m) });
  await request(app).patch("/panel/settings").set("X-Plugin-Secret", SECRET).set("X-Actor-Id", "65").send({ enabled: "0" }).expect(200);
  assert.deepEqual(lines, ["audit settings от 65: Раздача: вкл → выкл"]);
});
