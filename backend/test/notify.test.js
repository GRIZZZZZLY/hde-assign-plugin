import { test } from "node:test";
import assert from "node:assert/strict";
import { createNotifier } from "../src/notify.js";

// Мок res: копит записанные строки.
function mockRes() {
  return { chunks: [], ended: false, write(s) { this.chunks.push(s); return true; }, end() { this.ended = true; } };
}
function payloads(res) {
  // Возвращает распарсенные data-события (без heartbeat-комментариев).
  return res.chunks.join("").split("\n\n").filter(Boolean)
    .map((block) => {
      const line = block.split("\n").find((l) => l.startsWith("data: "));
      return line ? JSON.parse(line.slice(6)) : null;
    }).filter(Boolean);
}

test("publish доставляет событие только подписчику с тем же userId", () => {
  const n = createNotifier({ now: () => 1000 });
  const a = mockRes(), b = mockRes();
  n.subscribe(a, "7");
  n.subscribe(b, "8");
  n.publish({ ticketId: "42", userId: "7", title: "Тест" });
  assert.deepEqual(payloads(a).map((e) => e.ticketId), ["42"]);
  assert.deepEqual(payloads(b), []); // чужому не ушло
});

test("событие несёт ticketId, userId, title, kind, ts и монотонный id", () => {
  const n = createNotifier({ now: () => 1234 });
  const a = mockRes();
  n.subscribe(a, "7");
  const id1 = n.publish({ ticketId: "1", userId: "7", title: "A" });
  const id2 = n.publish({ ticketId: "2", userId: "7", title: "B" });
  assert.equal(id2, id1 + 1);
  const evs = payloads(a);
  assert.deepEqual(evs[0], { ticketId: "1", userId: "7", title: "A", kind: "", ts: 1234 });
  assert.ok(a.chunks.join("").includes("id: " + id1 + "\n"));
});

// Проверяем именно записанный в сокет ФРЕЙМ, а не аргумент publish: kind терялся
// на сериализации, и стабовые проверки в engine.test.js этого не видели.
test("kind доезжает до фрейма, отданного в сокет", () => {
  const n = createNotifier({ now: () => 1000 });
  const a = mockRes();
  n.subscribe(a, "7");
  n.publish({ ticketId: "42", userId: "7", title: "Тест", kind: "call" });
  assert.ok(a.chunks.join("").includes('"kind":"call"'), "в теле фрейма должен быть kind");
  assert.equal(payloads(a)[0].kind, "call");
});

test("событие без kind даёт kind: \"\" (старые данные и вебхуки без метки)", () => {
  const n = createNotifier({ now: () => 1000 });
  const a = mockRes();
  n.subscribe(a, "7");
  n.publish({ ticketId: "42", userId: "7", title: "Тест" });
  assert.equal(payloads(a)[0].kind, ""); // notify.html сравнивает с "call" — "" даёт прежний текст
});

test("replay из буфера тоже несёт kind (реконнект не теряет значок звонка)", () => {
  const n = createNotifier({ now: () => 1000 });
  const id1 = n.publish({ ticketId: "1", userId: "7", title: "A", kind: "call" });
  const late = mockRes();
  n.subscribe(late, "7", id1 - 1);
  assert.equal(payloads(late)[0].kind, "call");
});

test("replay из буфера: события с id > lastEventId и тем же userId", () => {
  const n = createNotifier({ now: () => 1000 });
  const early = mockRes();
  n.subscribe(early, "7");
  const id1 = n.publish({ ticketId: "1", userId: "7", title: "A" });
  const id2 = n.publish({ ticketId: "2", userId: "7", title: "B" });
  n.publish({ ticketId: "3", userId: "9", title: "C" }); // чужой — в replay не попадёт
  const late = mockRes();
  n.subscribe(late, "7", id1); // реконнект: видел до id1
  assert.deepEqual(payloads(late).map((e) => e.ticketId), ["2"]); // только id2
  assert.equal(id2, id1 + 1);
});

