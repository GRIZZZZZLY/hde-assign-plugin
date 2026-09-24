import { test } from "node:test";
import assert from "node:assert/strict";
import { openDb, setSetting, getSetting, queueList, queuePush, queueRemove, recentResults, recentErrors, pendingTasks, addTask, lastAssignedMap, inQueue, logResult, logError, touchOperator, replaceShiftsMonth, getShiftsMonth, logAudit, recentAudit } from "../src/db.js";
import { createEngine } from "../src/engine.js";
import { createNotifier } from "../src/notify.js";

// Мок hde: программируемые ответы, счётчик вызовов.
function mockHde({ ticketOwner = null, staff = [], counts = {}, assignError = null, title = undefined,
                   ticketStatus = null, closedStatuses = [] } = {}) {
  const calls = { getTicket: 0, listSupportStaff: 0, countInWork: 0, assignTicket: [], bumpInWork: [] };
  const closed = new Set(closedStatuses.map(String));
  return {
    calls,
    // statusId — как у настоящего parseTicket; isClosedStatus зеркалит hde.js.
    isClosedStatus(id) { return id != null && closed.has(String(id)); },
    async getTicket(id) { calls.getTicket++; return { id: String(id), ownerId: typeof ticketOwner === "function" ? ticketOwner(id) : ticketOwner, title, statusId: ticketStatus }; },
    async listSupportStaff() { calls.listSupportStaff++; return staff; },
    async countInWork() { calls.countInWork++; return counts; },
    bumpInWork(uid) { calls.bumpInWork.push(String(uid)); },
    async assignTicket(tid, uid) {
      // status задаётся не всегда: у настоящего hde.js он есть только у code='http',
      // и от него зависит, считать ошибку временной (5xx) или твёрдой (4xx).
      if (assignError) { const e = new Error(assignError.msg); e.code = assignError.code; if (assignError.status) e.status = assignError.status; throw e; }
      calls.assignTicket.push([String(tid), String(uid)]);
    },
    snapshot() { return { counters: {}, minuteWindow: 0, dayCount: 0, cooldownUntil: 0, lastOkTs: 0, lastError: null, budget: { perMin: 30, perDay: 1000 } }; },
  };
}

const ONLINE = [{ id: "1", name: "Анна", online: true }, { id: "2", name: "Борис", online: true }];
function makeEngine(db, hde, extra = {}) {
  return createEngine({ db, hde, now: () => 1000, setTimeoutImpl: () => 0, clearTimeoutImpl: () => {}, ...extra });
}

test("submit: persist-first — задача в БД синхронно, до начала обработки", async () => {
  const db = openDb(":memory:");
  const e = makeEngine(db, mockHde({ staff: ONLINE }));
  e.submit("42");
  assert.equal(pendingTasks(db).length, 1); // записана до асинхронной обработки
  await e.idle();
  assert.equal(pendingTasks(db).length, 0); // после обработки закрыта
});

test("назначение: при равном счёте берётся самый давний и зовётся assignTicket", async () => {
  const db = openDb(":memory:");
  const hde = mockHde({ staff: ONLINE });
  const e = makeEngine(db, hde);
  e.submit("42");
  await e.idle();
  assert.deepEqual(hde.calls.assignTicket, [["42", "1"]]);
  const r = recentResults(db, 1)[0];
  assert.equal(r.result, "assigned");
  assert.equal(r.user_id, "1");
  assert.equal(lastAssignedMap(db)["1"], 1000);
});

test("least_loaded: берёт наименее нагруженного", async () => {
  const db = openDb(":memory:");
  setSetting(db, "algorithm", "least_loaded");
  const hde = mockHde({ staff: ONLINE, counts: { 1: 5, 2: 1 } });
  const e = makeEngine(db, hde);
  e.submit("42");
  await e.idle();
  assert.deepEqual(hde.calls.assignTicket, [["42", "2"]]);
  assert.equal(hde.calls.countInWork, 1);
});

test("после назначения зовётся hde.bumpInWork(picked) — кэш нагрузки видит +1", async () => {
  const db = openDb(":memory:");
  const hde = mockHde({ staff: ONLINE });
  const e = makeEngine(db, hde);
  e.submit("42");
  await e.idle();
  assert.deepEqual(hde.calls.bumpInWork, ["1"]); // тот же оператор, что и в assignTicket
});

test("skipped_has_owner: исполнитель уже стоит", async () => {
  const db = openDb(":memory:");
  const hde = mockHde({ ticketOwner: "9", staff: ONLINE });
  const e = makeEngine(db, hde);
  e.submit("42");
  await e.idle();
  assert.equal(hde.calls.assignTicket.length, 0);
  assert.equal(recentResults(db, 1)[0].result, "skipped_has_owner");
});

test("распределение выключено: HDE не дёргаем, в журнал не пишем", async () => {
  const db = openDb(":memory:");
  setSetting(db, "enabled", "0");
  const hde = mockHde({ staff: ONLINE });
  const e = makeEngine(db, hde);
  e.submit("42");
  await e.idle();
  assert.equal(hde.calls.getTicket, 0);
  assert.equal(recentResults(db, 1).length, 0);
});

test("enabled=0 главнее табеля: окно открыто (кандидат в смене сейчас), но выключено — HDE не дёргаем", async () => {
  const db = openDb(":memory:");
  setSetting(db, "enabled", "0");
  // now=1000 → 1970-01-01 03:16 МСК — «1» сейчас в смене 03:00–12:00, окно расписания открыто.
  replaceShiftsMonth(db, "1970-01", [
    { userId: "1", date: "1970-01-01", type: "shift", start: "03:00", end: "12:00" },
  ]);
  const hde = mockHde({ staff: ONLINE });
  const e = makeEngine(db, hde);
  assert.equal(e.inWindow(), true); // не табель гасит — именно enabled=0 должен пересилить
  e.submit("42");
  await e.idle();
  assert.equal(hde.calls.getTicket, 0);
  assert.equal(recentResults(db, 1).length, 0);
});

test("skipped_duplicate: повтор в дедуп-окне", async () => {
  const db = openDb(":memory:");
  const hde = mockHde({ staff: ONLINE });
  const e = makeEngine(db, hde);
  e.submit("42");
  await e.idle();
  e.submit("42");
  await e.idle();
  assert.equal(hde.calls.assignTicket.length, 1);
  assert.equal(recentResults(db, 1)[0].result, "skipped_duplicate");
});

test("никого в сети → queued", async () => {
  const db = openDb(":memory:");
  const hde = mockHde({ staff: [{ id: "1", name: "Анна", online: false }] });
  const e = makeEngine(db, hde);
  e.submit("42");
  await e.idle();
  assert.equal(recentResults(db, 1)[0].result, "queued");
  assert.ok(inQueue(db, "42"));
});

test("ошибка HDE при обработке → тикет в очередь, ошибка в журнале", async () => {
  const db = openDb(":memory:");
  const hde = mockHde({ staff: ONLINE, assignError: { code: "http", msg: "HTTP 500" } });
  const e = makeEngine(db, hde, { retries: 1 });
  e.submit("42");
  await e.idle();
  assert.ok(inQueue(db, "42"));
  assert.equal(recentResults(db, 1)[0].result, "queued");
});

test("очередь: батчинг — один listSupportStaff на проход, все тикеты назначаются", async () => {
  const db = openDb(":memory:");
  queuePush(db, "10", 900);
  queuePush(db, "11", 901);
  const hde = mockHde({ staff: ONLINE });
  const e = makeEngine(db, hde);
  await e.runQueueNow();
  assert.equal(hde.calls.listSupportStaff, 1);
  assert.equal(hde.calls.assignTicket.length, 2);
  // ротация внутри прохода: второй тикет — другому сотруднику
  assert.notEqual(hde.calls.assignTicket[0][1], hde.calls.assignTicket[1][1]);
  assert.equal(queueList(db).length, 0);
});

test("очередь: тикет взяли вручную за время ожидания → skipped_has_owner, из очереди убран", async () => {
  const db = openDb(":memory:");
  queuePush(db, "10", 900);
  const hde = mockHde({ ticketOwner: "9", staff: ONLINE });
  const e = makeEngine(db, hde);
  await e.runQueueNow();
  assert.equal(queueList(db).length, 0);
  assert.equal(hde.calls.assignTicket.length, 0);
});

test("очередь: attempts > 5 → failed, из очереди убран", async () => {
  const db = openDb(":memory:");
  queuePush(db, "10", 900);
  db.prepare("UPDATE queue SET attempts = 5 WHERE ticket_id = '10'").run();
  const hde = mockHde({ staff: ONLINE, assignError: { code: "http", msg: "HTTP 500" } });
  const e = makeEngine(db, hde, { retries: 1 });
  await e.runQueueNow();
  assert.equal(queueList(db).length, 0);
  const r = recentResults(db, 1)[0];
  assert.equal(r.result, "failed");
  assert.ok(r.reason.includes("HTTP 500"));
});

