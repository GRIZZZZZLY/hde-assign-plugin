# Уведомления о назначении тикета (SSE + плагин) — план реализации

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** сотрудник видит мгновенное звуковое + всплывающее уведомление, когда автораспределение назначило ему тикет — без ручного обновления страницы.

**Architecture:** после успешного `assignTicket` движок публикует событие в новый модуль `notify.js`; тот держит SSE-подписчиков и рассылает событие только адресату. Новый плагин HDE `panel/notify.html` (тип «Глобально», у каждого агента) открывает `EventSource` на `/events`, на событие проигрывает звук и показывает анимированный тост внутри виджета. Ноль новых вызовов HDE, никакого фонового опроса.

**Tech Stack:** Node.js ≥ 22.5 (ESM, `node:sqlite`), Express, SSE (`text/event-stream`), vanilla JS в плагине, `node:test` + `supertest`.

**Spec:** [docs/superpowers/specs/2026-07-14-assign-notifications-design.md](../specs/2026-07-14-assign-notifications-design.md)

## Global Constraints

- **Node.js ≥ 22.5**, запуск с `--experimental-sqlite` (зашит в npm-скрипты). Все команды — из `backend/`.
- **0 новых вызовов HDE.** Уведомления не имеют права звать HDE API ни в каком пути. `title` берётся из УЖЕ полученного ответа `getTicket` в `tryAssign`; догон адресату — из локального SQLite (`assignments`).
- **Никакого фонового опроса.** Никаких новых таймеров, кроме heartbeat SSE (локальная запись в открытый сокет, HDE не трогает).
- **Секреты раздельны.** Плагин-уведомитель несёт read-only `NOTIFY_SECRET` в query. Админский `PLUGIN_SECRET` в `panel/notify.html` НЕ попадает.
- **Сервер слушает только `127.0.0.1`** (наружу — nginx). Внешний путь `/assign/events`, внутренний `/events` (nginx срезает `/assign/`).
- **Сбой уведомлений не роняет конвейер.** Вызов `notifier.publish` в `engine.js` — целиком в `try/catch` (принцип `maybePrune`).
- **Сигнатуры `hde.js` не менять** (от них зависит `engine.js`). `parseTicket` только дополняется полем.
- **Фабрики с DI:** новые модули — `create*({...})` с инъекцией `now`/таймеров для детерминизма тестов (как `createEngine`).
- Один тест на модуль: `backend/test/<модуль>.test.js`, `node:test` + `node:assert/strict`, БД — `openDb(":memory:")`.
- После правок `panel/notify.html` содержимое плагина в админке HDE обновляется вручную (как `plugin.html`).

---

## File Structure

- **Create `backend/src/notify.js`** — модуль `createNotifier`: реестр SSE-подписчиков, `publish`, кольцевой буфер для replay, heartbeat, cap. Единственная ответственность — доставка событий подписчикам. Не знает про Express (принимает объект `res` с методом `write`).
- **Create `panel/notify.html`** — плагин-уведомитель (тип «Глобально»): bootstrap как у панели, `EventSource`, звук (base64-WAV), анимированный тост, кнопка активации звука, клиентский дедуп.
- **Modify `backend/src/hde.js`** — `parseTicket` добавляет поле `title`.
- **Modify `backend/src/db.js`** — новая функция `assignedForUserSince` (догон адресату из журнала).
- **Modify `backend/src/engine.js`** — `createEngine` принимает `notifier`; `tryAssign` публикует событие после `logResult("assigned")`.
- **Modify `backend/src/app.js`** — `createApp` принимает `notifier` + `notifySecret`; endpoint `GET /events` (до middleware `X-Plugin-Secret`).
- **Modify `backend/src/server.js`** — создаёт `notifier`, прокидывает в `engine` и `app`, читает `NOTIFY_SECRET`.
- **Modify `backend/.env.example`** — ключ `NOTIFY_SECRET`.
- **Modify `docs/spike-results.md`** — результаты спайка (Task 1).
- **Modify `CLAUDE.md`, `README.md`** — инвариант уведомлений, настройка второго плагина.

---

## Task 1: Живой спайк (шаг 0, до кода)

Исследовательская задача, без тестов. Разрешает неизвестные из спеки живьём и фиксирует ответы в `docs/spike-results.md`. Позднейшие задачи (особенно Task 8) опираются на её выводы.

**Files:**
- Modify: `docs/spike-results.md` (добавить раздел «Уведомления / SSE»)

**Interfaces:**
- Produces: ответы на 5 вопросов ниже — в частности точный способ получить `user_id` текущего агента в браузере (используется в Task 8) и подтверждение, что `X-Accel-Buffering: no` проходит через прод-nginx (Task 6/7).

- [ ] **Step 1: Проверить тип «Глобально» у рядового агента.** Во второй записи плагина в админке HDE выставить тип «Глобально», временный HTML со строкой-маркером. Зайти под учёткой рядового сотрудника первой линии. Записать: виден ли плагин, где именно (popper/иконка), размер и поведение области — помещается ли тост ~320×72px, виден ли он без раскрытия поппера.