// Replay — это ПРОПУЩЕННОЕ, а не «прямо сейчас». Пока фрейм буфера отдавался
// байт-в-байт таким, каким уходил живьём, клиент не мог их различить и рисовал N
// отдельных тостов «Тикет #N назначен вам» — при обрыве шире буфера они были
// сколь угодно старыми (инцидент 2026-09-08: 45 минут). Метка catchup сворачивает
// пачку в одну сводку и звенит один раз.
test("replay помечен catchup, живое событие — нет", () => {
  const n = createNotifier({ now: () => 1000 });
  const live = mockRes();
  n.subscribe(live, "7");
  const id1 = n.publish({ ticketId: "1", userId: "7", title: "A" });
  assert.equal(payloads(live)[0].catchup, undefined, "живое событие случилось сейчас");

  const late = mockRes();
  n.subscribe(late, "7", id1 - 1);
  assert.equal(payloads(late)[0].catchup, true, "то же событие в replay — уже пропущенное");
});

test("replay ограничен окном догона: события старше minTs не отдаются", () => {
  let t = 1000;
  const n = createNotifier({ now: () => t });
  const old = n.publish({ ticketId: "old", userId: "7", title: "" });
  t = 2000;
  n.publish({ ticketId: "new", userId: "7", title: "" });
  const late = mockRes();
  n.subscribe(late, "7", old - 1, 1500); // окно начинается позже старого события
  assert.deepEqual(payloads(late).map((e) => e.ticketId), ["new"],
    "иначе после долгого обрыва старое приезжает как свежее");
});

test("replay без minTs отдаёт всё, что в буфере (совместимость вызова)", () => {
  const n = createNotifier({ now: () => 1000 });
  const id1 = n.publish({ ticketId: "1", userId: "7", title: "" });
  const late = mockRes();
  n.subscribe(late, "7", id1 - 1);
  assert.deepEqual(payloads(late).map((e) => e.ticketId), ["1"]);
});

test("отписка: после unsubscribe события не приходят, size уменьшается", () => {
  const n = createNotifier({ now: () => 1000 });
  const a = mockRes();
  const unsub = n.subscribe(a, "7");
  assert.equal(n.size(), 1);
  unsub();
  assert.equal(n.size(), 0);
  n.publish({ ticketId: "42", userId: "7", title: "X" });
  assert.deepEqual(payloads(a), []);
});

test("cap подписчиков: сверх лимита subscribe возвращает null", () => {
  const n = createNotifier({ now: () => 1000, maxSubscribers: 2 });
  assert.ok(n.subscribe(mockRes(), "1"));
  assert.ok(n.subscribe(mockRes(), "2"));
  assert.equal(n.subscribe(mockRes(), "3"), null);
});

// Прод 13.09.2026: 100 слотов держали записи, у которых браузер давно ушёл (nginx не
// закрыл upstream, поэтому ни close, ни ошибки write не случилось), и живые агенты
// получали res.end() сразу после retry — 15113 отказов за сутки, реконнект каждые 3 сек.
// Новый поток того же userId — доказательство, что прежний мёртв: EventSource одной
// вкладки не открывает второй поток, не закрыв первый.
test("новый поток агента вытесняет его же старые сверх maxPerUser", () => {
  const n = createNotifier({ now: () => 1000, maxPerUser: 2 });
  const first = mockRes(), second = mockRes(), third = mockRes();
  n.subscribe(first, "7");
  n.subscribe(second, "7");
  n.subscribe(third, "7");
  assert.equal(n.size(), 2, "у агента остаётся не больше maxPerUser потоков");
  assert.ok(first.ended, "самый старый поток закрыт, а не брошен висеть");
  assert.ok(!second.ended && !third.ended, "свежие потоки живы");
  n.publish({ ticketId: "1", userId: "7", title: "" });
  assert.deepEqual(payloads(third).map((e) => e.ticketId), ["1"]);
  assert.deepEqual(payloads(first), [], "вытесненному больше не пишем");
});