// Временный сбой — не вина заявки: бюджет, cooldown, сеть, таймаут и 5xx откроются сами.
// Пока attempts росли на них, недоступность HDE на час превращала заявку в failed силами
// нашей же самозащиты; потолок для таких заявок — queueTtlSec (24 ч), а не maxAttempts.
for (const err of [
  { code: "budget", msg: "превышен лимит 300/мин" },
  { code: "cooldown", msg: "429: пауза исходящих" },
  { code: "network", msg: "сеть: ECONNRESET" },
  { code: "timeout", msg: "таймаут 15000 мс" },
  { code: "http", status: 503, msg: "HTTP 503" },
]) {
  test(`очередь: временный сбой (${err.code}${err.status || ""}) не наращивает attempts и не даёт failed`, async () => {
    const db = openDb(":memory:");
    queuePush(db, "10", 900);
    const hde = mockHde({ staff: ONLINE, assignError: err });
    const e = makeEngine(db, hde, { retries: 1, maxAttempts: 1 });
    for (let i = 0; i < 3; i++) await e.runQueueNow();
    const items = queueList(db);
    assert.equal(items.length, 1, "элемент остался в очереди");
    assert.equal(items[0].attempts, 0, "attempts не растёт на временных сбоях");
    assert.equal(recentResults(db, 20).filter((r) => r.result === "failed").length, 0);
  });
}

test("очередь: 4xx — твёрдая ошибка, считается попыткой и выводит из очереди", async () => {
  const db = openDb(":memory:");
  queuePush(db, "10", 900);
  const hde = mockHde({ staff: ONLINE, assignError: { code: "http", status: 404, msg: "HTTP 404" } });
  const e = makeEngine(db, hde, { retries: 1, maxAttempts: 1 });
  await e.runQueueNow();
  assert.equal(queueList(db)[0].attempts, 1, "первая попытка учтена");
  await e.runQueueNow();
  assert.equal(queueList(db).length, 0, "после maxAttempts элемент снят");
  assert.equal(recentResults(db, 1)[0].result, "failed");
});

test("backoff: интервал удваивается до потолка, сбрасывается при назначении", async () => {
  const db = openDb(":memory:");
  queuePush(db, "10", 900);
  const offline = [{ id: "1", name: "Анна", online: false }];
  const hde = mockHde({ staff: offline });
  const e = makeEngine(db, hde, { baseIntervalMs: 120000, maxIntervalMs: 900000 });
  await e.runQueueNow();
  assert.equal(e.queueIntervalMs(), 240000);
  await e.runQueueNow();
  await e.runQueueNow();
  await e.runQueueNow();
  assert.equal(e.queueIntervalMs(), 900000); // потолок
  hde.listSupportStaff = async () => { hde.calls.listSupportStaff++; return ONLINE; };
  await e.runQueueNow();
  assert.equal(e.queueIntervalMs(), 120000); // сброс после успеха
});

test("backoff: очередь опустела — интервал сразу сбрасывается на базовый", async () => {
  const db = openDb(":memory:");
  queuePush(db, "10", 900);
  const offline = [{ id: "1", name: "Анна", online: false }];
  const hde = mockHde({ staff: offline });
  const e = makeEngine(db, hde, { baseIntervalMs: 120000, maxIntervalMs: 900000 });
  await e.runQueueNow();
  assert.equal(e.queueIntervalMs(), 240000);
  queueRemove(db, "10"); // тикет разобрали руками, очередь опустела
  await e.runQueueNow();
  assert.equal(e.queueIntervalMs(), 120000); // не ждём старый backoff для следующей эскалации
});

test("kill-switch: enabled=0 гасит разбор очереди — HDE не дёргаем, очередь не трогаем", async () => {
  const db = openDb(":memory:");
  queuePush(db, "10", 900);
  queuePush(db, "11", 901);
  setSetting(db, "enabled", "0");
  const hde = mockHde({ staff: ONLINE });
  const e = makeEngine(db, hde);
  await e.runQueueNow();
  assert.equal(hde.calls.listSupportStaff, 0);
  assert.equal(queueList(db).length, 2);
});

test("recover: pending-задачи обрабатываются после «рестарта»", async () => {
  const db = openDb(":memory:");
  addTask(db, "42", 900); // осталась с прошлой жизни процесса
  const hde = mockHde({ staff: ONLINE });
  const e = makeEngine(db, hde);
  e.recover();
  await e.idle();
  assert.equal(pendingTasks(db).length, 0);
  assert.equal(recentResults(db, 1)[0].result, "assigned");
});

test("сериализация: вебхук ждёт конца прохода очереди — нет гонки за кандидата", async () => {
  const db = openDb(":memory:");
  queuePush(db, "10", 900);
  let release;
  const gate = new Promise((r) => { release = r; });
  const order = [];
  const hde = mockHde({ staff: ONLINE });
  const origAssign = hde.assignTicket.bind(hde);
  hde.assignTicket = async (tid, uid) => { order.push("assign:" + tid); await gate; return origAssign(tid, uid); };
  const e = makeEngine(db, hde);
  const queueRun = e.runQueueNow(); // проход очереди повисает внутри assignTicket("10")
  while (!order.length) await Promise.resolve(); // дождаться входа в assignTicket по микротаскам
  e.submit("42"); // вебхук приходит посреди прохода
  for (let i = 0; i < 25; i++) await Promise.resolve();
  assert.deepEqual(order, ["assign:10"]); // 42 не начал обрабатываться до конца прохода
  release();
  await queueRun;
  await e.idle();
  assert.deepEqual(order, ["assign:10", "assign:42"]);
});

test("лимит: перегруженный отфильтрован, Вариант 1 зовёт countInWork", async () => {
  const db = openDb(":memory:");
  setSetting(db, "max_in_work", "3");
  const hde = mockHde({ staff: ONLINE, counts: { 1: 3, 2: 1 } }); // Анна на лимите
  const e = makeEngine(db, hde);
  e.submit("42");
  await e.idle();
  assert.deepEqual(hde.calls.assignTicket, [["42", "2"]]);
  assert.equal(hde.calls.countInWork, 1);
});

test("лимит мягкий: все выше лимита → заявка уходит наименее загруженному, не в очередь", async () => {
  const db = openDb(":memory:");
  setSetting(db, "max_in_work", "2");
  const hde = mockHde({ staff: ONLINE, counts: { 1: 2, 2: 5 } });
  const e = makeEngine(db, hde);
  e.submit("42");
  await e.idle();
  assert.deepEqual(hde.calls.assignTicket, [["42", "1"]]); // у 1 меньше открытых, хотя оба выше порога
  const r = recentResults(db, 1)[0];
  assert.equal(r.result, "assigned");
  assert.ok(r.reason.includes("выше лимита")); // в журнале видно, что порог обошли
  assert.equal(queueList(db).length, 0);
});

test("лимит мягкий: обход порога игнорирует алгоритм и берёт наименее загруженного", async () => {
  const db = openDb(":memory:");
  setSetting(db, "algorithm", "fair_daily");
  setSetting(db, "fair_max_in_work", "2");
  // Вариант 3 без обхода отдал бы тикет любому (дневные счётчики равны нулю) —
  // при переполнении важнее не «чья очередь», а у кого меньше открытых заявок.
  const hde = mockHde({ staff: ONLINE, counts: { 1: 9, 2: 4 } });
  const e = makeEngine(db, hde);
  e.submit("42");
  await e.idle();
  assert.deepEqual(hde.calls.assignTicket, [["42", "2"]]);
});

test("лимит 0: Вариант 1 НЕ зовёт countInWork (число вызовов HDE не растёт)", async () => {
  const db = openDb(":memory:");
  const hde = mockHde({ staff: ONLINE });
  const e = makeEngine(db, hde);
  e.submit("42");
  await e.idle();
  assert.equal(hde.calls.countInWork, 0);
  assert.equal(hde.calls.assignTicket.length, 1);
});

test("лимит + least_loaded: фильтр до выбора", async () => {
  const db = openDb(":memory:");
  setSetting(db, "algorithm", "least_loaded");
  setSetting(db, "max_in_work", "2");
  const hde = mockHde({ staff: ONLINE, counts: { 1: 1, 2: 0 } });
  const e = makeEngine(db, hde);
  e.submit("42");
  await e.idle();
  assert.deepEqual(hde.calls.assignTicket, [["42", "2"]]); // 2 наименее нагружен и под лимитом
});

