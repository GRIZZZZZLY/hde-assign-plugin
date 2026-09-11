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
function make(db, { hde = stubHde(), notifier = stubNotifier(), now = () => 1000, warnSec = 180, dedupSec = 600, slaReplySec = 600, replyMap = {} } = {}) {
  return { sla: createSlaAlerts({ db, hde, notifier, now, warnSec, dedupSec, slaReplySec, replyMap }), hde, notifier };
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

// Планировщик правил «Минут от последнего …» в HDE проверяет условия раз в ~5 минут
// (замер 2026-09-11 по правилу 9: срабатывания в :10/:20/:35/:40 с секундами :53–:00,
// задержка сверх порога до 3,9 мин). Значит момент доставки сигнала НЕ равен моменту
// события, и дедлайн, посчитанный от доставки, врал бы ровно на эту задержку: тост
// показывал бы «осталось 3 минуты», когда SLA уже сгорел. Поэтому дедлайн считается от
// {last_post_date} — времени последнего ответа, которое подставляет само правило.
test("дедлайн считается от last_post_date, а не от момента доставки", async () => {
  const db = openDb(":memory:");
  // 11.09.2026 09:36 МСК = 06:36 UTC; slaReplySec 600 → дедлайн 09:46 МСК.
  const eventTs = Math.floor(Date.UTC(2026, 8, 11, 6, 36, 0) / 1000);
  const lateTs = eventTs + 7 * 60 + 50; // сигнал доставлен на 7:50 позже события
  const { sla, notifier } = make(db, { now: () => lateTs, warnSec: 180, slaReplySec: 600 });
  assert.equal(await sla.onPreSla("42", { owner_id: "98", last_post_date: "11.09.2026 09:36" }), "published");
  assert.equal(notifier.published[0].deadlineTs, eventTs + 600, "дедлайн = ответ клиента + SLA");
  assert.ok(notifier.published[0].deadlineTs < lateTs + 180,
    "от доставки дедлайн был бы дальше — значит взяли именно событие");
});

test("last_post_date в прошлом: дедлайн уже истёк, алярм всё равно публикуется", async () => {
  const db = openDb(":memory:");
  const eventTs = Math.floor(Date.UTC(2026, 8, 11, 6, 36, 0) / 1000);
  const veryLate = eventTs + 20 * 60; // сигнал опоздал сильнее, чем длится SLA
  const { sla, notifier } = make(db, { now: () => veryLate, slaReplySec: 600 });
  assert.equal(await sla.onPreSla("42", { owner_id: "98", last_post_date: "11.09.2026 09:36" }), "published");
  const ev = notifier.published[0];
  assert.equal(ev.deadlineTs, eventTs + 600);
  assert.ok(ev.deadlineTs < veryLate, "дедлайн в прошлом — клиент покажет «истёк», а не фальшивый остаток");
});

test("битая или пустая дата: fallback на now + warnSec, заявка не теряется", async () => {
  const db = openDb(":memory:");
  for (const bad of ["{last_post_date}", "", "не дата", "31.02.2026 99:99", undefined]) {
    const { sla, notifier } = make(db, { now: () => 1000, warnSec: 180, slaReplySec: 600 });
    const body = { owner_id: "98" };
    if (bad !== undefined) body.last_post_date = bad;
    assert.equal(await sla.onPreSla(String(Math.random()).slice(2, 8), body), "published", `bad=${bad}`);
    assert.equal(notifier.published[0].deadlineTs, 1180, `fallback для bad=${bad}`);
  }
});

// Диагностика: если дата пришла, но не разобралась, админ должен узнать сырое значение —
// иначе «дедлайн по fallback» выглядит как норма, и причину не установить никогда.
test("нераспознанная дата попадает в «Проблемы» с сырым значением, а пустая — молчит", async () => {
  const db = openDb(":memory:");
  const { sla } = make(db, { now: () => 1000 });
  await sla.onPreSla("42", { owner_id: "98", last_post_date: "2026-09-11T09:36:00Z" });
  const err = recentErrors(db, 10).find((e) => /last_post_date/.test(e.message));
  assert.ok(err, "жалоба записана");
  assert.match(err.message, /2026-09-11T09:36:00Z/, "сырое значение видно админу");

  const db2 = openDb(":memory:");
  const b = make(db2, { now: () => 1000 });
  await b.sla.onPreSla("43", { owner_id: "98" });                      // поля нет вовсе
  await b.sla.onPreSla("44", { owner_id: "98", last_post_date: "" });   // пустое
  assert.equal(recentErrors(db2, 10).filter((e) => /last_post_date/.test(e.message)).length, 0,
    "про отсутствующее поле не жалуемся");
});

// Живой формат диспетчера: время ПЕРВЫМ, с секундами («11:26:26 11.09.2026», проверено
// 2026-09-11 на проде). Обратный порядок оставлен для совместимости с другими местами HDE.
// SLA на ответ в инсталляции разный: «Отдел поддержки» — 10 минут, «Оборудование» и
// «Вторая линия» — 20 (проверено по sla_policies 2026-09-11). Считая всем 10, плагин
// показывал оборудованию «истёк» за десять минут до реального сгорания.
test("длина SLA берётся по департаменту из тела вебхука", async () => {
  const eventTs = Math.floor(Date.UTC(2026, 8, 11, 8, 41, 47) / 1000); // 11:41:47 МСК
  const MAP = { "отдел поддержки": 600, "оборудование": 1200, "вторая линия": 1200 };
  const cases = [
    ["Оборудование", 1200],
    ["оборудование ", 1200],   // регистр и пробелы не важны: подставляется имя как есть
    ["Отдел поддержки", 600],
    ["Неизвестный отдел", 600], // дефолт: лучше занизить остаток, чем промолчать
    [undefined, 600],
  ];
  for (const [dept, sec] of cases) {
    const db = openDb(":memory:");
    const { sla, notifier } = make(db, { now: () => eventTs + 60, slaReplySec: 600, replyMap: MAP });
    const body = { owner_id: "98", last_post_date: "11:41:47 11.09.2026" };
    if (dept !== undefined) body.department = dept;
    await sla.onPreSla("42", body);
    assert.equal(notifier.published[0].deadlineTs, eventTs + sec, `департамент «${dept}» → SLA ${sec}с`);
  }
});

test("карта SLA не ломает fallback: без даты дедлайн по-прежнему now + warnSec", async () => {
  const db = openDb(":memory:");
  const { sla, notifier } = make(db, { now: () => 1000, warnSec: 180, replyMap: { "оборудование": 1200 } });
  await sla.onPreSla("42", { owner_id: "98", department: "Оборудование" });
  assert.equal(notifier.published[0].deadlineTs, 1180);
});

test("last_post_date: принимается и «время первым», и «дата первой»", async () => {
  const eventTs = Math.floor(Date.UTC(2026, 8, 11, 8, 26, 26) / 1000); // 11:26:26 МСК
  for (const raw of ["11:26:26 11.09.2026", "11.09.2026 11:26:26"]) {
    const db = openDb(":memory:");
    const { sla, notifier } = make(db, { now: () => eventTs + 500, slaReplySec: 600 });
    assert.equal(await sla.onPreSla("42", { owner_id: "98", last_post_date: raw }), "published", raw);
    assert.equal(notifier.published[0].deadlineTs, eventTs + 600, `дедлайн для «${raw}»`);
    assert.equal(recentErrors(db, 10).filter((e) => /last_post_date/.test(e.message)).length, 0,
      `жалобы быть не должно: «${raw}»`);
  }
});

test("last_post_date без секунд тоже разбирается", async () => {
  const db = openDb(":memory:");
  const eventTs = Math.floor(Date.UTC(2026, 8, 11, 8, 26, 0) / 1000); // 11:26:00 МСК
  const { sla, notifier } = make(db, { now: () => eventTs + 400, slaReplySec: 600 });
  await sla.onPreSla("42", { owner_id: "98", last_post_date: "11:26 11.09.2026" });
  assert.equal(notifier.published[0].deadlineTs, eventTs + 600);
});

test("last_post_date: несуществующая дата не превращается в соседний месяц", async () => {
  const db = openDb(":memory:");
  const { sla, notifier } = make(db, { now: () => 1000, warnSec: 180, slaReplySec: 600 });
  await sla.onPreSla("42", { owner_id: "98", last_post_date: "10:00:00 31.02.2026" });
  assert.equal(notifier.published[0].deadlineTs, 1180, "битая дата → fallback, а не 3 марта");
});

test("last_post_date разбирается как МСК, а не как UTC", async () => {
  const db = openDb(":memory:");
  const { sla, notifier } = make(db, { now: () => Math.floor(Date.UTC(2026, 8, 11, 6, 40, 0) / 1000), slaReplySec: 600 });
  await sla.onPreSla("42", { owner_id: "98", last_post_date: "11.09.2026 09:36" });
  // 09:36 МСК = 06:36 UTC; если бы разбирали как UTC, дедлайн ушёл бы на три часа вперёд.
  assert.equal(notifier.published[0].deadlineTs, Math.floor(Date.UTC(2026, 8, 11, 6, 46, 0) / 1000));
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