test("вытеснение освобождает место под полным cap: агент не получает отказ", () => {
  const n = createNotifier({ now: () => 1000, maxSubscribers: 2, maxPerUser: 1 });
  const stale = mockRes();
  assert.ok(n.subscribe(stale, "7"));
  assert.ok(n.subscribe(mockRes(), "8"));
  const fresh = mockRes();
  assert.ok(n.subscribe(fresh, "7"), "вернувшийся агент подключается, а не отбивается");
  assert.ok(stale.ended);
  assert.equal(n.size(), 2);
});

test("вытеснение считает только своего агента, чужие потоки не трогает", () => {
  const n = createNotifier({ now: () => 1000, maxPerUser: 1 });
  const other = mockRes();
  n.subscribe(other, "8");
  n.subscribe(mockRes(), "7");
  n.subscribe(mockRes(), "7");
  assert.ok(!other.ended, "чужой поток жив");
  assert.equal(n.size(), 2);
});

// Карусель вытеснения, живьём 19.09.2026: у агента вкладок больше maxPerUser, каждая
// подписка выбивает чужую, выбитая возвращается через retry 3 сек и выбивает следующую —
// 310 подключений одного агента за пять минут, поток живёт секунды. Доказательство
// смерти потока — новая подписка ТОЙ ЖЕ вкладки, а не того же агента.
test("вкладки одного агента не выбивают друг друга", () => {
  const n = createNotifier({ now: () => 1000, maxPerUser: 8 });
  const a = mockRes(), b = mockRes(), c = mockRes(), d = mockRes();
  n.subscribe(a, "7", 0, 0, "tab-a");
  n.subscribe(b, "7", 0, 0, "tab-b");
  n.subscribe(c, "7", 0, 0, "tab-c");
  n.subscribe(d, "7", 0, 0, "tab-d");
  assert.equal(n.size(), 4, "четыре вкладки — четыре потока");
  assert.ok(!a.ended && !b.ended && !c.ended, "ни одна вкладка не выбита");
  n.publish({ ticketId: "1", userId: "7", title: "" });
  for (const r of [a, b, c, d]) assert.deepEqual(payloads(r).map((e) => e.ticketId), ["1"]);
});

test("переподключение вкладки выбивает её прежний поток, и только его", () => {
  const n = createNotifier({ now: () => 1000, maxPerUser: 8 });
  const first = mockRes(), other = mockRes(), again = mockRes();
  n.subscribe(first, "7", 0, 0, "tab-a");
  n.subscribe(other, "7", 0, 0, "tab-b");
  n.subscribe(again, "7", 0, 0, "tab-a");
  assert.ok(first.ended, "прежний поток той же вкладки закрыт");
  assert.ok(!other.ended, "соседняя вкладка не тронута");
  assert.equal(n.size(), 2);
});

// Мёртвый поток вкладки, закрытой навсегда, своим tabId уже не вернётся — слот держит
// он один. Потолок на агента остаётся страховкой ровно от этого.
test("потолок на агента действует и при разных вкладках", () => {
  const n = createNotifier({ now: () => 1000, maxPerUser: 2 });
  const a = mockRes(), b = mockRes(), c = mockRes();
  n.subscribe(a, "7", 0, 0, "tab-a");
  n.subscribe(b, "7", 0, 0, "tab-b");
  n.subscribe(c, "7", 0, 0, "tab-c");
  assert.equal(n.size(), 2);
  assert.ok(a.ended, "старейший уходит, когда вкладок больше потолка");
  assert.ok(!b.ended && !c.ended);
});

// Старая версия плагина, ещё загруженная у агентов, идентификатора не шлёт: для неё
// поведение прежнее, иначе обновление файла в админке HDE стало бы обязательным.
test("без идентификатора вкладки вытеснение идёт по агенту, как раньше", () => {
  const n = createNotifier({ now: () => 1000, maxPerUser: 2 });
  const a = mockRes(), b = mockRes(), c = mockRes();
  n.subscribe(a, "7");
  n.subscribe(b, "7");
  n.subscribe(c, "7");
  assert.equal(n.size(), 2);
  assert.ok(a.ended);
});

