import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  openDb, getSetting, setSetting, addTask, pendingTasks, finishTask,
  touchOperator, lastAssignedMap, logResult, recentResults, handledRecently, assignedCountsSince, assignedSince, assignedForUserSince,
  queuePush, queueList, queueRemove, queueInc, inQueue, queueHasAny, logError, logErrorThrottled, recentErrors,
  getListSetting, seedListSetting, pruneOld, getShiftsForDates, usersWithShiftsInMonth, getShiftsMonth, replaceShiftsMonth, operatorIds,
  operatorsList, migrateLabels, lastCallMap, viaCountsSince,
  slaAlertActive, slaAlertInsert, slaAlertClear, slaAlertsActiveForUser, slaCountsSince,
  slaPendingUpsert, slaPendingGet, slaPendingDelete, slaPendingList,
  logAudit, recentAudit, knownUserName,
} from "../src/db.js";


// Ожидающий отсчёт: клиент ответил, показать предупреждение надо позже. PK по ticket_id,
// потому что повторный ответ клиента обнуляет отсчёт — иначе считали бы от первого.
test("sla_pending: upsert заменяет ожидание того же тикета", () => {
  const db = openDb(":memory:");
  slaPendingUpsert(db, { ticketId: "42", userId: "98", title: "Тема", department: "Оборудование", eventTs: 1000, deadlineTs: 2200, fireAt: 2020 });
  slaPendingUpsert(db, { ticketId: "42", userId: "98", title: "Тема", department: "Оборудование", eventTs: 1500, deadlineTs: 2700, fireAt: 2520 });
  assert.equal(slaPendingList(db).length, 1, "одна строка на тикет");
  const p = slaPendingGet(db, "42");
  assert.equal(p.fire_at, 2520, "взят последний ответ клиента");
  assert.equal(p.deadline_ts, 2700);
  assert.equal(p.department, "Оборудование");
});

test("sla_pending: delete возвращает признак «ожидание было», list сортирует по fire_at", () => {
  const db = openDb(":memory:");
  slaPendingUpsert(db, { ticketId: "b", userId: "1", eventTs: 100, deadlineTs: 800, fireAt: 620 });
  slaPendingUpsert(db, { ticketId: "a", userId: "1", eventTs: 100, deadlineTs: 500, fireAt: 320 });
  assert.deepEqual(slaPendingList(db).map((r) => r.ticket_id), ["a", "b"]);
  assert.equal(slaPendingDelete(db, "a"), 1);
  assert.equal(slaPendingDelete(db, "a"), 0, "повторное снятие ничего не делает");
  assert.equal(slaPendingGet(db, "a"), undefined);
});

test("pruneOld: чистит брошенные ожидания по event_ts", () => {
  const db = openDb(":memory:");
  slaPendingUpsert(db, { ticketId: "old", userId: "1", eventTs: 800, deadlineTs: 1400, fireAt: 1220 });
  slaPendingUpsert(db, { ticketId: "fresh", userId: "1", eventTs: 950, deadlineTs: 1550, fireAt: 1370 });
  assert.equal(pruneOld(db, 900).slaPending, 1);
  assert.deepEqual(slaPendingList(db).map((r) => r.ticket_id), ["fresh"]);
});

test("settings: дефолт и запись", () => {
  const db = openDb(":memory:");
  assert.equal(getSetting(db, "algorithm", "round_robin"), "round_robin");
  setSetting(db, "algorithm", "least_loaded");
  assert.equal(getSetting(db, "algorithm", "round_robin"), "least_loaded");
});

test("tasks: persist-first жизненный цикл", () => {
  const db = openDb(":memory:");
  const id = addTask(db, "42", 100);
  assert.equal(pendingTasks(db).length, 1);
  finishTask(db, id);
  assert.equal(pendingTasks(db).length, 0);
});

test("tasks: finishTask удаляет строку — таблица не растёт бесконечно", () => {
  const db = openDb(":memory:");
  const id = addTask(db, "42", 100);
  finishTask(db, id);
  // persist-first сохранён (pending восстанавливается), но завершённые не копятся:
  // после finishTask строки в tasks не остаётся вовсе.
  assert.equal(db.prepare("SELECT COUNT(*) c FROM tasks").get().c, 0);
});