test("ретенция: чистка на recover удаляет старьё из обеих таблиц", () => {
  const db = openDb(":memory:");
  logResult(db, { ticketId: "old", result: "assigned" }, 800);
  logResult(db, { ticketId: "fresh", result: "assigned" }, 950);
  logError(db, "task", "старая", 800);
  logError(db, "task", "свежая", 960);
  const e = createEngine({
    db, hde: mockHde({ staff: ONLINE }), now: () => 1000,
    retentionSec: 100, cleanupThrottleSec: 50,
    setTimeoutImpl: () => 0, clearTimeoutImpl: () => {},
  });

  e.recover(); // cutoff = 1000 - 100 = 900

  assert.equal(recentResults(db, 10).length, 1);
  assert.equal(recentResults(db, 10)[0].ticket_id, "fresh");
  assert.equal(recentErrors(db, 10).length, 1);
  assert.equal(getSetting(db, "last_cleanup_ts", "0"), "1000");
});

test("ретенция: троттл — повторный триггер в окне не чистит, вне окна чистит", () => {
  const db = openDb(":memory:");
  let clock = 1000;
  const e = createEngine({
    db, hde: mockHde({ staff: ONLINE }), now: () => clock,
    retentionSec: 100, cleanupThrottleSec: 50,
    setTimeoutImpl: () => 0, clearTimeoutImpl: () => {},
  });

  e.recover();                       // clock=1000 → чистит, last_cleanup_ts=1000
  logResult(db, { ticketId: "x", result: "assigned" }, 800); // старое относительно будущих cutoff

  clock = 1030;                      // 1030-1000=30 < 50 → троттл
  e.recover();
  assert.equal(recentResults(db, 10).length, 1); // "x" ещё жив

  clock = 1060;                      // 1060-1000=60 ≥ 50 → чистит, cutoff=960 → 800 удалён
  e.recover();
  assert.equal(recentResults(db, 10).length, 0);
});

test("ретенция: maybePrune навешен на processTask, без вызовов HDE", async () => {
  const db = openDb(":memory:");
  setSetting(db, "enabled", "0");
  let clock = 1000;
  const hde = mockHde({ staff: ONLINE });
  const e = createEngine({
    db, hde, now: () => clock, retentionSec: 100, cleanupThrottleSec: 50,
    setTimeoutImpl: () => 0, clearTimeoutImpl: () => {},
  });
  e.recover();                                   // clock=1000 → чистка, last=1000
  logResult(db, { ticketId: "old", result: "assigned" }, 800);
  clock = 1200;                                  // вне окна троттла
  e.submit("42");
  await e.idle();
  assert.equal(recentResults(db, 10).length, 0); // 800 < 1200-100=1100 → удалён через processTask
  assert.equal(hde.calls.getTicket, 0);          // enabled=0 + чистка не зовут HDE
});

test("ретенция: maybePrune навешен на runQueue, пустая очередь без HDE", async () => {
  const db = openDb(":memory:");
  let clock = 1000;
  const hde = mockHde({ staff: ONLINE });
  const e = createEngine({
    db, hde, now: () => clock, retentionSec: 100, cleanupThrottleSec: 50,
    setTimeoutImpl: () => 0, clearTimeoutImpl: () => {},
  });
  e.recover();                                   // clock=1000 → last=1000
  logResult(db, { ticketId: "old", result: "assigned" }, 800);
  clock = 1200;
  await e.runQueueNow();
  assert.equal(recentResults(db, 10).length, 0); // удалён через runQueue
  assert.equal(hde.calls.getTicket, 0);          // пустая очередь + чистка не зовут HDE
});

test("fair_daily: раскладывает по дневному счётчику из журнала", async () => {
  const db = openDb(":memory:");
  setSetting(db, "algorithm", "fair_daily");
  // Анна уже получила 2 (ts=1000 = «сегодня» при now=1000), Борис — 0 → Борис
  logResult(db, { ticketId: "a", userId: "1", result: "assigned" }, 1000);
  logResult(db, { ticketId: "b", userId: "1", result: "assigned" }, 1000);
  const hde = mockHde({ staff: ONLINE });
  const e = makeEngine(db, hde); // now=1000, fair_window_sec=0 → календарный день
  e.submit("42");
  await e.idle();
  assert.deepEqual(hde.calls.assignTicket, [["42", "2"]]);
});

test("fair_daily: очередь — дневной счётчик учитывает назначения этого же прохода", async () => {
  const db = openDb(":memory:");
  setSetting(db, "algorithm", "fair_daily");
  setSetting(db, "fair_max_in_work", "0");   // без HDE-нагрузки
  setSetting(db, "fair_cooldown_sec", "0");  // кулдаун не мешает раскладке
  queuePush(db, "10", 900);
  queuePush(db, "11", 901);
  queuePush(db, "12", 902);
  const hde = mockHde({ staff: ONLINE }); // Анна(1), Борис(2), оба с 0 назначений
  const e = makeEngine(db, hde);
  await e.runQueueNow();
  // За один проход: 1-й → Анна (тай по id), 2-й должен увидеть Анну=1 → Борис,
  // 3-й → Анна=1,Борис=1 → снова Анна. Раскладка 2/1, не 3/0.
  const perUser = {};
  for (const [, uid] of hde.calls.assignTicket) perUser[uid] = (perUser[uid] || 0) + 1;
  assert.deepEqual(perUser, { "1": 2, "2": 1 });
  assert.deepEqual(hde.calls.assignTicket.map((a) => a[1]), ["1", "2", "1"]);
});

test("fair_daily: очередь — счётчик стареет внутри прохода (запись выпала из окна)", async () => {
  const db = openDb(":memory:");
  setSetting(db, "algorithm", "fair_daily");
  setSetting(db, "fair_max_in_work", "0");
  setSetting(db, "fair_cooldown_sec", "0");
  setSetting(db, "fair_window_sec", "100");
  // Борис получил 2 назначения на ts=950 — в окне при старте прохода (ws=900).
  logResult(db, { ticketId: "s1", userId: "2", result: "assigned" }, 950);
  logResult(db, { ticketId: "s2", userId: "2", result: "assigned" }, 950);
  queuePush(db, "10", 900);
  queuePush(db, "11", 901);
  // Часы двигаются на +60с после каждого assignTicket: ко 2-му тикету ws=960 и оба seed(950) выпали.
  let clock = 1000;
  const hde = mockHde({ staff: ONLINE });
  const realAssign = hde.assignTicket.bind(hde);
  hde.assignTicket = async (t, u) => { await realAssign(t, u); clock += 60; };
  const e = makeEngine(db, hde, { now: () => clock });
  await e.runQueueNow();
  // 1-й (ws=900): Борис=2,Анна=0 → Анна. clock→1060, Анна получает +1.
  // 2-й (ws=960): оба seed выпали → Борис=0, Анна=1 → Борис.
  // Устаревший снимок держал бы Бориса=2 → снова Анна (без тай-брейка, чистый счётчик).
  assert.deepEqual(hde.calls.assignTicket, [["10", "1"], ["11", "2"]]);
});

test("fair_daily: fair_max_in_work=0 → countInWork не зовётся", async () => {
  const db = openDb(":memory:");
  setSetting(db, "algorithm", "fair_daily");
  setSetting(db, "fair_max_in_work", "0"); // дефолт 10 → явно выключаем порог
  const hde = mockHde({ staff: ONLINE });
  const e = makeEngine(db, hde);
  e.submit("42");
  await e.idle();
  assert.equal(hde.calls.countInWork, 0);
  assert.equal(hde.calls.assignTicket.length, 1);
});

test("fair_daily: превысившие порог fair_max_in_work отфильтрованы", async () => {
  const db = openDb(":memory:");
  setSetting(db, "algorithm", "fair_daily");
  setSetting(db, "fair_max_in_work", "3");
  const hde = mockHde({ staff: ONLINE, counts: { 1: 3, 2: 1 } }); // Анна на пороге
  const e = makeEngine(db, hde);
  e.submit("42");
  await e.idle();
  assert.deepEqual(hde.calls.assignTicket, [["42", "2"]]);
  assert.equal(hde.calls.countInWork, 1);
});

test("fair_daily: все выше порога → всё равно назначаем (порог мягкий)", async () => {
  const db = openDb(":memory:");
  setSetting(db, "algorithm", "fair_daily");
  setSetting(db, "fair_max_in_work", "2");
  const hde = mockHde({ staff: ONLINE, counts: { 1: 2, 2: 5 } });
  const e = makeEngine(db, hde);
  e.submit("42");
  await e.idle();
  assert.deepEqual(hde.calls.assignTicket, [["42", "1"]]);
  assert.equal(recentResults(db, 1)[0].result, "assigned");
  assert.equal(queueList(db).length, 0);
});

