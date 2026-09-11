import { test } from "node:test";
import assert from "node:assert/strict";
import { createHde, parseStaff, parseDepartments, parseStatuses, parseTicket } from "../src/hde.js";

// Фейковый fetch: программируемые ответы + фейковые заголовки (X-Rate-Limit-Remaining,
// content-type) — hde.js читает их через r.headers.get(name), как настоящий Headers.
// Если body — строка (а не объект), .json() пытается её распарсить и падает на HTML —
// так симулируется ловушка спайка: HDE отдаёт 200 + HTML-страницу логина на несуществующий путь.
function fakeFetch(responses) {
  const calls = [];
  const fn = async (url, opts = {}) => {
    calls.push({ url, opts });
    const r = responses.shift() || { status: 200, body: {} };
    const headerMap = {};
    for (const [k, v] of Object.entries(r.headers || {})) headerMap[k.toLowerCase()] = v;
    return {
      ok: r.status < 400,
      status: r.status,
      headers: { get: (name) => (headerMap[String(name).toLowerCase()] ?? null) },
      json: async () => {
        if (typeof r.body === "string") return JSON.parse(r.body);
        return r.body;
      },
    };
  };
  fn.calls = calls;
  return fn;
}

const base = {
  baseUrl: "https://acc.example/api/v2",
  authUser: "a@b.c", authToken: "tok",
  departmentId: "1", inWorkStatuses: "open,6,v-processe",
  staffGroups: "2", excludeUsers: "999",
};

test("getTicket: парсит владельца (owner_id плоско)", async () => {
  const f = fakeFetch([{ status: 200, body: { data: { id: 42, owner_id: 7 } } }]);
  const hde = createHde({ ...base, fetchImpl: f, now: () => 1000 });
  assert.deepEqual(await hde.getTicket("42"), { id: "42", ownerId: "7", title: "", statusId: null, departmentId: null });
  assert.ok(f.calls[0].url.includes("/tickets/42"));
  assert.ok(f.calls[0].opts.headers.Authorization.startsWith("Basic "));
  assert.equal(f.calls[0].opts.headers.Accept, "application/json");
  assert.equal(f.calls[0].opts.headers["Content-Type"], undefined); // GET без Content-Type
});

test("getTicket: owner_id=0 → ownerId=null (нет исполнителя)", async () => {
  const f = fakeFetch([{ status: 200, body: { data: { id: 42, owner_id: 0 } } }]);
  const hde = createHde({ ...base, fetchImpl: f, now: () => 1000 });
  assert.equal((await hde.getTicket("42")).ownerId, null);
});

test("parseTicket: отдаёт title из data", () => {
  const t = parseTicket({ data: { id: 48213, owner_id: 0, title: "Не приходит чек" } });
  assert.equal(t.id, "48213");
  assert.equal(t.ownerId, null);
  assert.equal(t.title, "Не приходит чек");
});

test("parseTicket: title по умолчанию пустая строка", () => {
  const t = parseTicket({ data: { id: 1, owner_id: 5 } });
  assert.equal(t.title, "");
  assert.equal(t.ownerId, "5");
});

test("listSupportStaff: маппинг онлайн-статуса и имени", async () => {
  const f = fakeFetch([{ status: 200, body: { data: [
    { id: 1, name: "Анна", lastname: "Иванова", status: "active", user_status: "online", group: { type: "staff" }, department: [1, 2] },
    { id: 2, name: "Борис", lastname: "Петров", status: "active", user_status: "offline", group: { type: "staff" }, department: [1] },
    { id: 3, name: "Вера", lastname: "Пауза", status: "active", user_status: "on-hold", group: { type: "staff" }, department: [1] },
  ] } }]);
  const hde = createHde({ ...base, fetchImpl: f, now: () => 1000 });
  assert.deepEqual(await hde.listSupportStaff(), [
    { id: "1", name: "Анна Иванова", online: true, status: "online", department: ["1", "2"] },
    { id: "2", name: "Борис Петров", online: false, status: "offline", department: ["1"] },
    { id: "3", name: "Вера Пауза", online: false, status: "on-hold", department: ["1"] },
  ]);
  assert.ok(f.calls[0].url.includes("/users/?group_list=2"));
});

test("listSupportStaff: фильтрует не-staff и неактивных учёток", async () => {
  const f = fakeFetch([{ status: 200, body: { data: [
    { id: 1, name: "Клиент", lastname: "", status: "active", user_status: "online", group: { type: "user" }, department: [1] }, // не staff
    { id: 2, name: "Уволен", lastname: "", status: "fired", user_status: "online", group: { type: "staff" }, department: [1] }, // status != active
    { id: 3, name: "Другой", lastname: "Отдел", status: "active", user_status: "online", group: { type: "staff" }, department: [3] }, // не тот department
    { id: 4, name: "Живой", lastname: "Сотрудник", status: "active", user_status: "online", group: { type: "staff" }, department: [1] },
  ] } }]);
  const hde = createHde({ ...base, fetchImpl: f, now: () => 1000 });
  assert.deepEqual(await hde.listSupportStaff(), [{ id: "4", name: "Живой Сотрудник", online: true, status: "online", department: ["1"] }]);
});