test("queueHasAny: пусто → false, после push → true", () => {
  const db = openDb(":memory:");
  assert.equal(queueHasAny(db), false);
  queuePush(db, "1", 100);
  assert.equal(queueHasAny(db), true);
  queueRemove(db, "1");
  assert.equal(queueHasAny(db), false);
});

test("operators: touch и карта последних назначений", () => {
  const db = openDb(":memory:");
  touchOperator(db, "7", "Иван", 100);
  touchOperator(db, "7", "Иван", 200);
  assert.deepEqual(lastAssignedMap(db), { "7": 200 });
});

test("журнал: запись, чтение DESC, дедуп-окно", () => {
  const db = openDb(":memory:");
  logResult(db, { ticketId: "1", result: "queued" }, 100);
  logResult(db, { ticketId: "1", userId: "7", userName: "Иван", algorithm: "round_robin", result: "assigned" }, 200);
  const rows = recentResults(db, 10);
  assert.equal(rows[0].result, "assigned");
  assert.equal(rows[0].reason, "");
  assert.ok(handledRecently(db, "1", 150));
  assert.ok(!handledRecently(db, "1", 250));
  assert.ok(!handledRecently(db, "2", 0));
});

test("журнал: skipped_* не считается обработкой для дедупа", () => {
  const db = openDb(":memory:");
  logResult(db, { ticketId: "3", result: "skipped_has_owner" }, 100);
  assert.ok(!handledRecently(db, "3", 0));
});

test("openDb: вычищает старые записи «скип: выключено»", () => {
  const dir = mkdtempSync(join(tmpdir(), "hde-db-"));
  const file = join(dir, "t.sqlite");
  const db1 = openDb(file);
  logResult(db1, { ticketId: "3", result: "skipped_disabled" }, 100);
  logResult(db1, { ticketId: "3", result: "assigned" }, 200);
  db1.close();
  const db2 = openDb(file);
  assert.deepEqual(recentResults(db2, 10).map((r) => r.result), ["assigned"]);
  db2.close();
  rmSync(dir, { recursive: true, force: true });
});

// Старая схема помечала завершённую задачу state='done' и строку не удаляла; на проде
// таких накопилось 1878. Текущий finishTask удаляет строку, а мёртвый груз вычищаем
// при открытии базы — по образцу чистки skipped_disabled.
test("openDb: вычищает завершённые задачи старой схемы", () => {
  const dir = mkdtempSync(join(tmpdir(), "hde-db-"));
  const file = join(dir, "t.sqlite");
  const db1 = openDb(file);
  db1.prepare("INSERT INTO tasks(ticket_id, received_ts, state) VALUES('1', 100, 'done')").run();
  addTask(db1, "2", 200); // pending — переживает открытие (persist-first)
  db1.close();
  const db2 = openDb(file);
  assert.equal(db2.prepare("SELECT COUNT(*) c FROM tasks").get().c, 1);
  assert.deepEqual(pendingTasks(db2).map((t) => t.ticket_id), ["2"]);
  db2.close();
  rmSync(dir, { recursive: true, force: true });
});

test("очередь: FIFO, уникальность, attempts", () => {
  const db = openDb(":memory:");
  queuePush(db, "1", 100);
  queuePush(db, "2", 200);
  queuePush(db, "1", 300); // дубль игнорируется
  assert.deepEqual(queueList(db).map((r) => r.ticket_id), ["1", "2"]);
  assert.ok(inQueue(db, "1"));
  queueInc(db, "1");
  assert.equal(queueList(db)[0].attempts, 1);
  queueRemove(db, "1");
  assert.ok(!inQueue(db, "1"));
});

test("errors: журнал последних ошибок", () => {
  const db = openDb(":memory:");
  logError(db, "hde", "HTTP 500", 100);
  assert.equal(recentErrors(db, 5)[0].message, "HTTP 500");
});

// Конфиг-ошибки (кривая метка в правиле, противоречие в списках каналов) повторяются
// на КАЖДОМ вебхуке: без троттла одно сообщение занимает все 10 слотов recentErrors
// и вытесняет из «Проблем» всё остальное.
test("logErrorThrottled: одинаковое сообщение в окне пишется один раз", () => {
  const db = openDb(":memory:");
  assert.equal(logErrorThrottled(db, "webhook", "невалидная метка channel: Telegram", 1000, 3600), true);
  assert.equal(logErrorThrottled(db, "webhook", "невалидная метка channel: Telegram", 1001, 3600), false);
  assert.equal(logErrorThrottled(db, "webhook", "невалидная метка channel: Telegram", 4599, 3600), false);
  assert.equal(recentErrors(db, 10).length, 1);
});

