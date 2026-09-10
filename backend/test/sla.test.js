// Pre-SLA алярмы: приём сигналов диспетчера HDE, дедуп, разрешение владельца, стоп.
//
// Главное, что здесь проверяется, — цена в вызовах HDE. Таймер отдаёт сам HDE (правило
// «Минут от последнего ответа»), поэтому модуль обязан обходиться нулём вызовов, когда
// правило подставило owner_id, и ровно одним getTicket, когда не подставило. Стоп-сигнал
// приходит на КАЖДЫЙ ответ сотрудника в отделе — он не имеет права стоить вызова вообще.
import { test } from "node:test";
import assert from "node:assert/strict";
import { openDb, recentErrors, slaAlertActive, slaAlertsActiveForUser } from "../src/db.js";
import { createSlaAlerts } from "../src/sla.js";

function stubHde(over = {}) {
  const calls = [];
  return {
    calls,
    getTicket: async (id) => { calls.push(id); return { id, ownerId: "98", title: "Тема", statusId: "open" }; },
    isClosedStatus: (s) => s === "closed",
    ...over,
  };
}
function stubNotifier() {
  const published = [];
  return { published, publish: (e) => { published.push(e); return published.length; } };
}
function make(db, { hde = stubHde(), notifier = stubNotifier(), now = () => 1000, warnSec = 180, dedupSec = 600 } = {}) {
  return { sla: createSlaAlerts({ db, hde, notifier, now, warnSec, dedupSec }), hde, notifier };
}

test("owner_id из тела вебхука: ноль вызовов HDE, publish с дедлайном now + warnSec", async () => {
  const db = openDb(":memory:");
  const { sla, hde, notifier } = make(db);
  assert.equal(await sla.onPreSla("42", { owner_id: "98" }), "published");
  assert.equal(hde.calls.length, 0, "правило подставило владельца — идти в HDE незачем");
  assert.deepEqual(notifier.published, [
    { type: "pre_sla", ticketId: "42", userId: "98", title: "", deadlineTs: 1180, ts: 1000 },
  ]);
  assert.equal(slaAlertActive(db, "42", 0).deadline_ts, 1180, "persist-first: строка есть");
});

test("owner_id не подставлен (литерал): один getTicket, title из тикета, запись в errors", async () => {
  const db = openDb(":memory:");
  const { sla, hde, notifier } = make(db);
  assert.equal(await sla.onPreSla("42", { owner_id: "{owner_id}" }), "published");
  assert.deepEqual(hde.calls, ["42"], "ровно один вызов");
  assert.equal(notifier.published[0].userId, "98");
  assert.equal(notifier.published[0].title, "Тема");
  assert.ok(
    recentErrors(db, 10).some((e) => e.kind === "webhook" && /owner_id/.test(e.message)),
    "админ должен узнать, что плейсхолдер не работает"
  );
});

test("тикет без исполнителя и закрытый тикет — dropped, ничего не публикуется", async () => {
  const db = openDb(":memory:");
  const noOwner = stubHde({ getTicket: async () => ({ ownerId: null, title: "", statusId: "open" }) });
  const a = make(db, { hde: noOwner });
  assert.equal(await a.sla.onPreSla("42", {}), "dropped");
  assert.equal(a.notifier.published.length, 0);

  const closed = stubHde({ getTicket: async () => ({ ownerId: "98", title: "", statusId: "closed" }) });
  const b = make(db, { hde: closed });
  assert.equal(await b.sla.onPreSla("43", {}), "dropped");
  assert.equal(b.notifier.published.length, 0);
  assert.equal(slaAlertActive(db, "43", 0), undefined);
});

test("ошибка HDE: dropped, запись в errors, наружу не бросает", async () => {
  const db = openDb(":memory:");
  const boom = stubHde({ getTicket: async () => { const e = new Error("бюджет исчерпан"); e.code = "budget"; throw e; } });
  const { sla, notifier } = make(db, { hde: boom });
  assert.equal(await sla.onPreSla("42", {}), "dropped");
  assert.equal(notifier.published.length, 0);
  assert.ok(recentErrors(db, 10).some((e) => e.kind === "sla"));
});

test("дедуп: повтор внутри окна не публикует, после стопа — новый алярм", async () => {
  const db = openDb(":memory:");
  let t = 1000;
  const { sla, notifier } = make(db, { now: () => t });
  assert.equal(await sla.onPreSla("42", { owner_id: "98" }), "published");
  t = 1100;
  assert.equal(await sla.onPreSla("42", { owner_id: "98" }), "dup", "то же срабатывание правила");
  assert.equal(notifier.published.length, 1);

  assert.equal(sla.onStaffReply("42"), "cleared");
  t = 1200;
  assert.equal(await sla.onPreSla("42", { owner_id: "98" }), "published", "новый цикл ожидания — новый алярм");
  assert.equal(notifier.published.length, 3, "два pre_sla и один pre_sla_clear");
});