- [ ] **Step 2: Проверить звук из iframe после жеста.** В том же временном HTML: кнопка, по клику `new Audio(dataUri).play()`. Записать: играет ли звук после клика; играет ли повторно уже без клика (после разблокировки).

- [ ] **Step 3: Найти способ узнать `user_id` текущего агента.** Проверить в консоли iframe: `window.HDE && HDE.vars`, наличие `HDE.user`/`HDE.currentUser`/аналога, содержимое `HDE.vars`. Если JS не отдаёт id — проверить, доступен ли из iframe какой-либо DOM/cookie родителя (ожидаемо нет, cross-origin). Зафиксировать РАБОЧИЙ способ получить числовой id; если ни один не работает — зафиксировать это (тогда Task 8 идёт по fallback: мини-окно на нашем домене, где сотрудник авторизуется/вводит id один раз).

- [ ] **Step 4: Проверить SSE через прод-nginx.** Временно поднять на бекенде заглушку `/events` (или использовать реализованную позже — если спайк идёт после Task 6). Открыть `EventSource` с прода, слать тестовое событие. Записать: доходит ли событие без задержки; не буферизует ли nginx; помогает ли заголовок `X-Accel-Buffering: no` или нужен `proxy_buffering off;` в конфиге nginx для локейшена `/assign/events`.

- [ ] **Step 5 (бонус): Один плагин — два типа отображения?** Проверить, позволяет ли HDE одной записи плагина одновременно «Раздел» и «Глобально». Даже если да — разделение HTML остаётся из-за секретов (пункт Global Constraints). Записать вывод.

- [ ] **Step 6: Зафиксировать результаты и решение.** В `docs/spike-results.md` добавить раздел с ответами и явно: (а) метод получения `user_id` для Task 8; (б) нужна ли правка nginx; (в) идём основным путём (тост в поппере) или fallback (мини-окно). Commit:

```bash
git add docs/spike-results.md
git commit -m "docs(spike): SSE-уведомления — тип «Глобально», звук в iframe, user_id, nginx"
```

**Decision gate:** если Step 1 показал, что тип «Глобально» рядовым агентам не виден ИЛИ область поппера непригодна для тоста — согласовать fallback (мини-окно) до Task 8. Backend-задачи (2–7) от исхода спайка не зависят и могут идти параллельно.

---

## Task 2: `parseTicket` отдаёт `title`

**Files:**
- Modify: `backend/src/hde.js:245-248` (функция `parseTicket`)
- Test: `backend/test/hde.test.js`

**Interfaces:**
- Consumes: ответ HDE `GET /tickets/{id}` — объект `{data: {id, owner_id, title|subject, ...}}`.
- Produces: `parseTicket(json) -> { id: string, ownerId: string|null, title: string }`. Точное имя поля темы (`title` vs `subject`) уточняется в Task 1 Step-исследовании ответа тикета; по умолчанию берём `d.title ?? d.subject ?? ""`. Сигнатура `getTicket`/`assignTicket` НЕ меняется.

- [ ] **Step 1: Написать падающий тест.** Добавить в `backend/test/hde.test.js`:

```javascript
import { parseTicket } from "../src/hde.js";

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
```

- [ ] **Step 2: Запустить — убедиться, что падает.**

Run: `npm test -- --test-name-pattern="parseTicket: отдаёт title"`
Expected: FAIL (`title` — undefined, не равно `"Не приходит чек"`).

- [ ] **Step 3: Реализовать.** Заменить тело `parseTicket` в `backend/src/hde.js`:

```javascript
export function parseTicket(json) {
  const d = json.data || json;
  return {
    id: String(d.id),
    ownerId: d.owner_id ? String(d.owner_id) : null,
    title: String(d.title ?? d.subject ?? ""),
  };
}
```

- [ ] **Step 4: Запустить — убедиться, что проходит.**

Run: `npm test -- --test-name-pattern="parseTicket"`
Expected: PASS (оба теста).

- [ ] **Step 5: Commit.**

```bash
git add backend/src/hde.js backend/test/hde.test.js
git commit -m "feat(hde): parseTicket отдаёт title тикета (для уведомлений)"
```

---

## Task 3: `assignedForUserSince` в db.js (догон адресату)

**Files:**
- Modify: `backend/src/db.js` (рядом с `assignedSince`, ~строка 155)
- Test: `backend/test/db.test.js`

**Interfaces:**
- Consumes: таблица `assignments` (`ticket_id`, `user_id`, `result`, `ts`).
- Produces: `assignedForUserSince(db, userId, sinceTs) -> Array<{ ticket_id: string, ts: number }>`, только `result='assigned'` для данного `user_id`, `ts >= sinceTs`, по возрастанию `ts`. Локальный SELECT, HDE не трогает. Используется endpoint'ом `/events` для догона при первом коннекте.

- [ ] **Step 1: Написать падающий тест.** Добавить в `backend/test/db.test.js`:

```javascript
import { openDb, logResult, assignedForUserSince } from "../src/db.js";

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
```

- [ ] **Step 2: Запустить — убедиться, что падает.**

Run: `npm test -- --test-name-pattern="assignedForUserSince"`
Expected: FAIL (`assignedForUserSince is not a function` / не экспортирована).

- [ ] **Step 3: Реализовать.** Добавить в `backend/src/db.js` после `assignedSince`:

```javascript
// Догон уведомления адресату при первом коннекте SSE: assigned этому user_id за
// окно (по умолчанию 10 мин). Только локальный SELECT — HDE не трогаем.
export function assignedForUserSince(db, userId, sinceTs) {
  return db.prepare(
    "SELECT ticket_id, ts FROM assignments WHERE result = 'assigned' AND user_id = ? AND ts >= ? ORDER BY ts"
  ).all(String(userId), sinceTs);
}
```

- [ ] **Step 4: Запустить — убедиться, что проходит.**

Run: `npm test -- --test-name-pattern="assignedForUserSince"`
Expected: PASS.

- [ ] **Step 5: Commit.**

```bash
git add backend/src/db.js backend/test/db.test.js
git commit -m "feat(db): assignedForUserSince — догон уведомлений адресату из журнала"
```

---

## Task 4: Модуль `notify.js` (реестр SSE + publish + буфер)

**Files:**
- Create: `backend/src/notify.js`
- Test: `backend/test/notify.test.js`

**Interfaces:**
- Consumes: инъекция `{ now, setIntervalImpl, clearIntervalImpl, bufferSize, maxSubscribers, heartbeatMs }` (все опциональны). Объект `res` подписчика должен иметь метод `write(str)`.
- Produces: `createNotifier(opts) -> { subscribe, publish, close, size }`, где:
  - `subscribe(res, userId, lastEventId=0) -> (unsubscribe: () => void) | null`. Регистрирует подписчика; сразу проигрывает из буфера события с `id > lastEventId` и совпадающим `userId`; возвращает функцию отписки. Если подписчиков уже `maxSubscribers` — возвращает `null` (вызывающий закрывает соединение).
  - `publish({ ticketId, userId, title, ts }) -> number` (возвращает id события). Пишет всем подписчикам с совпадающим `userId` строку SSE; добавляет событие в кольцевой буфер.
  - `close()` — гасит heartbeat-таймер (для тестов/шатдауна).
  - `size() -> number` — число активных подписчиков.
- Формат события SSE (для клиента Task 8): `id: <n>\ndata: <json>\n\n`, где json = `{ ticketId, userId, title, ts }`. Heartbeat: строка-комментарий `: hb\n\n`.

- [ ] **Step 1: Написать падающие тесты.** Создать `backend/test/notify.test.js`:

```javascript
import { test } from "node:test";
import assert from "node:assert/strict";
import { createNotifier } from "../src/notify.js";

// Мок res: копит записанные строки.
function mockRes() {
  return { chunks: [], write(s) { this.chunks.push(s); return true; } };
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

test("событие несёт ticketId, userId, title, ts и монотонный id", () => {
  const n = createNotifier({ now: () => 1234 });
  const a = mockRes();
  n.subscribe(a, "7");
  const id1 = n.publish({ ticketId: "1", userId: "7", title: "A" });
  const id2 = n.publish({ ticketId: "2", userId: "7", title: "B" });
  assert.equal(id2, id1 + 1);
  const evs = payloads(a);
  assert.deepEqual(evs[0], { ticketId: "1", userId: "7", title: "A", ts: 1234 });
  assert.ok(a.chunks.join("").includes("id: " + id1 + "\n"));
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

test("кольцевой буфер ограничен bufferSize", () => {
  const n = createNotifier({ now: () => 1000, bufferSize: 2 });
  n.publish({ ticketId: "1", userId: "7", title: "" });
  n.publish({ ticketId: "2", userId: "7", title: "" });
  n.publish({ ticketId: "3", userId: "7", title: "" });
  const late = mockRes();
  n.subscribe(late, "7", 0); // с нуля — но в буфере только последние 2
  assert.deepEqual(payloads(late).map((e) => e.ticketId), ["2", "3"]);
});
```

- [ ] **Step 2: Запустить — убедиться, что падают.**

Run: `npm test test/notify.test.js`
Expected: FAIL (`Cannot find module '../src/notify.js'`).

- [ ] **Step 3: Реализовать.** Создать `backend/src/notify.js`:

```javascript
// Доставка событий назначения подписчикам через SSE. Ноль вызовов HDE: это
// локальный реестр открытых сокетов. Не знает про Express — принимает объект
// res с методом write(str). Heartbeat держит соединение живым через прокси
// (idle-таймаут nginx). Кольцевой буфер даёт replay по Last-Event-ID при
// реконнекте EventSource. Cap подписчиков — защита от утечки сокетов.
export function createNotifier({
  now = () => Math.floor(Date.now() / 1000),
  setIntervalImpl = setInterval, clearIntervalImpl = clearInterval,
  bufferSize = 50, maxSubscribers = 100, heartbeatMs = 25000,
} = {}) {
  const subscribers = new Set(); // { res, userId }
  const buffer = [];             // { id, userId, frame }
  let seq = 0;
  let hbTimer = null;

  function startHeartbeat() {
    if (hbTimer !== null) return;
    hbTimer = setIntervalImpl(() => {
      for (const s of subscribers) {
        try { s.res.write(": hb\n\n"); } catch { /* мёртвый сокет уберёт close */ }
      }
    }, heartbeatMs);
  }

  function subscribe(res, userId, lastEventId = 0) {
    if (subscribers.size >= maxSubscribers) return null;
    const uid = String(userId);
    // Replay пропущенного из буфера (реконнект): id > lastEventId и тот же юзер.
    for (const e of buffer) {
      if (e.id > lastEventId && e.userId === uid) {
        try { res.write(e.frame); } catch { /* закроется по close */ }
      }
    }
    const sub = { res, userId: uid };
    subscribers.add(sub);
    startHeartbeat();
    return function unsubscribe() { subscribers.delete(sub); };
  }

  function publish({ ticketId, userId, title = "", ts = now() }) {
    const uid = String(userId);
    const id = ++seq;
    const data = JSON.stringify({ ticketId: String(ticketId), userId: uid, title: String(title), ts });
    const frame = `id: ${id}\ndata: ${data}\n\n`;
    buffer.push({ id, userId: uid, frame });
    if (buffer.length > bufferSize) buffer.shift();
    for (const s of subscribers) {
      if (s.userId === uid) {
        try { s.res.write(frame); } catch { /* закроется по close */ }
      }
    }
    return id;
  }

  function close() {
    if (hbTimer !== null) { clearIntervalImpl(hbTimer); hbTimer = null; }
  }

  return { subscribe, publish, close, size: () => subscribers.size };
}
```

- [ ] **Step 4: Запустить — убедиться, что проходят.**

Run: `npm test test/notify.test.js`
Expected: PASS (все 7 тестов).

- [ ] **Step 5: Commit.**

```bash
git add backend/src/notify.js backend/test/notify.test.js
git commit -m "feat(notify): модуль SSE-уведомлений (реестр, publish, replay, heartbeat)"
```

---

## Task 5: Публикация события из движка

**Files:**
- Modify: `backend/src/engine.js:36-42` (сигнатура `createEngine`), `backend/src/engine.js:214-218` (после `logResult("assigned")` в `tryAssign`)
- Test: `backend/test/engine.test.js`

**Interfaces:**
- Consumes: `notifier.publish({ ticketId, userId, title, ts })` из Task 4. `ticket.title` из `parseTicket` (Task 2).
- Produces: движок вызывает `notifier.publish` ровно один раз на успешное назначение, с `userId = picked.id`, `title = ticket.title`, `ts = assignedTs`. `createEngine` принимает `notifier` (дефолт — no-op, чтобы существующие вызовы/тесты не падали). Сбой `publish` не роняет `tryAssign`.

- [ ] **Step 1: Написать падающие тесты.** Добавить в `backend/test/engine.test.js` (мок `hde.getTicket` должен возвращать `title`; сверить с существующим хелпером-моком в файле и дополнить его поле `title`, если его там нет):

```javascript
test("уведомление: publish вызван при assigned с userId, title, ts", async () => {
  const db = openDb(":memory:");
  const published = [];
  const notifier = { publish: (e) => published.push(e) };
  const hde = makeHde({ // существующий хелпер теста; getTicket отдаёт title
    getTicket: async () => ({ id: "42", ownerId: null, title: "Тема тикета" }),
    listSupportStaff: async () => [{ id: "7", name: "Анна", online: true }],
    assignTicket: async () => {},
  });
  const engine = createEngine({ db, hde, notifier, now: () => 5000 });
  engine.submit("42");
  await engine.idle();
  assert.equal(published.length, 1);
  assert.equal(published[0].ticketId, "42");
  assert.equal(published[0].userId, "7");
  assert.equal(published[0].title, "Тема тикета");
  assert.equal(published[0].ts, 5000);
});

test("уведомление: publish НЕ вызван, если исполнитель уже назначен", async () => {
  const db = openDb(":memory:");
  const published = [];
  const notifier = { publish: (e) => published.push(e) };
  const hde = makeHde({
    getTicket: async () => ({ id: "42", ownerId: "99", title: "T" }),
    listSupportStaff: async () => [{ id: "7", name: "Анна", online: true }],
    assignTicket: async () => {},
  });
  const engine = createEngine({ db, hde, notifier, now: () => 5000 });
  engine.submit("42");
  await engine.idle();
  assert.equal(published.length, 0);
});

test("уведомление: сбой publish не роняет назначение (тикет назначен, в журнале assigned)", async () => {
  const db = openDb(":memory:");
  const notifier = { publish: () => { throw new Error("SSE упал"); } };
  const hde = makeHde({
    getTicket: async () => ({ id: "42", ownerId: null, title: "T" }),
    listSupportStaff: async () => [{ id: "7", name: "Анна", online: true }],
    assignTicket: async () => {},
  });
  const engine = createEngine({ db, hde, notifier, now: () => 5000 });
  engine.submit("42");
  await engine.idle();
  const rows = recentResults(db).filter((r) => r.result === "assigned");
  assert.equal(rows.length, 1); // назначение состоялось несмотря на сбой publish
});
```

Примечание для исполнителя: `makeHde`/`recentResults` — использовать те же импорты и хелпер-моки, что уже есть в начале `engine.test.js`. Если существующий мок `getTicket` не отдаёт `title`, дополнить его (безопасно: остальные тесты `title` не проверяют).