test("logErrorThrottled: другое сообщение, другой kind и выход из окна пишутся", () => {
  const db = openDb(":memory:");
  logErrorThrottled(db, "webhook", "метка A", 1000, 3600);
  logErrorThrottled(db, "webhook", "метка B", 1001, 3600);        // другое сообщение
  logErrorThrottled(db, "settings", "метка A", 1002, 3600);       // другой kind
  logErrorThrottled(db, "webhook", "метка A", 1000 + 3601, 3600); // окно истекло
  assert.equal(recentErrors(db, 10).length, 4);
});

test("logErrorThrottled: длинное сообщение сравнивается после обрезки до 500", () => {
  const long = "x".repeat(600);
  const db = openDb(":memory:");
  assert.equal(logErrorThrottled(db, "webhook", long, 1000, 3600), true);
  assert.equal(logErrorThrottled(db, "webhook", long, 1001, 3600), false); // не «новое» из-за среза
  assert.equal(recentErrors(db, 10).length, 1);
});

test("listSetting: посев из csv только при отсутствии ключа", () => {
  const db = openDb(":memory:");
  seedListSetting(db, "exclude_users", "10, 20,");
  assert.deepEqual(getListSetting(db, "exclude_users"), [
    { id: "10", name: "" }, { id: "20", name: "" },
  ]);
  // пустой список — валидное состояние: повторный посев не должен его перетереть
  setSetting(db, "exclude_users", "[]");
  seedListSetting(db, "exclude_users", "10,20");
  assert.deepEqual(getListSetting(db, "exclude_users"), []);
});

test("listSetting: нет ключа или битый JSON → []", () => {
  const db = openDb(":memory:");
  assert.deepEqual(getListSetting(db, "pilot_users"), []);
  setSetting(db, "pilot_users", "{oops");
  assert.deepEqual(getListSetting(db, "pilot_users"), []);
});

test("pruneOld: удаляет старое из обеих таблиц, свежее оставляет", () => {
  const db = openDb(":memory:");
  logResult(db, { ticketId: "old", result: "assigned" }, 800);
  logResult(db, { ticketId: "fresh", result: "assigned" }, 950);
  logError(db, "task", "старая ошибка", 800);
  logError(db, "task", "свежая ошибка", 960);

  const removed = pruneOld(db, 900);

  assert.deepEqual(removed, { assignments: 1, errors: 1, shifts: 0, slaAlerts: 0, slaPending: 0, audit: 0 });
  const journal = recentResults(db, 10);
  assert.equal(journal.length, 1);
  assert.equal(journal[0].ticket_id, "fresh");
  const errs = recentErrors(db, 10);
  assert.equal(errs.length, 1);
  assert.equal(errs[0].message, "свежая ошибка");
});

test("recentResults: дефолтный лимит покрывает свыше 50 записей", () => {
  const db = openDb(":memory:");
  for (let i = 0; i < 60; i++) logResult(db, { ticketId: String(i), result: "assigned" }, 100 + i);
  assert.equal(recentResults(db).length, 60); // дефолт ≥ 500, а не 50
});

test("assignedCountsSince: считает только assigned в окне, группирует по user", () => {
  const db = openDb(":memory:");
  logResult(db, { ticketId: "1", userId: "7", result: "assigned" }, 100);
  logResult(db, { ticketId: "2", userId: "7", result: "assigned" }, 200);
  logResult(db, { ticketId: "3", userId: "8", result: "assigned" }, 150);
  logResult(db, { ticketId: "4", userId: "7", result: "queued" }, 250);   // не assigned — игнор
  logResult(db, { ticketId: "5", userId: "9", result: "assigned" }, 50);  // до окна — игнор
  assert.deepEqual(assignedCountsSince(db, 100), { "7": 2, "8": 1 });
});