test("fair_daily: скользящее окно — старые назначения вне окна не считаются", async () => {
  const db = openDb(":memory:");
  setSetting(db, "algorithm", "fair_daily");
  setSetting(db, "fair_max_in_work", "0");   // без вызова HDE
  setSetting(db, "fair_window_sec", "100");  // now=1000 → since=900
  logResult(db, { ticketId: "o1", userId: "2", result: "assigned" }, 800); // Борис вне окна
  logResult(db, { ticketId: "o2", userId: "2", result: "assigned" }, 850); // Борис вне окна
  logResult(db, { ticketId: "n1", userId: "1", result: "assigned" }, 950); // Анна в окне
  const hde = mockHde({ staff: ONLINE });
  const e = makeEngine(db, hde);
  e.submit("42");
  await e.idle();
  // Борис: 0 в окне (старые не считаются), Анна: 1 → Борис. Один тай-брейк по
  // давности выбрал бы Анну (тай по id) — тест падает до реализации.
  assert.deepEqual(hde.calls.assignTicket, [["42", "2"]]);
});

test("fair_daily: кулдаун — недавно получивший уступает, поток не блокируется", async () => {
  const db = openDb(":memory:");
  setSetting(db, "algorithm", "fair_daily");
  setSetting(db, "fair_max_in_work", "0");
  setSetting(db, "fair_cooldown_sec", "300");
  touchOperator(db, "2", "Борис", 900); // now=1000, 100с назад < 300 → Борис в кулдауне
  const hde = mockHde({ staff: ONLINE });
  const e = makeEngine(db, hde);
  e.submit("42");
  await e.idle();
  assert.deepEqual(hde.calls.assignTicket, [["42", "1"]]); // Анна не в кулдауне
});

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

test("окно: все по графику и никто не в смене → заявка в очередь, HDE не тронут", async () => {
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
  assert.equal(hde.calls.getTicket, 0);          // ни одного вызова HDE
  assert.equal(hde.calls.listSupportStaff, 0);
  // Заявка НЕ теряется: ждёт начала смены в очереди, причина названа словами.
  assert.equal(queueList(db).length, 1);
  const r = recentResults(db, 1)[0];
  assert.equal(r.result, "queued");
  assert.match(r.reason, /вне окна табеля/);
});

test("окно: заявка, принятая вне окна, раздаётся с началом смены", async () => {
  const db = openDb(":memory:");
  // Смена 09:00–18:00 МСК первого января; «сейчас» у makeEngine = 03:16 МСК (ts 1000).
  replaceShiftsMonth(db, "1970-01", [
    { userId: "1", date: "1970-01-01", type: "shift", start: "09:00", end: "18:00" },
  ]);
  const hde = mockHde({ staff: [{ id: "1", name: "Анна", online: true }] });
  let t = 1000;
  const e = makeEngine(db, hde, { now: () => t });
  e.submit("42");
  await e.idle();
  assert.equal(queueList(db).length, 1, "принята в очередь вне окна");
  t = 10 * 3600 - 3 * 3600;            // 10:00 МСК того же дня — смена идёт
  assert.equal(e.inWindow(), true);
  await e.runQueueNow();
  assert.deepEqual(hde.calls.assignTicket, [["42", "1"]]);
  assert.equal(queueList(db).length, 0);
});