test("дедуп не держит дольше окна: алярм старше dedupSec живым не считается", async () => {
  const db = openDb(":memory:");
  let t = 1000;
  const { sla } = make(db, { now: () => t, dedupSec: 600 });
  await sla.onPreSla("42", { owner_id: "98" });
  t = 1000 + 601;
  assert.equal(await sla.onPreSla("42", { owner_id: "98" }), "published");
});

test("стоп: гасит алярм, публикует pre_sla_clear адресату, без алярма — noop и ноль вызовов HDE", async () => {
  const db = openDb(":memory:");
  const { sla, hde, notifier } = make(db);
  assert.equal(sla.onStaffReply("999"), "noop", "самый частый случай — ответ по тикету без алярма");
  assert.equal(notifier.published.length, 0);
  assert.equal(hde.calls.length, 0);

  await sla.onPreSla("42", { owner_id: "98" });
  assert.equal(sla.onStaffReply("42"), "cleared");
  assert.deepEqual(notifier.published[1], { type: "pre_sla_clear", ticketId: "42", userId: "98", ts: 1000 });
  assert.equal(slaAlertsActiveForUser(db, "98", 900).length, 0, "погашенный в догон не попадает");
  assert.equal(hde.calls.length, 0, "стоп-сигнал никогда не ходит в HDE");
});

test("сбой publish не мешает записи: строка в БД остаётся, ошибка в журнале", async () => {
  const db = openDb(":memory:");
  const bad = { publish: () => { throw new Error("сокет умер"); } };
  const { sla } = make(db, { notifier: bad });
  assert.equal(await sla.onPreSla("42", { owner_id: "98" }), "published");
  assert.ok(slaAlertActive(db, "42", 0), "догон отдаст этот алярм при следующем подключении");
  assert.ok(recentErrors(db, 10).some((e) => e.kind === "sla"));
});

test("мусорный owner_id в теле игнорируется и уходит в getTicket", async () => {
  const db = openDb(":memory:");
  const { sla, hde } = make(db);
  await sla.onPreSla("42", { owner_id: "0" });          // 0 = «нет исполнителя» в HDE
  await sla.onPreSla("43", { owner_id: "abc" });
  assert.deepEqual(hde.calls, ["42", "43"]);
});

// Жалоба в «Проблемы» уместна ровно в одном случае: поле в теле ЕСТЬ и не разбирается
// как id — значит плейсхолдер правила не работает и админу есть что чинить. Два других
// случая законны и повторяются вечно: "0" — «исполнитель снят с заявки» (правило всё
// подставило), отсутствие поля — админ убрал неработающий плейсхолдер, как советует
// README. Запись в них давала бы негасимую карточку «Настройки и метки» раз в час.
test("жалоба на owner_id — только при кривом значении: «0» и отсутствие поля молчат", async () => {
  const db = openDb(":memory:");
  const zero = make(db);
  await zero.sla.onPreSla("42", { owner_id: "0" });
  assert.deepEqual(zero.hde.calls, ["42"], "за владельцем всё равно идём");
  assert.equal(recentErrors(db, 10).filter((e) => /owner_id/.test(e.message)).length, 0, "«0» — не поломка");

  const db2 = openDb(":memory:");
  const absent = make(db2);
  await absent.sla.onPreSla("43", {});
  assert.deepEqual(absent.hde.calls, ["43"]);
  assert.equal(recentErrors(db2, 10).filter((e) => /owner_id/.test(e.message)).length, 0, "поля нет — жаловаться не на что");

  const db3 = openDb(":memory:");
  const literal = make(db3);
  await literal.sla.onPreSla("44", { owner_id: "{owner_id}" });
  assert.deepEqual(literal.hde.calls, ["44"]);
  assert.equal(recentErrors(db3, 10).filter((e) => /owner_id/.test(e.message)).length, 1, "плейсхолдер не сработал — админ должен узнать");
});

test("logLine пишет по строке на каждое решение", async () => {
  const db = openDb(":memory:");
  const lines = [];
  const sla = createSlaAlerts({ db, hde: stubHde(), notifier: stubNotifier(), now: () => 1000, logLine: (m) => lines.push(m) });
  await sla.onPreSla("42", { owner_id: "98" });
  await sla.onPreSla("42", { owner_id: "98" });
  sla.onStaffReply("42");
  assert.equal(lines.length, 3);
  assert.match(lines[0], /^pre_sla #42/);
  assert.match(lines[1], /^pre_sla_dup #42/);
  assert.match(lines[2], /^pre_sla_clear #42/);
});