test("heartbeat пишет комментарий всем через инъектированный интервал", () => {
  let tick = null;
  const n = createNotifier({
    now: () => 1000, heartbeatMs: 25000,
    setIntervalImpl: (fn) => { tick = fn; return 1; },
    clearIntervalImpl: () => { tick = null; },
  });
  const a = mockRes();
  n.subscribe(a, "7");
  tick(); // ручной тик heartbeat
  assert.ok(a.chunks.some((c) => c.startsWith(":")), "должен быть SSE-комментарий");
  assert.deepEqual(payloads(a), []); // heartbeat — не data-событие
  n.close();
});

test("currentId: 0 до publish, растёт с каждым publish", () => {
  const n = createNotifier({ now: () => 1000 });
  assert.equal(n.currentId(), 0);
  const id1 = n.publish({ ticketId: "1", userId: "7", title: "" });
  assert.equal(n.currentId(), id1);
  const id2 = n.publish({ ticketId: "2", userId: "7", title: "" });
  assert.equal(n.currentId(), id2);
  assert.equal(id2, id1 + 1);
});

// Утечка подписчиков: при частом пересоздании iframe плагина (HDE рвёт поток на
// каждой навигации SPA) мёртвые записи копились в Set до maxSubscribers, после чего
// живые агенты получали отказ подписки. Ошибка write — единственный сигнал, который
// приходит раньше события close, и его нельзя глотать молча.
test("publish выбрасывает подписчика с мёртвым сокетом", () => {
  const n = createNotifier({ now: () => 1000 });
  const dead = { write() { throw new Error("EPIPE"); } };
  const alive = mockRes();
  n.subscribe(dead, "7");
  n.subscribe(alive, "7");
  assert.equal(n.size(), 2);
  n.publish({ ticketId: "1", userId: "7", title: "" });
  assert.equal(n.size(), 1, "мёртвый убран сразу, а не оставлен ждать close");
  assert.deepEqual(payloads(alive).map((e) => e.ticketId), ["1"], "живому событие всё равно доставлено");
});

test("heartbeat выбрасывает подписчика с мёртвым сокетом", () => {
  let tick = null;
  const n = createNotifier({
    now: () => 1000,
    setIntervalImpl: (fn) => { tick = fn; return {}; },
    clearIntervalImpl: () => {},
  });
  n.subscribe({ write() { throw new Error("EPIPE"); } }, "7");
  assert.equal(n.size(), 1);
  tick();
  assert.equal(n.size(), 0, "heartbeat — регулярная проверка живости, он и должен чистить Set");
  n.close();
});

test("oldestId: 0, пока в буфере ничего нет", () => {
  const n = createNotifier({ now: () => 1000 });
  assert.equal(n.oldestId(), 0);
});

test("oldestId: минимальный id в буфере — растёт по мере вытеснения", () => {
  const n = createNotifier({ now: () => 1000, bufferSize: 2 });
  n.publish({ ticketId: "1", userId: "7", title: "" });
  assert.equal(n.oldestId(), 1);
  n.publish({ ticketId: "2", userId: "7", title: "" });
  n.publish({ ticketId: "3", userId: "7", title: "" }); // вытеснил id 1
  assert.equal(n.oldestId(), 2, "по id 1 replay больше невозможен — это и должен показывать oldestId");
});

test("кольцевой буфер ограничен bufferSize", () => {
  const n = createNotifier({ now: () => 1000, bufferSize: 2 });
  n.publish({ ticketId: "1", userId: "7", title: "" });
  n.publish({ ticketId: "2", userId: "7", title: "" });
  n.publish({ ticketId: "3", userId: "7", title: "" });
  const late = mockRes();
  n.subscribe(late, "7", 0); // с нуля — но в буфере только последние 2
  assert.deepEqual(payloads(late).map((e) => e.ticketId), ["2", "3"]);
});