test("listSupportStaff: несколько департаментов через запятую (HDE_DEPARTMENT_ID csv)", async () => {
  const f = fakeFetch([{ status: 200, body: { data: [
    { id: 1, name: "Первая", lastname: "Линия", status: "active", user_status: "online", group: { type: "staff" }, department: [1] },
    { id: 2, name: "Только", lastname: "Оборудование", status: "active", user_status: "online", group: { type: "staff" }, department: [3] },
    { id: 3, name: "Чужой", lastname: "Отдел", status: "active", user_status: "online", group: { type: "staff" }, department: [4] },
  ] } }]);
  const hde = createHde({ ...base, departmentId: "1, 3", fetchImpl: f, now: () => 1000 });
  assert.deepEqual(await hde.listSupportStaff(), [
    { id: "1", name: "Первая Линия", online: true, status: "online", department: ["1"] },
    { id: "2", name: "Только Оборудование", online: true, status: "online", department: ["3"] },
  ]);
});

test("listSupportStaff: исключает служебные учётки из exclude-списка", async () => {
  const f = fakeFetch([{ status: 200, body: { data: [
    { id: 999, name: "Bot", lastname: "Notify", status: "active", user_status: "online", group: { type: "staff" }, department: [1] },
    { id: 5, name: "Настоящий", lastname: "Сотрудник", status: "active", user_status: "online", group: { type: "staff" }, department: [1] },
  ] } }]);
  const hde = createHde({ ...base, excludeUsers: "49447,999,36389", fetchImpl: f, now: () => 1000 });
  assert.deepEqual(await hde.listSupportStaff(), [{ id: "5", name: "Настоящий Сотрудник", online: true, status: "online", department: ["1"] }]);
});

test("listSupportStaff: пилотный режим — только перечисленные сотрудники (тихая обкатка в проде)", async () => {
  const f = fakeFetch([{ status: 200, body: { data: [
    { id: 1, name: "Анна", lastname: "Иванова", status: "active", user_status: "online", group: { type: "staff" }, department: [1] },
    { id: 2, name: "Борис", lastname: "Петров", status: "active", user_status: "online", group: { type: "staff" }, department: [1] },
    { id: 3, name: "Валерий", lastname: "Сидоров", status: "active", user_status: "online", group: { type: "staff" }, department: [1] },
  ] } }]);
  const hde = createHde({ ...base, pilotUsers: "2", fetchImpl: f, now: () => 1000 });
  assert.deepEqual(await hde.listSupportStaff(), [{ id: "2", name: "Борис Петров", online: true, status: "online", department: ["1"] }]);
});

test("listSupportStaff: пилотный режим пустой — все сотрудники (регрессия)", async () => {
  const f = fakeFetch([{ status: 200, body: { data: [
    { id: 1, name: "Анна", lastname: "Иванова", status: "active", user_status: "online", group: { type: "staff" }, department: [1] },
    { id: 2, name: "Борис", lastname: "Петров", status: "active", user_status: "online", group: { type: "staff" }, department: [1] },
    { id: 3, name: "Валерий", lastname: "Сидоров", status: "active", user_status: "online", group: { type: "staff" }, department: [1] },
  ] } }]);
  const hde = createHde({ ...base, fetchImpl: f, now: () => 1000 });
  assert.deepEqual(await hde.listSupportStaff(), [
    { id: "1", name: "Анна Иванова", online: true, status: "online", department: ["1"] },
    { id: "2", name: "Борис Петров", online: true, status: "online", department: ["1"] },
    { id: "3", name: "Валерий Сидоров", online: true, status: "online", department: ["1"] },
  ]);
});

test("listSupportStaff: пилотный режим комбинируется с exclude (pilot 2,3 + exclude 3 = только 2)", async () => {
  const f = fakeFetch([{ status: 200, body: { data: [
    { id: 1, name: "Анна", lastname: "Иванова", status: "active", user_status: "online", group: { type: "staff" }, department: [1] },
    { id: 2, name: "Борис", lastname: "Петров", status: "active", user_status: "online", group: { type: "staff" }, department: [1] },
    { id: 3, name: "Валерий", lastname: "Сидоров", status: "active", user_status: "online", group: { type: "staff" }, department: [1] },
  ] } }]);
  const hde = createHde({ ...base, pilotUsers: "2,3", excludeUsers: "3", fetchImpl: f, now: () => 1000 });
  assert.deepEqual(await hde.listSupportStaff(), [{ id: "2", name: "Борис Петров", online: true, status: "online", department: ["1"] }]);
});

test("listSupportStaff: ходит по страницам, собирает сотрудников со всех страниц", async () => {
  const f = fakeFetch([
    { status: 200, body: { data: [
      { id: 1, name: "Анна", lastname: "Иванова", status: "active", user_status: "online", group: { type: "staff" }, department: [1] },
    ], pagination: { current_page: 1, total_pages: 2 } } },
    { status: 200, body: { data: [
      { id: 2, name: "Борис", lastname: "Петров", status: "active", user_status: "offline", group: { type: "staff" }, department: [1] },
    ], pagination: { current_page: 2, total_pages: 2 } } },
  ]);
  const hde = createHde({ ...base, fetchImpl: f, now: () => 1000 });
  assert.deepEqual(await hde.listSupportStaff(), [
    { id: "1", name: "Анна Иванова", online: true, status: "online", department: ["1"] },
    { id: "2", name: "Борис Петров", online: false, status: "offline", department: ["1"] },
  ]);
  assert.equal(f.calls.length, 2);
});