test("assignedSince: сырые assigned в окне, по возрастанию ts (для батча очереди)", () => {
  const db = openDb(":memory:");
  logResult(db, { ticketId: "1", userId: "7", result: "assigned" }, 200);
  logResult(db, { ticketId: "2", userId: "8", result: "assigned" }, 100);
  logResult(db, { ticketId: "3", userId: "9", result: "queued" }, 150);   // не assigned — игнор
  logResult(db, { ticketId: "4", userId: "7", result: "assigned" }, 50);   // до окна — игнор
  assert.deepEqual(assignedSince(db, 100).map(({ user_id, ts }) => ({ user_id, ts })), [
    { user_id: "8", ts: 100 }, { user_id: "7", ts: 200 },
  ]);
});

test("assignedForUserSince: только assigned этого юзера в окне, по возрастанию ts", () => {
  const db = openDb(":memory:");
  logResult(db, { ticketId: "10", userId: "7", result: "assigned" }, 100);
  logResult(db, { ticketId: "11", userId: "8", result: "assigned" }, 150); // другой юзер
  logResult(db, { ticketId: "12", userId: "7", result: "queued" }, 160);   // не assigned
  logResult(db, { ticketId: "13", userId: "7", result: "assigned" }, 50);  // до окна
  logResult(db, { ticketId: "14", userId: "7", result: "assigned" }, 200);
  const rows = assignedForUserSince(db, "7", 100);
  assert.deepEqual(rows.map((r) => r.ticket_id), ["10", "14"]);
  assert.deepEqual(rows.map((r) => r.ts), [100, 200]);
});

test("догон из журнала отдаёт тип обращения", () => {
  const db = openDb(":memory:");
  logResult(db, { ticketId: "10", userId: "5", result: "assigned", kind: "call" }, 900);
  const rows = assignedForUserSince(db, "5", 0);
  assert.equal(rows[0].kind, "call");
});

test("shifts: replaceShiftsMonth пишет месяц и заменяет его целиком; vacation без времени", () => {
  const db = openDb(":memory:");
  replaceShiftsMonth(db, "2026-07", [
    { userId: "1", date: "2026-07-01", type: "shift", start: "09:00", end: "18:00" },
    { userId: "2", date: "2026-07-01", type: "vacation", start: null, end: null },
  ]);
  let rows = getShiftsMonth(db, "2026-07");
  assert.equal(rows.length, 2);
  assert.equal(rows[1].type, "vacation");
  assert.equal(rows[1].start, null);
  // повторная запись месяца стирает прежнее содержимое (bulk-замена, не merge)
  replaceShiftsMonth(db, "2026-07", [
    { userId: "1", date: "2026-07-02", type: "shift", start: "20:00", end: "08:00" },
  ]);
  rows = getShiftsMonth(db, "2026-07");
  assert.equal(rows.length, 1);
  assert.equal(rows[0].date, "2026-07-02");
  assert.equal(rows[0].end, "08:00"); // ночная: end <= start хранится как есть
});

test("shifts: getShiftsForDates отдаёт только запрошенные даты, usersWithShiftsInMonth — множество за месяц", () => {
  const db = openDb(":memory:");
  replaceShiftsMonth(db, "2026-07", [
    { userId: "1", date: "2026-07-14", type: "shift", start: "09:00", end: "18:00" },
    { userId: "2", date: "2026-07-13", type: "shift", start: "20:00", end: "08:00" },
    { userId: "3", date: "2026-07-20", type: "shift", start: "09:00", end: "18:00" },
  ]);
  const rows = getShiftsForDates(db, ["2026-07-14", "2026-07-13"]);
  assert.equal(rows.length, 2);
  const m = usersWithShiftsInMonth(db, "2026-07");
  assert.deepEqual([...m].sort(), ["1", "2", "3"]);
  assert.equal(usersWithShiftsInMonth(db, "2026-08").size, 0);
});