- [ ] **Step 2: Запустить — убедиться, что падают.**

Run: `npm test -- --test-name-pattern="уведомление:"`
Expected: FAIL (`notifier` игнорируется / `publish is not a function`).

- [ ] **Step 3: Реализовать.** В `backend/src/engine.js` добавить `notifier` в деструктуризацию `createEngine` (после `db, hde, now`):

```javascript
export function createEngine({
  db, hde, now = () => Math.floor(Date.now() / 1000),
  notifier = { publish() {} },
  dedupSec = 600, maxAttempts = 5, retries = 3,
  retentionSec = 604800, cleanupThrottleSec = 86400,
  baseIntervalMs = 120000, maxIntervalMs = 900000,
  setTimeoutImpl = setTimeout, clearTimeoutImpl = clearTimeout,
}) {
```

Затем в `tryAssign`, сразу после строки `logResult(db, { ticketId, userId: picked.id, ... result: "assigned" }, assignedTs);` (перед `queueRemove`):

```javascript
    // Уведомление адресату (SSE). Целиком в try/catch: сбой доставки уведомления
    // не должен ронять конвейер назначения (принцип maybePrune). 0 вызовов HDE —
    // title взят из уже полученного ticket.
    try {
      notifier.publish({ ticketId, userId: picked.id, title: ticket.title, ts: assignedTs });
    } catch (e) {
      logError(db, "notify", `#${ticketId}: ${e.message}`, now());
    }
```

- [ ] **Step 4: Запустить — убедиться, что проходят (и старые тоже).**

Run: `npm test test/engine.test.js`
Expected: PASS (новые 3 + все существующие).

- [ ] **Step 5: Commit.**

```bash
git add backend/src/engine.js backend/test/engine.test.js
git commit -m "feat(engine): публикация SSE-уведомления адресату при assigned"
```

---

## Task 6: Endpoint `GET /events` (SSE)

**Files:**
- Modify: `backend/src/app.js:62` (сигнатура `createApp`), вставка endpoint'а перед middleware `X-Plugin-Secret` (`backend/src/app.js:111`)
- Test: `backend/test/app.test.js`

**Interfaces:**
- Consumes: `notifier.subscribe(res, userId, lastEventId)` (Task 4); `assignedForUserSince(db, userId, sinceTs)` (Task 3).
- Produces: `createApp` принимает доп. поля `notifier` и `notifySecret`. `GET /events?key=<NOTIFY_SECRET>&user=<id>`:
  - без/с неверным `key` → 401 JSON;
  - невалидный `user` (не `\d{1,20}`) → 400 JSON;
  - иначе → SSE-поток (заголовки `text/event-stream`, `X-Accel-Buffering: no`), при первом коннекте (нет `Last-Event-ID`) — догон из `assignments` за 10 мин без `id:`-поля; далее подписка на живые события.
- Регистрируется ДО middleware `X-Plugin-Secret` (строка 111): EventSource не шлёт кастомные заголовки, авторизация — через `key` в query (как `/webhook`).

- [ ] **Step 1: Написать падающие тесты.** Добавить в `backend/test/app.test.js`. Обновить хелпер `makeApp`, чтобы прокидывал `notifier` и `notifySecret`:

```javascript
const NOTIFY_SECRET = "n0tify";

function stubNotifier() {
  const subs = [];
  return {
    subs,
    subscribe: (res, userId) => { subs.push({ res, userId }); return () => {}; },
    publish: () => {},
  };
}