test("countInWork: группирует по owner_id (плоско, data — объект), ходит по страницам", async () => {
  const f = fakeFetch([
    { status: 200, body: { data: [{ id: "open", name: "Открыто" }] } }, // справочник статусов
    { status: 200, body: { data: { 10: { owner_id: 1 }, 11: { owner_id: 1 }, 12: { owner_id: 2 } }, pagination: { current_page: 1, total_pages: 2 } } },
    { status: 200, body: { data: { 13: { owner_id: 2 }, 14: { owner_id: 0 }, 15: { owner_id: null } }, pagination: { current_page: 2, total_pages: 2 } } },
  ]);
  const hde = createHde({ ...base, fetchImpl: f, now: () => 1000 });
  assert.deepEqual(await hde.countInWork(), { 1: 2, 2: 2 });
  assert.equal(f.calls.length, 3);
  assert.ok(f.calls[1].url.includes("/tickets/?department_list=1"));
  assert.ok(f.calls[1].url.includes("page=1"));
  assert.ok(f.calls[2].url.includes("page=2"));
});

test("бюджет минуты: сверх perMin вызов не уходит, e.code=budget", async () => {
  const f = fakeFetch(Array.from({ length: 10 }, () => ({ status: 200, body: { data: {} } })));
  const hde = createHde({ ...base, fetchImpl: f, now: () => 1000, perMin: 2 });
  await hde.getTicket("1");
  await hde.getTicket("2");
  await assert.rejects(() => hde.getTicket("3"), (e) => e.code === "budget");
  assert.equal(f.calls.length, 2);
  assert.equal(hde.snapshot().counters.denied, 1);
});

test("бюджет минуты: окно скользит — через 60 сек можно снова", async () => {
  let t = 1000;
  const f = fakeFetch(Array.from({ length: 5 }, () => ({ status: 200, body: { data: {} } })));
  const hde = createHde({ ...base, fetchImpl: f, now: () => t, perMin: 1 });
  await hde.getTicket("1");
  t += 61;
  await hde.getTicket("2"); // не бросает
  assert.equal(f.calls.length, 2);
});

test("суточный бюджет: e.code=budget", async () => {
  const f = fakeFetch(Array.from({ length: 5 }, () => ({ status: 200, body: { data: {} } })));
  let t = 1000;
  const hde = createHde({ ...base, fetchImpl: f, now: () => { t += 100; return t; }, perDay: 2 });
  await hde.getTicket("1");
  await hde.getTicket("2");
  await assert.rejects(() => hde.getTicket("3"), (e) => e.code === "budget");
});

// Сутки бюджета — календарные по МСК, а не «86400 сек от старта процесса»: иначе
// момент исчерпания зависит от времени рестарта и при дневном старте приходится на
// вечер и ночь, когда в смене один человек и подстраховать раздачу некому.
test("суточный бюджет обнуляется в полночь МСК, а не через сутки после старта", async () => {
  const f = fakeFetch(Array.from({ length: 6 }, () => ({ status: 200, body: { data: {} } })));
  let t = Math.floor(Date.UTC(2026, 8, 9, 18, 0, 0) / 1000); // 09.09.2026 21:00 МСК
  const hde = createHde({ ...base, fetchImpl: f, now: () => t, perDay: 2 });
  await hde.getTicket("1");
  await hde.getTicket("2");
  await assert.rejects(() => hde.getTicket("3"), (e) => e.code === "budget");
  t += 4 * 3600; // 01:00 МСК следующих суток — новый календарный день
  await hde.getTicket("4");
  assert.equal(hde.snapshot().dayCount, 1, "счётчик начал новые сутки");
});

test("суточный бюджет: внутри одних суток МСК счётчик не сбрасывается", async () => {
  const f = fakeFetch(Array.from({ length: 4 }, () => ({ status: 200, body: { data: {} } })));
  let t = Math.floor(Date.UTC(2026, 8, 9, 3, 0, 0) / 1000); // 06:00 МСК
  const hde = createHde({ ...base, fetchImpl: f, now: () => t, perDay: 2 });
  await hde.getTicket("1");
  t += 14 * 3600; // 20:00 МСК тех же суток
  await hde.getTicket("2");
  await assert.rejects(() => hde.getTicket("3"), (e) => e.code === "budget");
});

test("429 → cooldown 300 сек, потом отпускает", async () => {
  let t = 1000;
  const f = fakeFetch([
    { status: 429, body: {} },
    { status: 200, body: { data: {} } },
  ]);
  const hde = createHde({ ...base, fetchImpl: f, now: () => t });
  await assert.rejects(() => hde.getTicket("1"), (e) => e.code === "cooldown");
  await assert.rejects(() => hde.getTicket("1"), (e) => e.code === "budget"); // ещё в cooldown, fetch не вызван
  assert.equal(f.calls.length, 1);
  t += 301;
  await hde.getTicket("1");
  assert.equal(f.calls.length, 2);
});

test("HTTP 500 → e.code=http, lastError заполнен", async () => {
  const f = fakeFetch([{ status: 500, body: {} }]);
  const hde = createHde({ ...base, fetchImpl: f, now: () => 1000 });
  await assert.rejects(() => hde.getTicket("1"), (e) => e.code === "http" && e.status === 500);
  assert.equal(hde.snapshot().lastError.message, "HTTP 500");
});

test("assignTicket: PUT с owner_id и Content-Type", async () => {
  const f = fakeFetch([{ status: 200, body: { data: {} } }]);
  const hde = createHde({ ...base, fetchImpl: f, now: () => 1000 });
  await hde.assignTicket("42", "7");
  assert.equal(f.calls[0].opts.method, "PUT");
  assert.ok(f.calls[0].url.includes("/tickets/42"));
  assert.equal(f.calls[0].opts.headers["Content-Type"], "application/json");
  assert.deepEqual(JSON.parse(f.calls[0].opts.body), { owner_id: 7 });
});