test("shifts: pruneOld с границей месяца чистит прошлое, не трогает текущее и будущее", () => {
  const db = openDb(":memory:");
  replaceShiftsMonth(db, "2026-05", [{ userId: "1", date: "2026-05-10", type: "shift", start: "09:00", end: "18:00" }]);
  replaceShiftsMonth(db, "2026-06", [{ userId: "1", date: "2026-06-10", type: "shift", start: "09:00", end: "18:00" }]);
  replaceShiftsMonth(db, "2026-07", [{ userId: "1", date: "2026-07-10", type: "shift", start: "09:00", end: "18:00" }]);
  const r = pruneOld(db, 0, "2026-06-01"); // первое число прошлого месяца
  assert.equal(r.shifts, 1); // май удалён
  assert.equal(getShiftsMonth(db, "2026-06").length, 1);
  assert.equal(getShiftsMonth(db, "2026-07").length, 1);
  // без третьего аргумента смены не трогаются (обратная совместимость)
  assert.equal(pruneOld(db, 0).shifts, 0);
});

test("operatorIds: все user_id из operators", () => {
  const db = openDb(":memory:");
  touchOperator(db, "7", "Анна", 100);
  touchOperator(db, "9", "Борис", 200);
  assert.deepEqual(operatorIds(db).sort(), ["7", "9"]);
});

test("operatorsList: id и имена операторов", () => {
  const db = openDb(":memory:");
  touchOperator(db, "7", "Анна", 100);
  touchOperator(db, "9", "", 200);
  const list = operatorsList(db).sort((a, b) => a.user_id.localeCompare(b.user_id));
  assert.deepEqual(list, [{ user_id: "7", name: "Анна" }, { user_id: "9", name: "" }]);
});

test("миграция добавляет channel/kind в базу, созданную прежней схемой", () => {
  const db = openDb(":memory:");
  // Имитируем прежнюю схему: удаляем колонки, пересоздав таблицу без них.
  db.exec(`DROP TABLE tasks;
    CREATE TABLE tasks (id INTEGER PRIMARY KEY AUTOINCREMENT, ticket_id TEXT NOT NULL,
      received_ts INTEGER NOT NULL, state TEXT NOT NULL DEFAULT 'pending');`);
  db.prepare("INSERT INTO tasks(ticket_id, received_ts) VALUES('1', 100)").run();
  migrateLabels(db); // идемпотентно: второй вызов ничего не делает
  migrateLabels(db);
  const row = db.prepare("SELECT * FROM tasks WHERE ticket_id = '1'").get();
  assert.equal(row.channel, "");
  assert.equal(row.kind, "");
});

test("addTask и queuePush сохраняют метки, pendingTasks и queueList их отдают", () => {
  const db = openDb(":memory:");
  addTask(db, "10", 100, { channel: "tg", kind: "call" });
  addTask(db, "11", 100);
  queuePush(db, "10", 100, { channel: "tg", kind: "call" });
  const tasks = pendingTasks(db);
  assert.deepEqual(tasks.map((t) => [t.ticket_id, t.channel, t.kind]),
    [["10", "tg", "call"], ["11", "", ""]]);
  const q = queueList(db);
  assert.deepEqual([q[0].channel, q[0].kind], ["tg", "call"]);
});

// Единственный доступный индикатор здоровья внешнего ИИ-звена (n8n): у него нет ни
// метрик, ни health-эндпоинта, а учётка HDE общая с плагином. Значит судить можно
// только по нашему потоку: сколько раздач всего и сколько из них дошло страховкой.
test("viaCountsSince: всего назначений за окно и сколько из них страховкой", () => {
  const db = openDb(":memory:");
  logResult(db, { ticketId: "1", result: "assigned" }, 100);
  logResult(db, { ticketId: "2", result: "assigned", via: "fallback" }, 200);
  logResult(db, { ticketId: "3", result: "queued", via: "fallback" }, 200);   // не assigned
  logResult(db, { ticketId: "4", result: "assigned", via: "fallback" }, 50);  // вне окна
  assert.deepEqual(viaCountsSince(db, 100), { total: 2, fallback: 1 });
  assert.deepEqual(viaCountsSince(db, 0), { total: 3, fallback: 2 });
  assert.deepEqual(viaCountsSince(db, 9999), { total: 0, fallback: 0 });
});