// Расширить существующий makeApp (или добавить параметры):
function makeAppN(db, { engine = stubEngine(), hde = stubHde(), notifier = stubNotifier() } = {}) {
  return createApp({
    db, engine, hde, notifier,
    secret: SECRET, notifySecret: NOTIFY_SECRET,
    hdeOrigin: "https://acc.example", now: () => 1000,
  });
}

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
```

Примечание: SSE — долгоживущий поток; тест проверяет заголовки и факт подписки, затем рвёт соединение (`response.destroy()`), чтобы `supertest` не висел. Если этот приём окажется флейки в среде исполнителя — допустимо свести тест к проверке 401/400 и вынести проверку заголовков в ручной чек-лист Task 8; но сначала попробовать как написано.

- [ ] **Step 2: Запустить — убедиться, что падают.**

Run: `npm test -- --test-name-pattern="events:"`
Expected: FAIL (нет роута `/events` → 404, или 401 из-за общего middleware).

- [ ] **Step 3: Реализовать.** В `backend/src/app.js` расширить сигнатуру `createApp`:

```javascript
export function createApp({ db, engine, hde, secret, notifySecret, notifier, hdeOrigin, now = () => Math.floor(Date.now() / 1000), stats = createStats() }) {
```

Добавить импорт `assignedForUserSince` в блок импортов из `./db.js` (строки 3-6).

Вставить endpoint ДО middleware `X-Plugin-Secret` (перед `app.use((req, res, next) => { if (req.get("X-Plugin-Secret") ...` на строке 111), после блока `/webhook`:

```javascript
  // SSE-поток уведомлений о назначении. До auth-middleware: EventSource не шлёт
  // кастомные заголовки → секрет в key (свой, read-only NOTIFY_SECRET; админский
  // PLUGIN_SECRET сюда не годится). Внешний путь /assign/events (nginx срезает
  // /assign/). Ноль вызовов HDE: живые события из notifier, догон — из SQLite.
  const NOTIFY_CATCHUP_SEC = 600;
  app.get("/events", (req, res) => {
    if ((req.query.key || "") !== notifySecret) return res.status(401).json({ error: "unauthorized" });
    const userId = String(req.query.user || "").trim();
    if (!/^\d{1,20}$/.test(userId)) return res.status(400).json({ error: "invalid user" });
    res.writeHead(200, {
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-cache, no-transform",
      "Connection": "keep-alive",
      "X-Accel-Buffering": "no", // nginx: не буферизовать поток (см. spike-results)
    });
    res.write("retry: 3000\n\n"); // клиенту: реконнект через 3 сек
    const lastEventId = Number(req.get("Last-Event-ID") || 0) || 0;
    // Первый коннект (нет Last-Event-ID) — догон пропущенного из журнала за окно.
    // Без id: клиент дедупит по ticketId+ts, а Last-Event-ID остаётся от живых событий.
    if (!lastEventId) {
      for (const r of assignedForUserSince(db, userId, now() - NOTIFY_CATCHUP_SEC)) {
        res.write(`data: ${JSON.stringify({ ticketId: r.ticket_id, userId, title: "", ts: r.ts })}\n\n`);
      }
    }
    const unsubscribe = notifier.subscribe(res, userId, lastEventId);
    if (!unsubscribe) { res.end(); return; } // cap подписчиков исчерпан
    req.on("close", unsubscribe);
  });
```

- [ ] **Step 4: Запустить — убедиться, что проходят (и старые тоже).**

Run: `npm test test/app.test.js`
Expected: PASS.

- [ ] **Step 5: Commit.**

```bash
git add backend/src/app.js backend/test/app.test.js
git commit -m "feat(app): GET /events — SSE-поток уведомлений (key-auth, догон из журнала)"
```

---

## Task 7: Сборка в server.js + NOTIFY_SECRET

**Files:**
- Modify: `backend/src/server.js`
- Modify: `backend/.env.example`

**Interfaces:**
- Consumes: `createNotifier` (Task 4), расширенные `createEngine` (Task 5) и `createApp` (Task 6).
- Produces: рабочий процесс, где движок публикует, а `/events` отдаёт. `NOTIFY_SECRET` — обязательная env (падение с `FATAL`, если не задана, как остальные обязательные).

- [ ] **Step 1: Добавить NOTIFY_SECRET в обязательные и создать notifier.** В `backend/src/server.js`:

Добавить `"NOTIFY_SECRET"` в массив `REQUIRED` (строка 8):

```javascript
const REQUIRED = ["PLUGIN_SECRET", "NOTIFY_SECRET", "HDE_ORIGIN", "HDE_BASE_URL", "HDE_AUTH_USER", "HDE_AUTH_TOKEN", "HDE_DEPARTMENT_ID", "HDE_IN_WORK_STATUSES"];
```

Добавить импорт `createNotifier` (строки 1-6):

```javascript
import { createNotifier } from "./notify.js";
```

Создать notifier и прокинуть в engine и app (заменить строки 46-47):

```javascript
const notifier = createNotifier();
const engine = createEngine({ db, hde, notifier });
const app = createApp({
  db, engine, hde, notifier,
  secret: process.env.PLUGIN_SECRET,
  notifySecret: process.env.NOTIFY_SECRET,
  hdeOrigin: process.env.HDE_ORIGIN, stats,
});
```

- [ ] **Step 2: Добавить ключ в `.env.example`.** После строки `PLUGIN_SECRET=change-me`:

```
# Read-only секрет для плагина-уведомителя (SSE /events). Отдельный от PLUGIN_SECRET:
# его несёт HTML, видимый рядовым агентам, — админский секрет туда попадать не должен.
NOTIFY_SECRET=change-me-too
```

- [ ] **Step 3: Проверить, что процесс поднимается.** Убедиться, что весь тест-сьют зелёный (сборка модулей не сломана):

Run: `npm test`
Expected: PASS (все файлы).

Затем smoke-проверка старта (нужен заполненный `.env` с `NOTIFY_SECRET`; при отсутствии — процесс обязан упасть с `FATAL: не заданы NOTIFY_SECRET`):

Run: `node --experimental-sqlite src/server.js` (Ctrl+C после строки `HDE assign backend on 127.0.0.1:...`)
Expected: старт без ошибок; при пустом `NOTIFY_SECRET` — `FATAL`.

- [ ] **Step 4: Commit.**

```bash
git add backend/src/server.js backend/.env.example
git commit -m "feat(server): собрать notifier, прокинуть в engine/app, обязательный NOTIFY_SECRET"
```

---

## Task 8: Плагин-уведомитель `panel/notify.html`

**Files:**
- Create: `panel/notify.html`

**Interfaces:**
- Consumes: `GET /assign/events?key=<NOTIFY_SECRET>&user=<id>` (SSE, Task 6). Способ получить `user_id` — из Task 1 Step 3.
- Produces: HTML-плагин (тип «Глобально»), проигрывающий звук + анимированный тост на каждое событие. Переменные плагина в админке HDE: `client API_BASE` (как в `plugin.html`), `client NOTIFY_SECRET`, `client TICKET_URL` (шаблон, дефолт как в `plugin.html`).

Задача — ручная (как `plugin.html`): автотестов нет, проверка по чек-листу в браузере. Bootstrap повторяет инвариант панели (подписка на `HDE.on("ready")` + fallback-опрос `HDE.request`; ошибки init — в бейдж).

- [ ] **Step 1: Создать каркас плагина.** Создать `panel/notify.html`. Структура (полный ориентир — `panel/plugin.html:385-424`):
  - Комментарий-шапка с переменными плагина (`API_BASE`, `NOTIFY_SECRET`, `TICKET_URL`).
  - `<style>` для контейнера тостов `#asgn-root` и тоста `.asgn-toast` (см. Step 3).
  - Скрытый контейнер тостов: `<div id="asgn-root" aria-live="polite"></div>` + кнопка активации звука.
  - IIFE-bootstrap: флаг `booted`, `boot()` вызывает `main()` в try/catch, `initError(msg)` пишет в бейдж; подписка `HDE.on("ready", boot)` + fallback-poll `HDE.request` с потолком 10 сек (скопировать паттерн `plugin.html:414-424`).

- [ ] **Step 2: Идентификация и подключение SSE.** В `main()`:
  - Прочитать `HDE.vars`: `API_BASE`, `NOTIFY_SECRET`, `TICKET_URL` (дефолт `/ru/ticket/list/filter/id/1/ticket/{id}`). Если `API_BASE` или `NOTIFY_SECRET` не заданы — `initError` и выход.
  - Получить `user_id` способом из Task 1 Step 3. Если способ — асинхронный `HDE.request`, дождаться и лишь затем открывать поток; если id недоступен — `initError("не удалось определить сотрудника")` (или fallback-путь из decision gate Task 1).
  - Открыть поток:

```javascript
var url = API_BASE + "/events?key=" + encodeURIComponent(NOTIFY_SECRET) + "&user=" + encodeURIComponent(userId);
var es = new EventSource(url);
es.onmessage = function (ev) {
  var data; try { data = JSON.parse(ev.data); } catch (e) { return; }
  if (!data || !data.ticketId) return;
  if (seenRecently(data)) return; // дедуп: реконнект/догон/несколько вкладок
  notify(data);
};
es.onerror = function () { /* EventSource сам реконнектит; ничего не делаем */ };
```

- [ ] **Step 3: Звук + анимированный тост.** Реализовать `notify(data)` и активацию звука:
  - Звук: короткий двухтональный WAV, зашитый base64 в переменную `SOUND_DATA_URI` (сгенерировать ~0.5 сек, без внешних файлов). `var beep = new Audio(SOUND_DATA_URI);`
  - Автоплей-политика: кнопка «🔔 Включить уведомления» (видна, пока не активировано). По клику: `beep.play()` (разблокирует аудио жестом), затем спрятать кнопку, записать флаг в `localStorage` (`asgn_sound_on`). При загрузке — если флаг есть, кнопку не показывать, но помнить, что до первого реального жеста в текущей сессии звук может быть заблокирован (браузерная политика per-сессия — приемлемо; тост всё равно покажется).
  - Тост: создать элемент, вставить в `#asgn-root`, текст «Тикет #N назначен вам» + (если `data.title`) вторая строка с темой. Клик по тосту → `window.open`/переход по `TICKET_URL.replace("{id}", data.ticketId)`.
  - Анимация (CSS): появление — `transform: translateY(8px)` + `opacity:0` → `translateY(0)` + `opacity:1` за ~200мс; показ 4–5 сек; исчезание — `opacity` → 0 за ~300мс, затем `remove()`. Использовать `transition` + класс `.asgn-show`/`.asgn-hide`; уважать `@media (prefers-reduced-motion: reduce)` (без анимации). Стиль — токены из `plugin.html` (`--asg-accent` и т.п.), но со своим префиксом `asgn-`.
  - Звук играть одновременно с показом тоста: `try { beep.currentTime = 0; beep.play(); } catch (e) {}`.

- [ ] **Step 4: Клиентский дедуп.** Реализовать `seenRecently(data)`:
  - Ключ `data.ticketId + ":" + data.ts`.
  - Хранить множество ключей в `localStorage` (`asgn_seen`, массив с обрезкой до ~50 последних). Если ключ уже есть — вернуть `true` (не звучать/не показывать повторно). Это гасит дубли от реконнекта, догона и нескольких открытых вкладок HDE.

- [ ] **Step 5: Ручная проверка по чек-листу.** Обновить содержимое плагина в админке HDE (тип «Глобально»), задать переменные `API_BASE`/`NOTIFY_SECRET`. Проверить:
  - [ ] Плагин грузится у рядового агента, бейдж без ошибки.
  - [ ] Кнопка «Включить уведомления» появляется один раз; после клика исчезает.
  - [ ] Тестовое назначение этому агенту → звук + тост в течение ~1-2 сек.
  - [ ] Клик по тосту открывает нужный тикет.
  - [ ] Тост плавно появляется и исчезает; при `prefers-reduced-motion` — без анимации.
  - [ ] Две открытые вкладки HDE → один звук (дедуп).
  - [ ] Назначение ДРУГОМУ агенту → у этого тишина.
  - [ ] Обрыв сети/сон ноутбука → EventSource реконнектит, пропущенное приходит (догон/replay), без дублей.

- [ ] **Step 6: Commit.**

```bash
git add panel/notify.html
git commit -m "feat(panel): плагин-уведомитель — SSE, звук, анимированный тост"
```

---

## Task 9: Документация (инварианты)

**Files:**
- Modify: `CLAUDE.md` (раздел «Инварианты, которые нельзя нарушать» и «Endpoints и авторизация»)
- Modify: `README.md` (настройка второго плагина + NOTIFY_SECRET)

**Interfaces:**
- Consumes: поведение из Tasks 4-8.
- Produces: зафиксированные инварианты, чтобы будущие правки их не сломали.

- [ ] **Step 1: Добавить инвариант уведомлений в `CLAUDE.md`.** В раздел «Инварианты» — новый буллет:

```markdown
- **Уведомления о назначении (SSE, `notify.js`)** — после успешного `assignTicket`
  движок публикует событие адресату через `notifier.publish` (в `try/catch`: сбой
  доставки не роняет конвейер). Доставка — SSE `GET /events?key=<NOTIFY_SECRET>&user=<id>`,
  плагин `panel/notify.html` (тип «Глобально», у каждого агента) держит `EventSource`,
  на событие — звук + анимированный тост. **0 вызовов HDE:** `title` берётся из уже
  полученного `getTicket`, догон адресату — из локального `assignments`
  (`assignedForUserSince`, окно 600 сек). Секрет `NOTIFY_SECRET` — отдельный, read-only:
  админский `PLUGIN_SECRET` в HTML уведомителя не попадает (его видят рядовые агенты).
  Единственный новый таймер — heartbeat SSE (запись в открытый сокет, не опрос HDE).
  Клиентский дедуп по `ticketId+ts` (реконнект/догон/несколько вкладок = один звук).
  После правок `panel/notify.html` содержимое плагина в админке HDE обновляется вручную.
```

- [ ] **Step 2: Обновить раздел «Endpoints и авторизация» в `CLAUDE.md`.** Дополнить описанием: `/events` авторизуется `NOTIFY_SECRET` в `?key=` (EventSource не шлёт заголовки, как вебхук); зарегистрирован до middleware `X-Plugin-Secret`.

- [ ] **Step 3: Обновить `README.md`.** Добавить: (а) `NOTIFY_SECRET` в список env; (б) короткую инструкцию «второй плагин в HDE: тип „Глобально“, переменные `API_BASE`/`NOTIFY_SECRET`/`TICKET_URL`, содержимое — `panel/notify.html`».

- [ ] **Step 4: Commit.**

```bash
git add CLAUDE.md README.md
git commit -m "docs: инвариант SSE-уведомлений (CLAUDE.md) + настройка второго плагина (README)"
```

---

## Self-Review

**Spec coverage:**
- SSE-бекенд `notify.js` → Task 4. ✅
- Wiring в engine (publish при assigned) → Task 5. ✅
- `title` из getTicket без доп. вызова HDE → Task 2. ✅
- Endpoint `/events` + `NOTIFY_SECRET` + auth до middleware → Task 6, 7. ✅
- Догон из `assignments` 10 мин + replay по Last-Event-ID → Task 3 (db), Task 6 (endpoint), Task 4 (буфер). ✅
- Heartbeat, cap подписчиков, отписка по close → Task 4, 6. ✅
- Плагин: тост с анимацией, звук, активация, дедуп, bootstrap-инвариант → Task 8. ✅
- Edge cases (обрыв, дубли, чужой юзер, enabled=0/вне окна = нет событий) → Task 5 (только при assigned), Task 8 чек-лист. ✅
- Спайк как шаг 0 (тип «Глобально», звук в iframe, user_id, nginx) → Task 1. ✅
- Инварианты в CLAUDE.md → Task 9. ✅
- Вне скоупа (системные Web Notification, Telegram, ручное назначение, Web Push) — задач нет. ✅

**Placeholder scan:** каждый backend-шаг несёт полный код и команду с ожидаемым выводом. `user_id` в Task 8 — единственная величина, зависящая от живого спайка; это осознанная зависимость Task 1 → Task 8, а не placeholder (Task 1 обязана выдать конкретный метод, decision gate это фиксирует). `SOUND_DATA_URI` генерируется в Task 8 Step 3 (описан состав звука). ✅

**Type consistency:** `publish({ ticketId, userId, title, ts })` — одинаково в Task 4 (реализация), Task 5 (вызов из engine), Task 6 (формат data). `subscribe(res, userId, lastEventId) -> unsubscribe|null` — Task 4 и Task 6 совпадают. `assignedForUserSince(db, userId, sinceTs) -> [{ticket_id, ts}]` — Task 3 и Task 6. `parseTicket -> {id, ownerId, title}` — Task 2 и Task 5. `createApp({..., notifier, notifySecret})`, `createEngine({..., notifier})` — Task 6/5 и Task 7. ✅