test("не-JSON тело (HTML страница логина) → e.code=http, lastError отмечен", async () => {
  const f = fakeFetch([{ status: 200, body: "<html>Войти в систему</html>" }]);
  const hde = createHde({ ...base, fetchImpl: f, now: () => 1000 });
  await assert.rejects(() => hde.getTicket("1"), (e) => e.code === "http" && /non-JSON/.test(e.message));
  assert.ok(hde.snapshot().lastError.message.includes("non-JSON"));
});

test("assignTicket: 2xx с не-JSON телом — это успех (PUT не проверен вживую, 2xx уже значит «ушло»)", async () => {
  const f = fakeFetch([{ status: 200, body: "<html>Войти в систему</html>" }]);
  const hde = createHde({ ...base, fetchImpl: f, now: () => 1000 });
  await assert.doesNotReject(() => hde.assignTicket("42", "7"));
});

test("getTicket (GET): 2xx с не-JSON телом всё ещё бросает — ловушка страницы логина не снимается для GET", async () => {
  const f = fakeFetch([{ status: 200, body: "<html>Войти в систему</html>" }]);
  const hde = createHde({ ...base, fetchImpl: f, now: () => 1000 });
  await assert.rejects(() => hde.getTicket("1"), (e) => e.code === "http");
});

test("content-type не JSON → e.code=http (страховка от «тихой» страницы логина)", async () => {
  const f = fakeFetch([{ status: 200, body: {}, headers: { "content-type": "text/html; charset=utf-8" } }]);
  const hde = createHde({ ...base, fetchImpl: f, now: () => 1000 });
  await assert.rejects(() => hde.getTicket("1"), (e) => e.code === "http" && /non-JSON/.test(e.message));
});

test("snapshot: rateRemaining из X-Rate-Limit-Remaining, null пока запросов не было", async () => {
  const f = fakeFetch([{ status: 200, body: { data: {} }, headers: { "X-Rate-Limit-Remaining": "284" } }]);
  const hde = createHde({ ...base, fetchImpl: f, now: () => 1000 });
  assert.equal(hde.snapshot().rateRemaining, null);
  await hde.getTicket("1");
  assert.equal(hde.snapshot().rateRemaining, 284);
});

test("snapshot: minuteWindow прунится по текущему now(), не «зависает» на 30/30", async () => {
  let t = 1000;
  const f = fakeFetch([{ status: 200, body: { data: {} } }, { status: 200, body: { data: {} } }]);
  const hde = createHde({ ...base, fetchImpl: f, now: () => t, perMin: 1000 });
  await hde.getTicket("1");
  await hde.getTicket("2");
  assert.equal(hde.snapshot().minuteWindow, 2);
  t = 1070; // прошло больше 60 сек, но новых вызовов не было
  assert.equal(hde.snapshot().minuteWindow, 0);
});

test("listSupportStaff: getFilters читается на каждый вызов (динамика без рестарта)", async () => {
  const staffPage = { status: 200, body: { data: [
    { id: 1, name: "Анна", lastname: "И", status: "active", user_status: "online", group: { type: "staff" }, department: [1] },
    { id: 2, name: "Борис", lastname: "П", status: "active", user_status: "online", group: { type: "staff" }, department: [1] },
  ] } };
  const f = fakeFetch([staffPage, staffPage]);
  let exclude = new Set(["2"]);
  const hde = createHde({ ...base, excludeUsers: "", fetchImpl: f, now: () => 1000,
    getFilters: () => ({ excludeSet: exclude, pilotSet: new Set() }) });
  assert.deepEqual((await hde.listSupportStaff()).map((u) => u.id), ["1"]);
  exclude = new Set(["1"]); // фильтр сменился между вызовами — рестарта нет
  assert.deepEqual((await hde.listSupportStaff()).map((u) => u.id), ["2"]);
});

test("listSupportStaff: getFilters с pilotSet оставляет только пилотных", async () => {
  const f = fakeFetch([{ status: 200, body: { data: [
    { id: 1, name: "Анна", lastname: "И", status: "active", user_status: "online", group: { type: "staff" }, department: [1] },
    { id: 2, name: "Борис", lastname: "П", status: "active", user_status: "online", group: { type: "staff" }, department: [1] },
  ] } }]);
  const hde = createHde({ ...base, excludeUsers: "", fetchImpl: f, now: () => 1000,
    getFilters: () => ({ excludeSet: new Set(), pilotSet: new Set(["2"]) }) });
  assert.deepEqual((await hde.listSupportStaff()).map((u) => u.id), ["2"]);
});

test("listAllStaff: без exclude/pilot-фильтра, но с фильтрами staff/active/department", async () => {
  const f = fakeFetch([{ status: 200, body: { data: [
    { id: 999, name: "Бот", lastname: "", status: "active", user_status: "offline", group: { type: "staff" }, department: [1] }, // 999 в base.excludeUsers
    { id: 2, name: "Пилот", lastname: "Нет", status: "active", user_status: "online", group: { type: "staff" }, department: [1] },
    { id: 3, name: "Клиент", lastname: "", status: "active", user_status: "online", group: { type: "user" }, department: [1] }, // не staff — отсекается
  ] } }]);
  const hde = createHde({ ...base, pilotUsers: "2", fetchImpl: f, now: () => 1000 });
  assert.deepEqual((await hde.listAllStaff()).map((u) => u.id), ["999", "2"]);
});