// via едет тем же путём, что channel/kind: решение о нём может состояться после
// прохода очереди или после рестарта, когда тела исходного вебхука уже нет.
test("метка via хранится в tasks, queue и assignments, дефолт — пусто", () => {
  const db = openDb(":memory:");
  for (const t of ["tasks", "queue", "assignments"]) {
    const cols = db.prepare(`PRAGMA table_info(${t})`).all().map((c) => c.name);
    assert.ok(cols.includes("via"), `${t}.via отсутствует`);
  }
  addTask(db, "10", 100, { channel: "other", via: "fallback" });
  addTask(db, "11", 100);
  queuePush(db, "10", 100, { channel: "other", via: "fallback" });
  logResult(db, { ticketId: "10", result: "assigned", via: "fallback" }, 100);
  logResult(db, { ticketId: "11", result: "assigned" }, 100);
  assert.deepEqual(pendingTasks(db).map((t) => t.via), ["fallback", ""]);
  assert.equal(queueList(db)[0].via, "fallback");
  assert.deepEqual(recentResults(db, 2).map((r) => r.via), ["", "fallback"]);
});

test("logResult пишет метки в журнал", () => {
  const db = openDb(":memory:");
  logResult(db, { ticketId: "10", userId: "5", result: "assigned", channel: "tg", kind: "call" }, 100);
  const r = recentResults(db, 1)[0];
  assert.equal(r.channel, "tg");
  assert.equal(r.kind, "call");
});

test("lastCallMap отдаёт время последнего звонка по сотрудникам", () => {
  const db = openDb(":memory:");
  logResult(db, { ticketId: "1", userId: "5", result: "assigned", kind: "call" }, 100);
  logResult(db, { ticketId: "2", userId: "5", result: "assigned", kind: "call" }, 300);
  logResult(db, { ticketId: "3", userId: "6", result: "assigned", kind: "chat" }, 400);
  logResult(db, { ticketId: "4", userId: "7", result: "queued", kind: "call" }, 500);
  assert.deepEqual(lastCallMap(db, 0), { 5: 300 });
});

test("lastCallMap уважает окно", () => {
  const db = openDb(":memory:");
  logResult(db, { ticketId: "1", userId: "5", result: "assigned", kind: "call" }, 100);
  assert.deepEqual(lastCallMap(db, 200), {});
});

test("sla_alerts: insert + слепок живого алярма по тикету", () => {
  const db = openDb(":memory:");
  slaAlertInsert(db, { ticketId: "42", userId: "98", title: "Тема", firedTs: 1000, deadlineTs: 1180 });
  const a = slaAlertActive(db, "42", 400);
  assert.equal(a.user_id, "98");
  assert.equal(a.deadline_ts, 1180);
  assert.equal(a.cleared_ts, null);
  assert.equal(slaAlertActive(db, "43", 400), undefined, "чужой тикет не находится");
});

test("sla_alerts: погашенный и слишком старый алярм живыми не считаются", () => {
  const db = openDb(":memory:");
  slaAlertInsert(db, { ticketId: "42", userId: "98", title: "", firedTs: 1000, deadlineTs: 1180 });
  assert.ok(slaAlertActive(db, "42", 400), "пока живой");
  slaAlertClear(db, "42", 1100);
  assert.equal(slaAlertActive(db, "42", 400), undefined, "погашенный — не живой");

  slaAlertInsert(db, { ticketId: "77", userId: "98", title: "", firedTs: 1000, deadlineTs: 1180 });
  assert.equal(slaAlertActive(db, "77", 1500), undefined, "старше окна дедупа — не живой");
});

test("sla_alerts: clear возвращает адресатов и гасит только непогашенные", () => {
  const db = openDb(":memory:");
  slaAlertInsert(db, { ticketId: "42", userId: "98", title: "", firedTs: 1000, deadlineTs: 1180 });
  assert.deepEqual(slaAlertClear(db, "42", 1100).map((r) => r.user_id), ["98"]);
  assert.deepEqual(slaAlertClear(db, "42", 1150), [], "повторный стоп — некого уведомлять");
  assert.deepEqual(slaAlertClear(db, "999", 1150), [], "неизвестный тикет — тишина");
});