test("окно: метки заявки, принятой вне окна, не теряются", async () => {
  const db = openDb(":memory:");
  replaceShiftsMonth(db, "1970-01", [
    { userId: "1", date: "1970-01-01", type: "shift", start: "09:00", end: "18:00" },
  ]);
  setSetting(db, "trigger_mode", "tg_button"); // иначе непустой kind отбрасывается поводом
  const e = makeEngine(db, mockHde({ staff: ONLINE }));
  e.submit("42", { channel: "tg", kind: "call" });
  await e.idle();
  const q = queueList(db)[0];
  assert.equal(q.channel, "tg");
  assert.equal(q.kind, "call");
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

// «Известный оператор без графика» держит окно открытым только пока он живой участник
// раздачи. Уволенный сотрудник остаётся в operators навсегда (2026-09: Дина 48268,
// последнее назначение за полтора месяца до осмотра) и держал окно 24/7 — то есть
// маскировал главный признак поломки табеля «в месяце нет ни одной ячейки».
test("окно: давно не получавший назначений оператор без графика окно не держит", async () => {
  const db = openDb(":memory:");
  replaceShiftsMonth(db, "1970-01", [
    { userId: "1", date: "1970-01-01", type: "shift", start: "09:00", end: "18:00" },
  ]);
  touchOperator(db, "48268", "Уволенная", 1);          // назначение было очень давно
  const e = makeEngine(db, mockHde({ staff: ONLINE }), { operatorFreshSec: 500 });
  assert.equal(e.inWindow(), false, "призрак окно не держит");
  touchOperator(db, "47706", "Активный", 900);         // получал назначение недавно
  assert.equal(e.inWindow(), true, "активный оператор без графика окно держит");
});

test("окно: исключённый из раздачи оператор окно не держит", async () => {
  const db = openDb(":memory:");
  replaceShiftsMonth(db, "1970-01", [
    { userId: "1", date: "1970-01-01", type: "shift", start: "09:00", end: "18:00" },
  ]);
  touchOperator(db, "98", "Исключённый", 999);
  setSetting(db, "exclude_users", JSON.stringify([{ id: "98", name: "Исключённый" }]));
  const e = makeEngine(db, mockHde({ staff: ONLINE }));
  assert.equal(e.inWindow(), false);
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

test("уведомление: publish вызван при assigned с userId, title, ts", async () => {
  const db = openDb(":memory:");
  const published = [];
  const notifier = { publish: (e) => published.push(e) };
  const hde = mockHde({ staff: ONLINE, title: "Тема тикета" });
  const e = makeEngine(db, hde, { notifier });
  e.submit("42");
  await e.idle();
  assert.equal(published.length, 1);
  assert.equal(published[0].ticketId, "42");
  assert.equal(published[0].userId, "1");
  assert.equal(published[0].title, "Тема тикета");
  assert.equal(published[0].ts, 1000);
});

test("уведомление: publish НЕ вызван, если исполнитель уже назначен", async () => {
  const db = openDb(":memory:");
  const published = [];
  const notifier = { publish: (e) => published.push(e) };
  const hde = mockHde({ ticketOwner: "9", staff: ONLINE, title: "T" });
  const e = makeEngine(db, hde, { notifier });
  e.submit("42");
  await e.idle();
  assert.equal(published.length, 0);
});

test("уведомление содержит тип обращения", async () => {
  const db = openDb(":memory:");
  setSetting(db, "trigger_mode", "tg_button");
  const published = [];
  const hde = mockHde({ staff: ONLINE });
  const e = makeEngine(db, hde, { notifier: { publish: (ev) => published.push(ev) } });
  e.submit("10", { channel: "tg", kind: "call" });
  await e.idle();
  assert.equal(published.length, 1);
  assert.equal(published[0].kind, "call");
});

// Стыковой тест engine ↔ notify: проверка на стабе выше прошла бы и при полностью
// сломанной сериализации (именно так kind и потерялся) — здесь настоящий notifier
// и настоящий фрейм в сокете.
test("уведомление доезжает до сокета вместе с типом обращения", async () => {
  const db = openDb(":memory:");
  setSetting(db, "trigger_mode", "tg_button");
  const notifier = createNotifier({ now: () => 1000, setIntervalImpl: () => 1, clearIntervalImpl: () => {} });
  const chunks = [];
  notifier.subscribe({ write: (s) => chunks.push(s) }, "1");
  const e = makeEngine(db, mockHde({ staff: ONLINE, title: "Тест" }), { notifier });
  e.submit("10", { channel: "tg", kind: "call" });
  await e.idle();
  notifier.close();
  assert.ok(chunks.join("").includes('"kind":"call"'), "фрейм в сокете должен нести kind");
});

test("уведомление: сбой publish не роняет назначение (тикет назначен, в журнале assigned)", async () => {
  const db = openDb(":memory:");
  const notifier = { publish: () => { throw new Error("SSE упал"); } };
  const hde = mockHde({ staff: ONLINE, title: "T" });
  const e = makeEngine(db, hde, { notifier });
  e.submit("42");
  await e.idle();
  const rows = recentResults(db, 10).filter((r) => r.result === "assigned");
  assert.equal(rows.length, 1);
});

test("distributionSummary: состав, счётчик за день, состояния смены, excluded отфильтрован", async () => {
  const db = openDb(":memory:");
  // «1» — в смене сейчас (03:00–12:00); «2» — график есть, сейчас не смена;
  // «3» — без ячеек (мягкий), известен по operators; «4» — excluded, не должен попасть.
  replaceShiftsMonth(db, "1970-01", [
    { userId: "1", date: "1970-01-01", type: "shift", start: "03:00", end: "12:00" },
    { userId: "2", date: "1970-01-01", type: "shift", start: "09:00", end: "18:00" },
    { userId: "4", date: "1970-01-01", type: "shift", start: "03:00", end: "12:00" },
  ]);
  touchOperator(db, "1", "Анна", 500);
  touchOperator(db, "3", "Мягкий", 500);
  setSetting(db, "exclude_users", JSON.stringify([{ id: "4", name: "Чужой" }]));
  // журнал: «1» два assigned сегодня (окно с полуночи МСК = ts>=-10800), один вчера; skipped не считается
  logResult(db, { ticketId: "t1", userId: "1", result: "assigned" }, 900);
  logResult(db, { ticketId: "t2", userId: "1", result: "assigned" }, 950);
  logResult(db, { ticketId: "t0", userId: "1", result: "assigned" }, -20000); // до полуночи МСК
  logResult(db, { ticketId: "t3", userId: "3", result: "skipped_duplicate" }, 940);
  const e = makeEngine(db, mockHde({ staff: [] }));
  const sum = e.distributionSummary().sort((a, b) => a.id.localeCompare(b.id));
  assert.deepEqual(sum, [
    { id: "1", name: "Анна", assignedToday: 2, callsToday: 0, shift: "on_shift" },
    { id: "2", name: "", assignedToday: 0, callsToday: 0, shift: "off_shift" },
    { id: "3", name: "Мягкий", assignedToday: 0, callsToday: 0, shift: "no_schedule" },
  ]);
});

test("distributionSummary: уволенный из operators в сводку не попадает", async () => {
  const db = openDb(":memory:");
  replaceShiftsMonth(db, "1970-01", [
    { userId: "1", date: "1970-01-01", type: "shift", start: "03:00", end: "12:00" },
  ]);
  touchOperator(db, "1", "Анна", 900);
  touchOperator(db, "48268", "Уволенная", 1); // назначений давно не было
  const e = makeEngine(db, mockHde({ staff: [] }), { operatorFreshSec: 500 });
  assert.deepEqual(e.distributionSummary().map((r) => r.id), ["1"]);
});

test("distributionSummary отдаёт число звонков за окно", async () => {
  const db = openDb(":memory:");
  setSetting(db, "fair_window_sec", "3600"); // скользящее окно, чтобы не зависеть от полуночи МСК
  const hde = mockHde({ staff: ONLINE });
  const e = makeEngine(db, hde);
  logResult(db, { ticketId: "1", userId: "1", userName: "Анна", result: "assigned", kind: "call" }, 900);
  logResult(db, { ticketId: "2", userId: "1", userName: "Анна", result: "assigned", kind: "chat" }, 950);
  touchOperator(db, "1", "Анна", 950);
  const row = e.distributionSummary().find((r) => r.id === "1");
  assert.equal(row.assignedToday, 2);
  assert.equal(row.callsToday, 1);
});

test("distributionSummary: сбой чтения → [] и ошибка в журнале, не бросает", async () => {
  const db = openDb(":memory:");
  const e = makeEngine(db, mockHde({ staff: [] }));
  db.exec("DROP TABLE shifts;"); // ломаем источник
  assert.deepEqual(e.distributionSummary(), []);
  assert.equal(recentErrors(db, 1)[0].kind, "summary");
});

test("канальный фильтр: tg-заявка не уходит сотруднику «только прочие»", async () => {
  const db = openDb(":memory:");
  setSetting(db, "trigger_mode", "tg_button"); // тест про канальный фильтр, а не про режим триггера
  setSetting(db, "channel_other_only", JSON.stringify([{ id: "1", name: "" }]));
  const hde = mockHde({ staff: ONLINE });
  const e = makeEngine(db, hde);
  e.submit("10", { channel: "tg", kind: "chat" });
  await e.idle();
  assert.deepEqual(hde.calls.assignTicket, [["10", "2"]]);
});

test("канальный фильтр: нет своих по каналу — тикет в очередь с причиной", async () => {
  const db = openDb(":memory:");
  setSetting(db, "trigger_mode", "tg_button"); // тест про канальный фильтр, а не про режим триггера
  setSetting(db, "channel_other_only", JSON.stringify([{ id: "1", name: "" }]));
  const hde = mockHde({ staff: [{ id: "1", name: "Анна", online: true }] });
  const e = makeEngine(db, hde);
  e.submit("10", { channel: "tg", kind: "chat" });
  await e.idle();
  assert.equal(hde.calls.assignTicket.length, 0);
  const r = recentResults(db, 1)[0];
  assert.equal(r.result, "queued");
  assert.match(r.reason, /канал tg/);
});

test("очередь помнит метки: после появления кандидатов раздача учитывает канал", async () => {
  const db = openDb(":memory:");
  setSetting(db, "trigger_mode", "tg_button"); // тест про канальный фильтр, а не про режим триггера
  setSetting(db, "channel_other_only", JSON.stringify([{ id: "1", name: "" }]));
  const staff = [];
  const hde = mockHde({ staff });
  const e = makeEngine(db, hde);
  e.submit("10", { channel: "tg", kind: "chat" });
  await e.idle();
  assert.equal(queueList(db)[0].channel, "tg");
  staff.push({ id: "1", name: "Анна", online: true }, { id: "2", name: "Борис", online: true });
  await e.runQueueNow();
  assert.deepEqual(hde.calls.assignTicket, [["10", "2"]]);
});

// Канальный фильтр сделал исчерпание кандидатов пер-тикетным: у элементов очереди
// разные каналы, поэтому «некому отдать этот тикет» больше не значит «некому отдать
// ни один». Голова очереди не должна блокировать хвост, которому есть кому уйти.
test("tg-тикет в голове очереди не блокирует other-тикет в хвосте", async () => {
  const db = openDb(":memory:");
  setSetting(db, "trigger_mode", "tg_button");
  setSetting(db, "channel_other_only", JSON.stringify([{ id: "1", name: "" }])); // «1» — только прочие
  const staff = [];
  const hde = mockHde({ staff });
  const e = makeEngine(db, hde);
  e.submit("100", { channel: "tg", kind: "chat" });
  await e.idle();
  e.submit("101", { channel: "other", kind: "chat" });
  await e.idle();
  assert.deepEqual(queueList(db).map((q) => q.ticket_id), ["100", "101"]); // FIFO: tg первым
  staff.push({ id: "1", name: "Анна", online: true }); // онлайн только «только прочие»
  await e.runQueueNow();
  assert.deepEqual(hde.calls.assignTicket, [["101", "1"]]); // хвост разобран
  assert.deepEqual(queueList(db).map((q) => q.ticket_id), ["100"]); // tg честно ждёт своих
});

test("пер-тикетный пропуск не сбрасывает backoff: назначение в проходе было — интервал базовый", async () => {
  const db = openDb(":memory:");
  setSetting(db, "trigger_mode", "tg_button");
  setSetting(db, "channel_other_only", JSON.stringify([{ id: "1", name: "" }]));
  const staff = [];
  const hde = mockHde({ staff });
  const e = makeEngine(db, hde, { baseIntervalMs: 120000, maxIntervalMs: 900000 });
  e.submit("100", { channel: "tg", kind: "chat" });
  await e.idle();
  e.submit("101", { channel: "other", kind: "chat" });
  await e.idle();
  staff.push({ id: "1", name: "Анна", online: true });
  await e.runQueueNow();
  assert.equal(e.queueIntervalMs(), 120000); // без continue проход был бы «пустым» → 240000
});

test("общая для прохода причина (никого online) прерывает проход, не перебирая очередь", async () => {
  const db = openDb(":memory:");
  const hde = mockHde({ staff: [] });
  const e = makeEngine(db, hde);
  queuePush(db, "1", 900, { channel: "tg", kind: "" });
  queuePush(db, "2", 900, { channel: "other", kind: "" });
  await e.runQueueNow();
  // Никого online — в проходе HDE спрашивают один раз (listSupportStaff), getTicket
  // не зовётся вовсе: бюджет не тратится на заведомо безнадёжный перебор.
  assert.equal(hde.calls.getTicket, 0);
  assert.equal(queueList(db).length, 2);
});

test("«все выше лимита» не останавливает проход очереди — разбирается вся", async () => {
  const db = openDb(":memory:");
  setSetting(db, "max_in_work", "1");
  const hde = mockHde({ staff: ONLINE, counts: { 1: 5, 2: 5 } });
  const e = makeEngine(db, hde);
  queuePush(db, "1", 900, {});
  queuePush(db, "2", 900, {});
  queuePush(db, "3", 900, {});
  await e.runQueueNow();
  assert.equal(queueList(db).length, 0);
  // counts растёт по ходу прохода, поэтому перегруз размазывается, а не валится одному
  assert.deepEqual(hde.calls.assignTicket.map((c) => c[1]), ["1", "2", "1"]);
});

test("потолок backoff по умолчанию — 3 минуты, а не 15", async () => {
  const db = openDb(":memory:");
  const hde = mockHde({ staff: [] }); // никого online → каждый проход «пустой»
  const e = makeEngine(db, hde); // без явных интервалов: проверяем ДЕФОЛТ
  queuePush(db, "1", 900, {});
  for (let i = 0; i < 8; i++) await e.runQueueNow();
  assert.equal(e.queueIntervalMs(), 180000);
});

test("recover сохраняет метки после рестарта", async () => {
  const db = openDb(":memory:");
  setSetting(db, "channel_other_only", JSON.stringify([{ id: "1", name: "" }]));
  addTask(db, "10", 900, { channel: "tg", kind: "chat" });
  const hde = mockHde({ staff: ONLINE });
  const e = makeEngine(db, hde);
  e.recover();
  await e.idle();
  assert.deepEqual(hde.calls.assignTicket, [["10", "2"]]);
});

// Страховочное правило диспетчера срабатывает именно тогда, когда обычный повод НЕ
// наступил (внешнее ИИ-звено не проставило «Не ОК»). Значит отбрасывать его по
// trigger_mode нельзя: переключатель повода тихо выключил бы страховку.
test("страховка (via=fallback) проходит при любом поводе раздачи", async () => {
  const db = openDb(":memory:");
  const hde = mockHde({ staff: ONLINE });
  const e = makeEngine(db, hde);
  assert.equal(getSetting(db, "trigger_mode", "not_ok_all"), "not_ok_all");
  assert.equal(e.submit("50", { kind: "chat" }), null, "обычный кнопочный повод отброшен");
  assert.ok(e.submit("51", { kind: "chat", via: "fallback" }), "страховка не отброшена");
  await e.idle();
  assert.deepEqual(hde.calls.assignTicket.map((c) => c[0]), ["51"]);
  assert.equal(e.droppedButtonHooks(), 1, "в счётчик отброшенных попал только обычный вебхук");
});

test("via доезжает до журнала назначения и переживает очередь с рестартом", async () => {
  const db = openDb(":memory:");
  const e1 = makeEngine(db, mockHde({ staff: [] })); // никого online → в очередь
  e1.submit("60", { channel: "other", via: "fallback" });
  await e1.idle();
  assert.equal(queueList(db)[0].via, "fallback");
  assert.equal(recentResults(db, 1)[0].via, "fallback", "метка есть и на записи queued");

  // «Рестарт»: новый движок на той же БД разбирает очередь
  const hde = mockHde({ staff: ONLINE });
  const e2 = makeEngine(db, hde);
  await e2.runQueueNow();
  const assigned = recentResults(db, 5).find((r) => r.result === "assigned");
  assert.equal(assigned.via, "fallback");
  assert.equal(assigned.channel, "other");
});

test("recover: via не теряется при рестарте до обработки", async () => {
  const db = openDb(":memory:");
  addTask(db, "10", 900, { channel: "other", via: "fallback" });
  const e = makeEngine(db, mockHde({ staff: ONLINE }));
  e.recover();
  await e.idle();
  assert.equal(recentResults(db, 1)[0].via, "fallback");
});

test("журнал назначения содержит метки", async () => {
  const db = openDb(":memory:");
  setSetting(db, "trigger_mode", "tg_button"); // тест про метки в журнале, а не про режим триггера
  const hde = mockHde({ staff: ONLINE });
  const e = makeEngine(db, hde);
  e.submit("10", { channel: "tg", kind: "call" });
  await e.idle();
  const r = recentResults(db, 1)[0];
  assert.deepEqual([r.channel, r.kind], ["tg", "call"]);
});

// Бейдж канала/типа нужен именно на строках скипов и отказов: их администратор и
// изучает, когда триггер ведёт себя не так, как он ожидает.
test("метки есть и на скипах, и на отказе", async () => {
  const db = openDb(":memory:");
  setSetting(db, "trigger_mode", "tg_button");

  queuePush(db, "10", 900, { channel: "tg", kind: "call" }); // уже в очереди → skipped_duplicate
  const e1 = makeEngine(db, mockHde({ staff: ONLINE }));
  e1.submit("10", { channel: "tg", kind: "call" });
  await e1.idle();
  const dup = recentResults(db, 10).find((r) => r.result === "skipped_duplicate");
  assert.deepEqual([dup.channel, dup.kind], ["tg", "call"]);

  const db2 = openDb(":memory:");
  setSetting(db2, "trigger_mode", "tg_button");
  const e2 = makeEngine(db2, mockHde({ ticketOwner: "9", staff: ONLINE }));
  e2.submit("11", { channel: "other", kind: "chat" });
  await e2.idle();
  const owned = recentResults(db2, 10).find((r) => r.result === "skipped_has_owner");
  assert.deepEqual([owned.channel, owned.kind], ["other", "chat"]);

  const db3 = openDb(":memory:");
  const hde3 = mockHde({ staff: ONLINE, assignError: { msg: "HTTP 500", code: "http" } });
  const e3 = makeEngine(db3, hde3, { retries: 1, maxAttempts: 0 }); // первый же отказ финальный
  queuePush(db3, "12", 900, { channel: "tg", kind: "call" });
  await e3.runQueueNow();
  const failed = recentResults(db3, 10).find((r) => r.result === "failed");
  assert.deepEqual([failed.channel, failed.kind], ["tg", "call"]);
});

test("сотрудник в обоих списках каналов получает всё, противоречие видно в «Проблемах»", async () => {
  const db = openDb(":memory:");
  setSetting(db, "trigger_mode", "tg_button"); // тест про канальный фильтр, а не про режим триггера
  setSetting(db, "channel_tg_only", JSON.stringify([{ id: "1", name: "" }]));
  setSetting(db, "channel_other_only", JSON.stringify([{ id: "1", name: "" }]));
  const hde = mockHde({ staff: [{ id: "1", name: "Анна", online: true }] });
  const e = makeEngine(db, hde);
  e.submit("10", { channel: "other", kind: "chat" });
  await e.idle();
  assert.deepEqual(hde.calls.assignTicket, [["10", "1"]]);
  assert.match(recentErrors(db, 1)[0].message, /в обоих списках/);
});

test("режим not_ok_all глушит кнопочные вебхуки, ничего не записывая", async () => {
  const db = openDb(":memory:");
  const hde = mockHde({ staff: ONLINE });
  const e = makeEngine(db, hde);
  const taskId = e.submit("10", { channel: "tg", kind: "chat" });
  await e.idle();
  assert.equal(taskId, null);
  assert.equal(pendingTasks(db).length, 0);
  assert.equal(recentResults(db, 10).length, 0);
  assert.equal(hde.calls.assignTicket.length, 0);
  assert.equal(e.droppedButtonHooks(), 1);
});

// Счётчик — сигнал «бот переключён на кнопки, а плагин нет». При выключенном
// распределении раздачи нет по решению администратора, поэтому сигнал стал бы
// негасимым ложным алярмом в «Проблемах» — и приучал бы их игнорировать.
test("выключенное распределение не наращивает счётчик кнопочных вебхуков", async () => {
  const db = openDb(":memory:");
  setSetting(db, "enabled", "0");
  const hde = mockHde({ staff: ONLINE });
  const e = makeEngine(db, hde);
  const taskId = e.submit("10", { channel: "tg", kind: "chat" });
  await e.idle();
  assert.equal(taskId, null);
  assert.equal(recentResults(db, 10).length, 0);
  assert.equal(hde.calls.assignTicket.length, 0);
  assert.equal(e.droppedButtonHooks(), 0);
});

test("режим not_ok_all пропускает вебхуки без kind", async () => {
  const db = openDb(":memory:");
  const hde = mockHde({ staff: ONLINE });
  const e = makeEngine(db, hde);
  e.submit("10", { channel: "tg" });
  await e.idle();
  assert.deepEqual(hde.calls.assignTicket, [["10", "1"]]);
  assert.equal(e.droppedButtonHooks(), 0);
});

test("режим tg_button принимает оба повода", async () => {
  const db = openDb(":memory:");
  setSetting(db, "trigger_mode", "tg_button");
  const hde = mockHde({ staff: ONLINE });
  const e = makeEngine(db, hde);
  e.submit("10", { channel: "tg", kind: "chat" });
  await e.idle();
  e.submit("11", { channel: "other" });
  await e.idle();
  assert.equal(hde.calls.assignTicket.length, 2);
  assert.equal(e.droppedButtonHooks(), 0);
});

// Кулдаун звонков: least_loaded с нагрузкой {1: 0, 2: 5} — «1» выигрывает всегда
// по нагрузке, поэтому переход на «2» возможен только из-за кулдауна звонков.
// При одном лишь тай-брейке по давности тест прошёл бы и без кулдауна (ротация сама
// развела бы тикеты).
function callSetup(db, staff) {
  setSetting(db, "trigger_mode", "tg_button");
  setSetting(db, "algorithm", "least_loaded");
  return mockHde({ staff, counts: { 1: 0, 2: 5 } });
}

test("два звонка подряд не уходят одному сотруднику", async () => {
  const db = openDb(":memory:");
  let t = 1000;
  const hde = callSetup(db, ONLINE);
  const e = makeEngine(db, hde, { now: () => t });
  e.submit("10", { channel: "tg", kind: "call" });
  await e.idle();
  t += 60; // меньше дефолтных 600 сек кулдауна
  e.submit("11", { channel: "tg", kind: "call" });
  await e.idle();
  assert.deepEqual(hde.calls.assignTicket, [["10", "1"], ["11", "2"]]);
});

test("кулдаун звонков не трогает чаты", async () => {
  const db = openDb(":memory:");
  let t = 1000;
  const hde = callSetup(db, ONLINE);
  const e = makeEngine(db, hde, { now: () => t });
  e.submit("10", { channel: "tg", kind: "call" });
  await e.idle();
  t += 60;
  e.submit("11", { channel: "tg", kind: "chat" });
  await e.idle();
  // Чат не фильтруется кулдауном, поэтому least_loaded снова выбирает сотрудника 1.
  assert.deepEqual(hde.calls.assignTicket, [["10", "1"], ["11", "1"]]);
});

test("в кулдауне все — звонок всё равно раздаётся", async () => {
  const db = openDb(":memory:");
  let t = 1000;
  const hde = callSetup(db, [{ id: "1", name: "Анна", online: true }]);
  const e = makeEngine(db, hde, { now: () => t });
  e.submit("10", { channel: "tg", kind: "call" });
  await e.idle();
  t += 10;
  e.submit("11", { channel: "tg", kind: "call" });
  await e.idle();
  assert.deepEqual(hde.calls.assignTicket, [["10", "1"], ["11", "1"]]);
});

test("call_cooldown_sec=0 выключает развод звонков", async () => {
  const db = openDb(":memory:");
  let t = 1000;
  const hde = callSetup(db, ONLINE);
  setSetting(db, "call_cooldown_sec", "0");
  const e = makeEngine(db, hde, { now: () => t });
  e.submit("10", { channel: "tg", kind: "call" });
  await e.idle();
  t += 60;
  e.submit("11", { channel: "tg", kind: "call" });
  await e.idle();
  assert.deepEqual(hde.calls.assignTicket, [["10", "1"], ["11", "1"]]);
});

test("в одном проходе очереди два звонка уходят разным", async () => {
  const db = openDb(":memory:");
  const staff = [];
  const hde = callSetup(db, staff);
  const e = makeEngine(db, hde);
  e.submit("10", { channel: "tg", kind: "call" });
  await e.idle();
  e.submit("11", { channel: "tg", kind: "call" });
  await e.idle();
  assert.equal(queueList(db).length, 2);
  staff.push({ id: "1", name: "Анна", online: true }, { id: "2", name: "Борис", online: true });
  await e.runQueueNow();
  assert.deepEqual(hde.calls.assignTicket, [["10", "1"], ["11", "2"]]);
});

// ——— Дренаж очереди по событию: до этого очередь ждала будильник (до 15 мин),
// хотя данные для назначения уже были получены под свежий вебхук ———

test("после успешного вебхука очередь разбирается сразу, а не ждёт таймер", async () => {
  const db = openDb(":memory:");
  const hde = mockHde({ staff: ONLINE });
  const e = makeEngine(db, hde);
  queuePush(db, "700", 900); // лежит в очереди с прошлого раза
  e.submit("42");
  await e.idle();
  assert.deepEqual(
    hde.calls.assignTicket.map((a) => a[0]).sort(),
    ["42", "700"] // назначены оба: и вебхук, и то, что лежало
  );
  assert.equal(inQueue(db, "700"), false);
});

test("дренаж не запускается, если очередь пуста (лишних вызовов HDE нет)", async () => {
  const db = openDb(":memory:");
  const hde = mockHde({ staff: ONLINE });
  const e = makeEngine(db, hde);
  e.submit("42");
  await e.idle();
  assert.equal(hde.calls.listSupportStaff, 1); // ровно один — за вебхук
});

test("дренаж троттлится: буря вебхуков не гоняет очередь на каждую заявку", async () => {
  const db = openDb(":memory:");
  const hde = mockHde({ staff: ONLINE, ticketOwner: (id) => (id === "700" ? "9" : null) });
  let t = 1000;
  const e = makeEngine(db, hde, { now: () => t, queueDrainThrottleSec: 60 });
  queuePush(db, "700", 900);
  e.submit("1"); await e.idle();     // дренаж прошёл (тикет 700 оказался с исполнителем)
  queuePush(db, "701", 900);
  t += 5;
  e.submit("2"); await e.idle();     // в пределах троттла — очередь не трогаем
  assert.equal(inQueue(db, "701"), true);
  t += 61;
  e.submit("3"); await e.idle();     // троттл истёк — разобрали
  assert.equal(inQueue(db, "701"), false);
});

// ——— Протухание очереди: элемент без кандидатов лежал вечно и жёг getTicket ———

test("очередь: элемент старше TTL выбывает с пометкой expired, без вызова HDE", async () => {
  const db = openDb(":memory:");
  const hde = mockHde({ staff: ONLINE });
  const e = makeEngine(db, hde, { queueTtlSec: 500 });
  queuePush(db, "old", 400);   // now=1000 → возраст 600 > 500
  queuePush(db, "fresh", 900);
  await e.runQueueNow();
  assert.equal(inQueue(db, "old"), false);
  assert.equal(hde.calls.getTicket, 1); // getTicket ушёл только на «свежий»
  const expired = recentResults(db, 10).find((r) => r.ticket_id === "old");
  assert.equal(expired.result, "expired");
  assert.match(expired.reason, /сутки|TTL|устарел/i);
});

// ——— Закрытая заявка: owner_id=0 у закрытого тикета — не повод назначать живого человека ———

test("закрытый тикет не назначается (путь вебхука)", async () => {
  const db = openDb(":memory:");
  const hde = mockHde({ staff: ONLINE, ticketStatus: "closed", closedStatuses: ["closed"] });
  const e = makeEngine(db, hde);
  e.submit("42");
  await e.idle();
  assert.equal(hde.calls.assignTicket.length, 0);
  assert.equal(recentResults(db, 10)[0].result, "skipped_closed");
});

test("закрытый тикет выбывает из очереди, а не крутится в ней вечно", async () => {
  const db = openDb(":memory:");
  const hde = mockHde({ staff: ONLINE, ticketStatus: "closed", closedStatuses: ["closed"] });
  const e = makeEngine(db, hde);
  queuePush(db, "42", 900);
  await e.runQueueNow();
  assert.equal(hde.calls.assignTicket.length, 0);
  assert.equal(inQueue(db, "42"), false);
});

test("неизвестный статус тикета назначению не мешает (метки может не быть)", async () => {
  const db = openDb(":memory:");
  const hde = mockHde({ staff: ONLINE, ticketStatus: "open", closedStatuses: ["closed"] });
  const e = makeEngine(db, hde);
  e.submit("42");
  await e.idle();
  assert.equal(hde.calls.assignTicket.length, 1);
});

// ——— Ретраи: 4xx повтором не лечится, а стоит двух лишних вызовов ———

test("assignWithRetry: 4xx не ретраится", async () => {
  const db = openDb(":memory:");
  let attempts = 0;
  const hde = {
    ...mockHde({ staff: ONLINE }),
    async assignTicket() {
      attempts++;
      const e = new Error("HTTP 404"); e.code = "http"; e.status = 404; throw e;
    },
  };
  const e = makeEngine(db, hde);
  e.submit("42");
  await e.idle();
  assert.equal(attempts, 1);
});

test("assignWithRetry: 5xx и сетевой сбой ретраятся", async () => {
  const db = openDb(":memory:");
  let attempts = 0;
  const hde = {
    ...mockHde({ staff: ONLINE }),
    async assignTicket() {
      attempts++;
      const e = new Error("HTTP 503"); e.code = "http"; e.status = 503; throw e;
    },
  };
  const e = makeEngine(db, hde, { setTimeoutImpl: (fn) => { fn(); return 0; } });
  e.submit("42");
  await e.idle();
  assert.equal(attempts, 3); // retries по умолчанию
});

// ——— Логи решений: разбор инцидента «встало, а ошибок нет» по journald ———

test("каждое решение пишет одну строку в лог", async () => {
  const db = openDb(":memory:");
  const lines = [];
  const e = makeEngine(db, mockHde({ staff: ONLINE }), { logLine: (m) => lines.push(m) });
  e.submit("42");
  await e.idle();
  assert.equal(lines.length, 1);
  assert.match(lines[0], /assigned/);
  assert.match(lines[0], /#42/);
});

// ── Вариант 1 «Поровну со смены» (fair_shift) ────────────────────────────────
// Счёт назначений идёт не с полуночи, а с начала смены САМОГО ПОЗДНЕГО из тех,
// кто сейчас на смене. Смысл: пришедший в 10:00 не должен догонять утренний счёт
// тех, кто с 08:00 — иначе час-полтора весь поток летит ему (живьём 13.09.2026:
// 75 % всех заявок за первые 90 минут), а ранний в это время простаивает 2 часа.
//
// Календарь тестов: now=27000 → 1970-01-01 10:30 МСК, полночь МСК = -10800,
// 08:00 = 18000, 10:00 = 25200.
const SHIFT_DAY = [
  { userId: "1", date: "1970-01-01", type: "shift", start: "08:00", end: "20:00" },
  { userId: "2", date: "1970-01-01", type: "shift", start: "10:00", end: "19:00" },
];

test("fair_shift: утро прежней смены не считается — берём того, у кого меньше С 10:00", async () => {
  const db = openDb(":memory:");
  setSetting(db, "algorithm", "fair_shift");
  replaceShiftsMonth(db, "1970-01", SHIFT_DAY);
  // Анна с 08:00: пять заявок до 10:00 (вне окна) и одна после (в окне).
  for (const ts of [18000, 19000, 20000, 21000, 22000]) logResult(db, { ticketId: "a" + ts, userId: "1", result: "assigned" }, ts);
  logResult(db, { ticketId: "a6", userId: "1", result: "assigned" }, 26000);
  // Борис с 10:00: две заявки, обе в окне.
  logResult(db, { ticketId: "b1", userId: "2", result: "assigned" }, 25300);
  logResult(db, { ticketId: "b2", userId: "2", result: "assigned" }, 25400);
  touchOperator(db, "1", "Анна", 26000);
  touchOperator(db, "2", "Борис", 25400);
  const hde = mockHde({ staff: ONLINE });
  const e = createEngine({ db, hde, now: () => 27000, setTimeoutImpl: () => 0, clearTimeoutImpl: () => {} });
  e.submit("42");
  await e.idle();
  // С 10:00: Анна 1, Борис 2 → Анна. Тай-брейк по давности выбрал бы Бориса
  // (25400 < 26000), счёт с полуночи — тоже Бориса (2 < 6): тест падает на обоих.
  assert.deepEqual(hde.calls.assignTicket, [["42", "1"]]);
  assert.match(recentResults(db, 1)[0].reason, /10:00/);
});

test("fair_shift: те же данные на Варианте 3 дают ДРУГОГО кандидата", async () => {
  const db = openDb(":memory:");
  setSetting(db, "algorithm", "fair_daily");
  setSetting(db, "fair_max_in_work", "0");
  replaceShiftsMonth(db, "1970-01", SHIFT_DAY);
  for (const ts of [18000, 19000, 20000, 21000, 22000]) logResult(db, { ticketId: "a" + ts, userId: "1", result: "assigned" }, ts);
  logResult(db, { ticketId: "a6", userId: "1", result: "assigned" }, 26000);
  logResult(db, { ticketId: "b1", userId: "2", result: "assigned" }, 25300);
  logResult(db, { ticketId: "b2", userId: "2", result: "assigned" }, 25400);
  touchOperator(db, "1", "Анна", 26000);
  touchOperator(db, "2", "Борис", 25400);
  const hde = mockHde({ staff: ONLINE });
  const e = createEngine({ db, hde, now: () => 27000, setTimeoutImpl: () => 0, clearTimeoutImpl: () => {} });
  e.submit("42");
  await e.idle();
  assert.deepEqual(hde.calls.assignTicket, [["42", "2"]]); // с полуночи: Анна 6, Борис 2
});

test("fair_shift: ночной хвост со вчера и ещё не начавшаяся смена окно не двигают", async () => {
  const db = openDb(":memory:");
  setSetting(db, "algorithm", "fair_shift");
  // now=87400 → 1970-01-02 03:16 МСК. Полночь 02-го = 75600, 03:00 = 86400.
  replaceShiftsMonth(db, "1970-01", [
    { userId: "1", date: "1970-01-01", type: "shift", start: "20:00", end: "08:00" }, // хвост со вчера — в смене сейчас
    { userId: "1", date: "1970-01-02", type: "shift", start: "20:00", end: "08:00" }, // сегодняшняя, но начнётся вечером
    { userId: "2", date: "1970-01-02", type: "shift", start: "03:00", end: "12:00" },
  ]);
  const hde = mockHde({ staff: ONLINE });
  const e = createEngine({ db, hde, now: () => 87400, setTimeoutImpl: () => 0, clearTimeoutImpl: () => {} });
  e.submit("42");
  await e.idle();
  // Окно = 03:00 (смена Бориса). 20:00 не годится: вчерашняя — раньше полуночи,
  // сегодняшняя ещё не наступила (иначе окно уехало бы в будущее и обнулило всем счёт).
  const r = recentResults(db, 1)[0];
  assert.equal(r.result, "assigned");
  assert.match(r.reason, /03:00/);
  assert.doesNotMatch(r.reason, /20:00/);
});

test("fair_shift: сотрудник без графика окно не двигает (мягкий режим)", async () => {
  const db = openDb(":memory:");
  setSetting(db, "algorithm", "fair_shift");
  // У Анны смена с 08:00, у Бориса ячеек нет вовсе — окно должно встать на 08:00.
  replaceShiftsMonth(db, "1970-01", [SHIFT_DAY[0]]);
  touchOperator(db, "2", "Борис", 26000);
  const hde = mockHde({ staff: ONLINE });
  const e = createEngine({ db, hde, now: () => 27000, setTimeoutImpl: () => 0, clearTimeoutImpl: () => {} });
  e.submit("42");
  await e.idle();
  assert.match(recentResults(db, 1)[0].reason, /08:00/);
});

test("fair_shift: порог «в работе» по умолчанию выключен — countInWork не зовётся", async () => {
  const db = openDb(":memory:");
  setSetting(db, "algorithm", "fair_shift");
  replaceShiftsMonth(db, "1970-01", SHIFT_DAY);
  const hde = mockHde({ staff: ONLINE });
  const e = createEngine({ db, hde, now: () => 27000, setTimeoutImpl: () => 0, clearTimeoutImpl: () => {} });
  e.submit("42");
  await e.idle();
  assert.equal(hde.calls.countInWork, 0);
});

test("fair_shift: в проходе очереди второй тикет видит назначение первого", async () => {
  const db = openDb(":memory:");
  setSetting(db, "algorithm", "fair_shift");
  setSetting(db, "fair_cooldown_sec", "0"); // проверяем счётчик, а не паузу после выдачи
  replaceShiftsMonth(db, "1970-01", SHIFT_DAY);
  logResult(db, { ticketId: "a1", userId: "1", result: "assigned" }, 25300); // Анна: 2 в окне
  logResult(db, { ticketId: "a2", userId: "1", result: "assigned" }, 25400);
  logResult(db, { ticketId: "b1", userId: "2", result: "assigned" }, 26000); // Борис: 1 в окне
  touchOperator(db, "1", "Анна", 25400);
  touchOperator(db, "2", "Борис", 26000);
  queuePush(db, "q1", 20000);
  queuePush(db, "q2", 20001);
  const hde = mockHde({ staff: ONLINE });
  const e = createEngine({ db, hde, now: () => 27000, setTimeoutImpl: () => 0, clearTimeoutImpl: () => {} });
  await e.runQueueNow();
  // q1 → Борис (1 < 2). Дальше у обоих по 2, тай-брейк по давности → Анна.
  // Со СТАРЫМ снимком счётчика Борис остался бы с единицей и забрал бы оба.
  assert.deepEqual(hde.calls.assignTicket, [["q1", "2"], ["q2", "1"]]);
});

test("раздача выключена: пропущенные заявки считаются по тикетам, сброс обнуляет", async () => {
  const db = openDb(":memory:");
  setSetting(db, "enabled", "0");
  const hde = mockHde({ staff: ONLINE });
  const e = makeEngine(db, hde);
  // Правило диспетчера срабатывает на каждое изменение заявки — один тикет приходит
  // несколько раз (живьём 2026-09-24: 7 вебхуков по #206206 за две минуты).
  e.submit("42"); e.submit("42"); e.submit("43");
  await e.idle();
  assert.equal(e.disabledSkips(), 2);
  assert.equal(hde.calls.getTicket, 0); // счёт не стоит ни одного вызова HDE
  e.resetDisabledSkips();
  assert.equal(e.disabledSkips(), 0);
});

test("уборка: журнал изменений живёт 90 суток, а не 7", () => {
  const db = openDb(":memory:");
  const t = 200 * 86400;
  logAudit(db, { actorId: "1", action: "settings", detail: "100 суток назад" }, t - 100 * 86400);
  logAudit(db, { actorId: "1", action: "settings", detail: "30 суток назад" }, t - 30 * 86400);
  const e = makeEngine(db, mockHde({ staff: ONLINE }), { now: () => t });
  e.recover();
  assert.deepEqual(recentAudit(db, 10).map((r) => r.detail), ["30 суток назад"]);
});