test("listAllStaff: бюджет действует (perMin=0 → e.code=budget)", async () => {
  const hde = createHde({ ...base, fetchImpl: fakeFetch([]), now: () => 1000, perMin: 0 });
  await assert.rejects(() => hde.listAllStaff(), (e) => e.code === "budget");
});

test("getFilters.departmentCsv: динамический пул фильтрует staff и попадает в countInWork", async () => {
  const staffPage = { status: 200, body: { data: [
    { id: 1, name: "Анна", lastname: "И", status: "active", user_status: "online", group: { type: "staff" }, department: [1] },
    { id: 2, name: "Борис", lastname: "П", status: "active", user_status: "online", group: { type: "staff" }, department: [3] },
  ] } };
  const f = fakeFetch([
    staffPage,
    { status: 200, body: { data: [{ id: "open", name: "Открыто" }] } }, // справочник статусов
    { status: 200, body: { data: {} } },
  ]);
  const hde = createHde({ ...base, excludeUsers: "", fetchImpl: f, now: () => 1000,
    getFilters: () => ({ excludeSet: new Set(), pilotSet: new Set(), departmentCsv: "3" }) });
  assert.deepEqual((await hde.listSupportStaff()).map((u) => u.id), ["2"]); // base.departmentId="1" переопределён
  await hde.countInWork();
  assert.ok(f.calls[2].url.includes("department_list=3"));
});

test("parseStaff: отдаёт департаменты сотрудника строками", () => {
  const out = parseStaff({ data: [
    { id: 4, name: "Живой", lastname: "С", status: "active", user_status: "online", group: { type: "staff" }, department: [1, 2] },
  ] }, { departmentId: "1", excludeSet: new Set() });
  assert.deepEqual(out[0].department, ["1", "2"]);
});

test("parseDepartments: data-массив и data-объект, name строкой и {ru}", () => {
  assert.deepEqual(parseDepartments({ data: [{ id: 1, name: "Поддержка" }] }), [{ id: "1", name: "Поддержка" }]);
  assert.deepEqual(parseDepartments({ data: { 2: { id: 2, name: { ru: "Оборудование" } } } }), [{ id: "2", name: "Оборудование" }]);
  assert.deepEqual(parseDepartments({}), []);
});

test("listDepartments: зовёт /departments/ и учитывает бюджет", async () => {
  const f = fakeFetch([{ status: 200, body: { data: [{ id: 1, name: "Поддержка" }] } }]);
  const hde = createHde({ ...base, fetchImpl: f, now: () => 1000 });
  assert.deepEqual(await hde.listDepartments(), [{ id: "1", name: "Поддержка" }]);
  assert.ok(f.calls[0].url.includes("/departments/"));
  const hde2 = createHde({ ...base, fetchImpl: fakeFetch([]), now: () => 1000, perMin: 0 });
  await assert.rejects(() => hde2.listDepartments(), (e) => e.code === "budget");
});

test("parseStatuses: data-массив и data-объект, name строкой и {ru}, closed по set", () => {
  assert.deepEqual(
    parseStatuses({ data: [{ id: "open", name: "Открыто" }, { id: "closed", name: "Выполнено" }] }, new Set(["closed"])),
    [{ id: "open", name: "Открыто", closed: false }, { id: "closed", name: "Выполнено", closed: true }]
  );
  assert.deepEqual(
    parseStatuses({ data: { 6: { id: 6, name: { ru: "В ожидании" } } } }, new Set()),
    [{ id: "6", name: "В ожидании", closed: false }]
  );
  assert.deepEqual(parseStatuses({}, new Set()), []);
});

test("listStatuses: зовёт /statuses/, closed по дефолту HDE_CLOSED_STATUSES=closed, бюджет действует", async () => {
  const f = fakeFetch([{ status: 200, body: { data: [
    { id: "open", name: "Открыто" }, { id: "closed", name: "Выполнено" },
  ] } }]);
  const hde = createHde({ ...base, fetchImpl: f, now: () => 1000 });
  assert.deepEqual(await hde.listStatuses(), [
    { id: "open", name: "Открыто", closed: false },
    { id: "closed", name: "Выполнено", closed: true },
  ]);
  assert.ok(f.calls[0].url.includes("/statuses/"));
  const hde2 = createHde({ ...base, fetchImpl: fakeFetch([]), now: () => 1000, perMin: 0 });
  await assert.rejects(() => hde2.listStatuses(), (e) => e.code === "budget");
});

test("listStatuses: closedStatuses из опции переопределяет дефолт", async () => {
  const f = fakeFetch([{ status: 200, body: { data: [
    { id: "closed", name: "Выполнено" }, { id: "archived", name: "Архив" },
  ] } }]);
  const hde = createHde({ ...base, closedStatuses: "closed,archived", fetchImpl: f, now: () => 1000 });
  assert.deepEqual((await hde.listStatuses()).map((s) => s.closed), [true, true]);
});