// Граница теперь по возрасту алярма (fired_ts), а не по дедлайну: отсчёт висит, пока в
// тикете не ответят, и после нуля он так же актуален — истёкший тоже восстанавливается.
// Отсекаются погашенные, чужие и те, что старше границы (её задаёт вызывающий; точный
// отбор по дедлайну — SLA_STALE_SEC в app.js, здесь только грубая граница по возрасту).
test("sla_alerts: догон отдаёт непогашенные не старше границы, включая истёкшие", () => {
  const db = openDb(":memory:");
  slaAlertInsert(db, { ticketId: "1", userId: "98", title: "A", firedTs: 1000, deadlineTs: 1180 });
  slaAlertInsert(db, { ticketId: "2", userId: "98", title: "B", firedTs: 950, deadlineTs: 1130 });  // истёкший
  slaAlertInsert(db, { ticketId: "3", userId: "98", title: "C", firedTs: 1000, deadlineTs: 1200 });
  slaAlertInsert(db, { ticketId: "4", userId: "77", title: "D", firedTs: 1000, deadlineTs: 1200 }); // чужой
  slaAlertInsert(db, { ticketId: "5", userId: "98", title: "E", firedTs: 800, deadlineTs: 980 });   // старше границы
  slaAlertClear(db, "3", 1050);                                                                    // погашен
  const rows = slaAlertsActiveForUser(db, "98", 900);
  assert.deepEqual(rows.map((r) => r.ticket_id), ["2", "1"], "порядок — по дедлайну");
  assert.equal(rows[1].title, "A");
});

test("sla_alerts: счётчики за сутки", () => {
  const db = openDb(":memory:");
  slaAlertInsert(db, { ticketId: "1", userId: "98", title: "", firedTs: 1000, deadlineTs: 1180 });
  slaAlertInsert(db, { ticketId: "2", userId: "98", title: "", firedTs: 1000, deadlineTs: 1180 });
  slaAlertInsert(db, { ticketId: "3", userId: "98", title: "", firedTs: 100, deadlineTs: 280 }); // вне окна
  slaAlertClear(db, "1", 1100);
  assert.deepEqual(slaCountsSince(db, 500), { fired: 2, cleared: 1 });
});

test("pruneOld: чистит и sla_alerts по fired_ts", () => {
  const db = openDb(":memory:");
  slaAlertInsert(db, { ticketId: "1", userId: "98", title: "", firedTs: 100, deadlineTs: 280 });
  slaAlertInsert(db, { ticketId: "2", userId: "98", title: "", firedTs: 1000, deadlineTs: 1180 });
  const removed = pruneOld(db, 900);
  assert.equal(removed.slaAlerts, 1);
  assert.equal(db.prepare("SELECT COUNT(*) c FROM sla_alerts").get().c, 1);
});

test("settings_audit: запись изменения и выдача свежими сверху", () => {
  const db = openDb(":memory:");
  logAudit(db, { actorId: "65", actorName: "Игорь", action: "settings", detail: "Раздача: вкл → выкл" }, 100);
  logAudit(db, { actorId: "", actorName: "", action: "schedule_import_auto", detail: "2026-09: +3 ~0 −1" }, 200);
  const rows = recentAudit(db, 10);
  assert.equal(rows.length, 2);
  assert.equal(rows[0].action, "schedule_import_auto");
  assert.deepEqual(
    { ts: rows[1].ts, actor_id: rows[1].actor_id, actor_name: rows[1].actor_name, detail: rows[1].detail },
    { ts: 100, actor_id: "65", actor_name: "Игорь", detail: "Раздача: вкл → выкл" },
  );
});

test("pruneOld: журнал изменений чистится своим порогом, а не 7-дневным", () => {
  const db = openDb(":memory:");
  logAudit(db, { actorId: "1", action: "settings", detail: "старое" }, 100);
  logAudit(db, { actorId: "1", action: "settings", detail: "свежее" }, 850);
  // Журнал назначений режется по 900, а записи «кто что менял» — только старше 500.
  assert.equal(pruneOld(db, 900, undefined, 500).audit, 1);
  assert.deepEqual(recentAudit(db, 10).map((r) => r.detail), ["свежее"]);
});

test("knownUserName: имя из operators, затем из списков настроек, иначе пусто", () => {
  const db = openDb(":memory:");
  touchOperator(db, "37089", "Евгений Никитенко", 1);
  setSetting(db, "exclude_users", JSON.stringify([{ id: "65", name: "Игорь Пискунов" }]));
  assert.equal(knownUserName(db, "37089"), "Евгений Никитенко");
  assert.equal(knownUserName(db, "65"), "Игорь Пискунов");
  assert.equal(knownUserName(db, "999"), "");
  assert.equal(knownUserName(db, ""), "");
});