// Именованное событие SSE — это и есть обратная совместимость. EventSource.onmessage
// получает только безымянные сообщения, поэтому прежняя версия notify.html, ещё
// загруженная у агентов в момент обновления файла в админке, pre_sla просто не увидит —
// вместо того чтобы показать его как «Тикет #N назначен вам».
test("assigned остаётся безымянным событием, pre_sla — именованным", () => {
  const n = createNotifier({ now: () => 1000 });
  const a = mockRes();
  n.subscribe(a, "7");
  n.publish({ ticketId: "42", userId: "7", title: "Тема" });
  n.publish({ type: "pre_sla", ticketId: "43", userId: "7", title: "Тема", deadlineTs: 1180 });
  const raw = a.chunks.join("");
  const blocks = raw.split("\n\n").filter(Boolean);
  assert.ok(!blocks[0].includes("event:"), "назначение — без имени события");
  assert.ok(blocks[1].includes("event: pre_sla"), "pre-SLA — именованное");
});

test("pre_sla несёт deadlineTs, pre_sla_clear — только адрес и время", () => {
  const n = createNotifier({ now: () => 1000 });
  const a = mockRes();
  n.subscribe(a, "7");
  n.publish({ type: "pre_sla", ticketId: "42", userId: "7", title: "Тема", deadlineTs: 1180 });
  n.publish({ type: "pre_sla_clear", ticketId: "42", userId: "7" });
  const evs = payloads(a);
  assert.deepEqual(evs[0], { ticketId: "42", userId: "7", title: "Тема", deadlineTs: 1180, ts: 1000 });
  assert.deepEqual(evs[1], { ticketId: "42", userId: "7", ts: 1000 });
});

// Отсчёт актуален и после нуля: он висит, пока его не закроют или пока в тикете не
// ответят. Значит и replay отдаёт истёкший — отбора по дедлайну здесь больше нет.
// Возрастной потолок буфера (minTs) при этом остаётся, он про другое: см. тест
// «replay ограничен окном догона».
test("replay отдаёт pre_sla и с прошедшим дедлайном, и живой", () => {
  let t = 1000;
  const n = createNotifier({ now: () => t });
  n.publish({ type: "pre_sla", ticketId: "1", userId: "7", deadlineTs: 1100 });
  n.publish({ type: "pre_sla", ticketId: "2", userId: "7", deadlineTs: 1400 });
  t = 1200;
  const a = mockRes();
  n.subscribe(a, "7", 0, 0);
  assert.deepEqual(payloads(a).map((e) => e.ticketId), ["1", "2"]);
});

// Возрастной потолок буфера снятие отбора по дедлайну не отменяет: событие старше окна
// догона не отдаётся, даже если это отсчёт.
test("replay: возрастной потолок буфера действует и на pre_sla", () => {
  let t = 1000;
  const n = createNotifier({ now: () => t });
  n.publish({ type: "pre_sla", ticketId: "1", userId: "7", deadlineTs: 1180, ts: 900 });
  n.publish({ type: "pre_sla", ticketId: "2", userId: "7", deadlineTs: 1400, ts: 1000 });
  const a = mockRes();
  n.subscribe(a, "7", 0, 950);
  assert.deepEqual(payloads(a).map((e) => e.ticketId), ["2"]);
});

test("replay pre_sla сохраняет имя события и метку catchup", () => {
  const n = createNotifier({ now: () => 1000 });
  n.publish({ type: "pre_sla", ticketId: "42", userId: "7", deadlineTs: 1400 });
  const a = mockRes();
  n.subscribe(a, "7", 0, 0);
  const raw = a.chunks.join("");
  assert.ok(raw.includes("event: pre_sla"));
  assert.equal(payloads(a)[0].catchup, true);
});

test("replay pre_sla_clear отдаётся всегда — он идемпотентен", () => {
  let t = 1000;
  const n = createNotifier({ now: () => t });
  n.publish({ type: "pre_sla_clear", ticketId: "42", userId: "7" });
  t = 5000;
  const a = mockRes();
  n.subscribe(a, "7", 0, 0);
  assert.deepEqual(payloads(a).map((e) => e.ticketId), ["42"]);
});