test("countInWork: status_list строится из /statuses/ минус закрытые", async () => {
  const f = fakeFetch([
    { status: 200, body: { data: [
      { id: "open", name: "Открыто" }, { id: "new-status", name: "Новый" }, { id: "closed", name: "Выполнено" },
    ] } },
    { status: 200, body: { data: { 10: { owner_id: 1 } } } },
  ]);
  const hde = createHde({ ...base, fetchImpl: f, now: () => 1000 });
  assert.deepEqual(await hde.countInWork(), { 1: 1 });
  assert.ok(f.calls[0].url.includes("/statuses/"));
  assert.ok(f.calls[1].url.includes(`status_list=${encodeURIComponent("open,new-status")}`));
});

test("countInWork: ошибка /statuses/ (HTTP 500) → fallback на env-список, подсчёт живёт", async () => {
  const f = fakeFetch([
    { status: 500, body: {} },
    { status: 200, body: { data: { 10: { owner_id: 1 } } } },
  ]);
  const hde = createHde({ ...base, fetchImpl: f, now: () => 1000 });
  assert.deepEqual(await hde.countInWork(), { 1: 1 });
  assert.ok(f.calls[1].url.includes(`status_list=${encodeURIComponent("open,6,v-processe")}`));
});

test("countInWork: пустой справочник статусов → fallback на env-список", async () => {
  const f = fakeFetch([
    { status: 200, body: { data: [] } },
    { status: 200, body: { data: {} } },
  ]);
  const hde = createHde({ ...base, fetchImpl: f, now: () => 1000 });
  await hde.countInWork();
  assert.ok(f.calls[1].url.includes(`status_list=${encodeURIComponent("open,6,v-processe")}`));
});

test("countInWork: budget до /statuses/ пробрасывается (тикет должен уйти в очередь)", async () => {
  const hde = createHde({ ...base, fetchImpl: fakeFetch([]), now: () => 1000, perMin: 0 });
  await assert.rejects(() => hde.countInWork(), (e) => e.code === "budget");
});

test("countInWork: 429 на /statuses/ → cooldown пробрасывается, до /tickets/ не доходим", async () => {
  const f = fakeFetch([{ status: 429, body: {} }]);
  const hde = createHde({ ...base, fetchImpl: f, now: () => 1000 });
  await assert.rejects(() => hde.countInWork(), (e) => e.code === "cooldown");
  assert.equal(f.calls.length, 1);
});

test("countInWorkDetailed: counts + statusesUsed", async () => {
  const f = fakeFetch([
    { status: 200, body: { data: [{ id: "open", name: "Открыто" }, { id: "closed", name: "Выполнено" }] } },
    { status: 200, body: { data: { 10: { owner_id: 2 } } } },
  ]);
  const hde = createHde({ ...base, fetchImpl: f, now: () => 1000 });
  assert.deepEqual(await hde.countInWorkDetailed(), { counts: { 2: 1 }, statusesUsed: ["open"] });
});

test("countInWork: без countCacheSec (дефолт) кэш выключен — каждый вызов свежий", async () => {
  const f = fakeFetch([
    { status: 200, body: { data: [{ id: "open" }] } }, { status: 200, body: { data: { 10: { owner_id: 2 } } } },
    { status: 200, body: { data: [{ id: "open" }] } }, { status: 200, body: { data: { 10: { owner_id: 2 } } } },
  ]);
  // statusCacheSec: 0 — предмет теста именно кэш нагрузки; справочник статусов
  // кэшируется своей настройкой со своим TTL (по умолчанию час).
  const hde = createHde({ ...base, fetchImpl: f, now: () => 1000, statusCacheSec: 0 });
  await hde.countInWork();
  await hde.countInWork();
  assert.equal(f.calls.length, 4); // 2 вызова × (статусы + тикеты), кэша нет
});

test("countInWork: кэш в окне TTL не делает повторных вызовов HDE", async () => {
  const f = fakeFetch([
    { status: 200, body: { data: [{ id: "open" }] } },
    { status: 200, body: { data: { 10: { owner_id: 2 } } } },
  ]);
  const hde = createHde({ ...base, fetchImpl: f, now: () => 1000, countCacheSec: 30 });
  assert.deepEqual(await hde.countInWork(), { 2: 1 });
  assert.deepEqual(await hde.countInWork(), { 2: 1 }); // из кэша
  assert.equal(f.calls.length, 2); // второй проход HDE не дёрнул
});

test("countInWork: по истечении TTL — свежий обход", async () => {
  let t = 1000;
  const f = fakeFetch([
    { status: 200, body: { data: [{ id: "open" }] } }, { status: 200, body: { data: { 10: { owner_id: 2 } } } },
    { status: 200, body: { data: [{ id: "open" }] } }, { status: 200, body: { data: { 11: { owner_id: 3 } } } },
  ]);
  const hde = createHde({ ...base, fetchImpl: f, now: () => t, countCacheSec: 30, statusCacheSec: 0 });
  assert.deepEqual(await hde.countInWork(), { 2: 1 });
  t += 31; // окно истекло
  assert.deepEqual(await hde.countInWork(), { 3: 1 });
  assert.equal(f.calls.length, 4);
});

test("bumpInWork: инкремент отражается в кэшированном countInWork (ротация least_loaded)", async () => {
  const f = fakeFetch([
    { status: 200, body: { data: [{ id: "open" }] } },
    { status: 200, body: { data: { 10: { owner_id: 2 } } } },
  ]);
  const hde = createHde({ ...base, fetchImpl: f, now: () => 1000, countCacheSec: 30 });
  assert.deepEqual(await hde.countInWork(), { 2: 1 });
  hde.bumpInWork(2);
  hde.bumpInWork(5);
  assert.deepEqual(await hde.countInWork(), { 2: 2, 5: 1 }); // из кэша, с инкрементами
  assert.equal(f.calls.length, 2);
});

test("bumpInWork: no-op при холодном кэше (не роняет)", () => {
  const hde = createHde({ ...base, fetchImpl: fakeFetch([]), now: () => 1000, countCacheSec: 30 });
  assert.doesNotThrow(() => hde.bumpInWork(7)); // кэш ещё не заполнен
});

test("countInWork: смена пула департаментов инвалидирует кэш", async () => {
  let dept = "1";
  const f = fakeFetch([
    { status: 200, body: { data: [{ id: "open" }] } }, { status: 200, body: { data: { 10: { owner_id: 2 } } } },
    { status: 200, body: { data: [{ id: "open" }] } }, { status: 200, body: { data: { 11: { owner_id: 3 } } } },
  ]);
  const hde = createHde({ ...base, fetchImpl: f, now: () => 1000, countCacheSec: 30, statusCacheSec: 0,
    getFilters: () => ({ excludeSet: new Set(), pilotSet: new Set(), departmentCsv: dept }) });
  assert.deepEqual(await hde.countInWork(), { 2: 1 });
  dept = "2"; // ключ кэша сменился
  assert.deepEqual(await hde.countInWork(), { 3: 1 });
  assert.equal(f.calls.length, 4);
});

test("countInWork: при budget-отказе кэш не заполняется (частичный результат не кэшируется)", async () => {
  const f = fakeFetch([]);
  const hde = createHde({ ...base, fetchImpl: f, now: () => 1000, countCacheSec: 30, perMin: 0 });
  await assert.rejects(() => hde.countInWork(), (e) => e.code === "budget");
  assert.equal(f.calls.length, 0); // budget срубил до fetch, в кэш ничего не легло
});

// ——— Таймаут запроса (без него зависший HDE держит весь chain до таймаута undici ~300 сек) ———

// fetch, который никогда не отвечает сам: завершается только по abort от нашего таймера.
function hangingFetch() {
  const fn = async (url, opts = {}) => new Promise((_, reject) => {
    if (!opts.signal) return; // без сигнала — висим вечно (тест бы упал по таймауту node:test)
    opts.signal.addEventListener("abort", () => {
      const e = new Error("The operation was aborted"); e.name = "AbortError"; reject(e);
    });
  });
  return fn;
}

test("call: зависший HDE обрывается по таймауту (code=timeout), а не ждёт минутами", async () => {
  const hde = createHde({ ...base, fetchImpl: hangingFetch(), now: () => 1000, requestTimeoutMs: 20 });
  await assert.rejects(() => hde.getTicket("42"), (e) => {
    assert.equal(e.code, "timeout");
    assert.match(e.message, /таймаут/);
    return true;
  });
  // Таймаут виден в панели как последняя ошибка HDE — иначе «всё тихо, ошибок нет».
  assert.equal(hde.snapshot().lastError.kind, "ticket");
});

test("call: сетевой сбой отражается в snapshot.lastError (code=network)", async () => {
  const f = async () => { throw new Error("ECONNREFUSED"); };
  const hde = createHde({ ...base, fetchImpl: f, now: () => 1000 });
  await assert.rejects(() => hde.getTicket("42"), (e) => e.code === "network");
  assert.match(hde.snapshot().lastError.message, /ECONNREFUSED/);
});

// ——— Резерв общего лимита HDE: остаток из заголовка учитывает и чужих потребителей ———

test("budget: остаток общего лимита ниже резерва отклоняет вызов ДО 429", async () => {
  const f = fakeFetch([
    { status: 200, body: { data: { id: 1, owner_id: 0 } }, headers: { "X-Rate-Limit-Remaining": "5" } },
  ]);
  let t = 1000;
  const hde = createHde({ ...base, fetchImpl: f, now: () => t, rateReserve: 20 });
  await hde.getTicket("1"); // первый вызов проходит и приносит остаток 5
  t += 5;
  await assert.rejects(() => hde.getTicket("2"), (e) => {
    assert.equal(e.code, "budget");
    assert.match(e.message, /остаток общего лимита/);
    return true;
  });
  assert.equal(f.calls.length, 1); // второй запрос в сеть НЕ ушёл
});

test("budget: устаревший остаток (минутное окно прошло) не блокирует навсегда", async () => {
  const f = fakeFetch([
    { status: 200, body: { data: { id: 1, owner_id: 0 } }, headers: { "X-Rate-Limit-Remaining": "5" } },
    { status: 200, body: { data: { id: 2, owner_id: 0 } } },
  ]);
  let t = 1000;
  const hde = createHde({ ...base, fetchImpl: f, now: () => t, rateReserve: 20 });
  await hde.getTicket("1");
  t += 61; // окно лимита HDE — минута: остаток заведомо восстановился, дальше блокировать нечего
  await hde.getTicket("2");
  assert.equal(f.calls.length, 2);
});

// ——— Кэш справочника статусов: меняется раз в год, а тянулся на каждый подсчёт ———

test("countInWork: справочник статусов берётся из кэша в пределах TTL", async () => {
  const statuses = { status: 200, body: { data: [{ id: "open", name: "Открыто" }, { id: "closed", name: "Выполнено" }] } };
  const tickets = { status: 200, body: { data: { 1: { id: 1, owner_id: 7 } }, pagination: { total_pages: 1, current_page: 1 } } };
  const f = fakeFetch([statuses, tickets, tickets]);
  let t = 1000;
  const hde = createHde({ ...base, fetchImpl: f, now: () => t, statusCacheSec: 3600 });
  await hde.countInWork();
  t += 10;
  await hde.countInWork();
  assert.equal(f.calls.filter((c) => c.url.includes("/statuses/")).length, 1);
  assert.equal(f.calls.filter((c) => c.url.includes("/tickets/")).length, 2);
});

test("listStatuses: клик в панели берёт свежий справочник, минуя кэш", async () => {
  const statuses = { status: 200, body: { data: [{ id: "open", name: "Открыто" }] } };
  const f = fakeFetch([statuses, statuses]);
  const hde = createHde({ ...base, fetchImpl: f, now: () => 1000, statusCacheSec: 3600 });
  await hde.listStatuses();
  await hde.listStatuses();
  assert.equal(f.calls.length, 2);
});

// ——— Кэш состава сотрудников: при буре вебхуков /users/ тянулся на каждую заявку ———

const staffBody = {
  status: 200,
  body: {
    data: [
      { id: 7, name: "A", lastname: "A", status: "active", user_status: "online", group: { type: "staff" }, department: [1] },
      { id: 8, name: "B", lastname: "B", status: "active", user_status: "online", group: { type: "staff" }, department: [1] },
    ],
  },
};

test("listSupportStaff: состав берётся из кэша в пределах TTL", async () => {
  const f = fakeFetch([staffBody, staffBody]);
  let t = 1000;
  const hde = createHde({ ...base, fetchImpl: f, now: () => t, staffCacheSec: 15 });
  assert.equal((await hde.listSupportStaff()).length, 2);
  t += 10;
  assert.equal((await hde.listSupportStaff()).length, 2);
  assert.equal(f.calls.length, 1);
  t += 10; // TTL истёк — идём в HDE снова
  await hde.listSupportStaff();
  assert.equal(f.calls.length, 2);
});

test("кэш состава общий для listSupportStaff и listAllStaff, а фильтры применяются поверх свежими", async () => {
  const f = fakeFetch([staffBody]);
  let exclude = new Set();
  const hde = createHde({
    ...base, fetchImpl: f, now: () => 1000, staffCacheSec: 15,
    getFilters: () => ({ excludeSet: exclude, pilotSet: new Set(), departmentCsv: "1" }),
  });
  assert.equal((await hde.listSupportStaff()).length, 2);
  assert.equal((await hde.listAllStaff()).length, 2); // второй метод — тот же кэш
  exclude = new Set(["8"]);                            // админ правит список в панели
  assert.deepEqual((await hde.listSupportStaff()).map((u) => u.id), ["7"]); // применилось сразу
  assert.equal((await hde.listAllStaff()).length, 2);  // listAllStaff по-прежнему без exclude
  assert.equal(f.calls.length, 1);
});

test("staffCacheSec=0 — кэш выключен, поведение прежнее", async () => {
  const f = fakeFetch([staffBody, staffBody]);
  const hde = createHde({ ...base, fetchImpl: f, now: () => 1000 });
  await hde.listSupportStaff();
  await hde.listSupportStaff();
  assert.equal(f.calls.length, 2);
});

// ——— Потолок пагинации: молчаливый недосчёт нагрузки при трёх департаментах ———

test("countInWork: обрыв пагинации на потолке страниц предупреждает, а не молчит", async () => {
  const page = { status: 200, body: { data: { 1: { id: 1, owner_id: 7 } }, pagination: { total_pages: 99, current_page: 1 } } };
  const warns = [];
  const f = fakeFetch([{ status: 200, body: { data: [] } }, page, page]);
  const hde = createHde({ ...base, fetchImpl: f, now: () => 1000, maxPages: 2, onWarn: (m) => warns.push(m) });
  await hde.countInWork();
  assert.equal(warns.length, 1);
  assert.match(warns[0], /нагрузк/i);
  assert.match(warns[0], /99/); // сколько страниц было на самом деле
});

// ——— Закрытые статусы: закрытый тикет без исполнителя не должен назначаться ———

test("parseTicket: отдаёт statusId (спайк: status_id — строка)", () => {
  assert.equal(parseTicket({ data: { id: 1, owner_id: 0, status_id: "closed" } }).statusId, "closed");
  assert.equal(parseTicket({ data: { id: 1, owner_id: 0 } }).statusId, null);
});

// Департамент нужен предупреждению pre-SLA: заявку могли перевести в другой отдел за
// время отсчёта, и показывать её там нечего (живой случай 202861, 2026-09-11). Живьём
// поле приходит числом: department_id: 3, department_name: "Оборудование".
test("parseTicket: отдаёт departmentId строкой, отсутствие поля — null", () => {
  assert.equal(parseTicket({ data: { id: 1, owner_id: 0, department_id: 3 } }).departmentId, "3");
  assert.equal(parseTicket({ data: { id: 1, owner_id: 0 } }).departmentId, null);
});

test("isClosedStatus: по списку HDE_CLOSED_STATUSES, неизвестный статус — не закрыт", () => {
  const hde = createHde({ ...base, fetchImpl: fakeFetch([]), now: () => 1000, closedStatuses: "closed,done" });
  assert.equal(hde.isClosedStatus("closed"), true);
  assert.equal(hde.isClosedStatus("done"), true);
  assert.equal(hde.isClosedStatus("open"), false);
  assert.equal(hde.isClosedStatus(null), false);
});
