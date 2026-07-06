# Лимит «в работе» — план реализации

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Общий лимит тикетов «в работе»: перегруженные сотрудники не получают новых назначений; настройка из панели, 0 = выключено.

**Architecture:** Ключ `max_in_work` в `settings`; фильтр кандидатов в `engine.tryAssign` по `hde.countInWork()` (нагрузка запрашивается только когда нужна); поле в карточке настроек панели.

**Tech Stack:** как весь проект — Node ≥ 22.5, Express, node:test, vanilla JS панель.

**Спека:** `docs/superpowers/specs/2026-07-06-max-in-work-limit-design.md`

## Global Constraints

- Команды из `backend/`; `npm test` = `node --experimental-sqlite --test`.
- Лимит 0 (дефолт) → поведение и число вызовов HDE НЕ меняются.
- Валидация `max_in_work`: целое 0..999; прокси HDE доставляет строки — принимать строку и число.
- Комментарии — по-русски, объясняют «почему».

---

### Task 1: app.js — max_in_work в PATCH и state

**Files:** Modify `backend/src/app.js`; Test `backend/test/app.test.js`.

**Interfaces:** Produces: `settings.max_in_work` (number) в ответах; PATCH принимает `max_in_work`.

- [ ] Step 1: тесты (RED):

```js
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
```

- [ ] Step 2: RED — `settings.max_in_work` undefined.
- [ ] Step 3: реализация. В `settingsPayload()` добавить `max_in_work: Number(getSetting(db, "max_in_work", "0"))`. В PATCH до записей (рядом с валидацией списков):

```js
    let maxInWork;
    if (req.body && req.body.max_in_work !== undefined) {
      const n = Number(req.body.max_in_work);
      if (!Number.isInteger(n) || n < 0 || n > 999) return res.status(400).json({ error: "invalid max_in_work" });
      maxInWork = n;
    }
```

и после записи списков: `if (maxInWork !== undefined) setSetting(db, "max_in_work", String(maxInWork));` (порядок: любая 400 — до первого setSetting).

- [ ] Step 4: `npm test` PASS. Step 5: commit `feat(app): настройка max_in_work`.

### Task 2: engine.js — фильтр по лимиту

**Files:** Modify `backend/src/engine.js` (tryAssign ~48-79, runQueue ~118-119); Test `backend/test/engine.test.js`.

**Interfaces:** Consumes `getSetting(db, "max_in_work", "0")`; поведение picker'ов не меняется.

- [ ] Step 1: тесты (RED):

```js
test("лимит: перегруженный отфильтрован, round_robin зовёт countInWork", async () => {
  const db = openDb(":memory:");
  setSetting(db, "max_in_work", "3");
  const hde = mockHde({ staff: ONLINE, counts: { 1: 3, 2: 1 } }); // Анна на лимите
  const e = makeEngine(db, hde);
  e.submit("42");
  await e.idle();
  assert.deepEqual(hde.calls.assignTicket, [["42", "2"]]);
  assert.equal(hde.calls.countInWork, 1);
});

test("лимит: все на лимите → queued с причиной лимита", async () => {
  const db = openDb(":memory:");
  setSetting(db, "max_in_work", "2");
  const hde = mockHde({ staff: ONLINE, counts: { 1: 2, 2: 5 } });
  const e = makeEngine(db, hde);
  e.submit("42");
  await e.idle();
  assert.equal(hde.calls.assignTicket.length, 0);
  const r = recentResults(db, 1)[0];
  assert.equal(r.result, "queued");
  assert.ok(r.reason.includes("лимите"));
  assert.equal(queueList(db).length, 1);
});

test("лимит 0: round_robin НЕ зовёт countInWork (число вызовов HDE не растёт)", async () => {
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
```

- [ ] Step 2: RED. Step 3: реализация — в `tryAssign` заменить блок выбора:

```js
    const algorithm = getSetting(db, "algorithm", "round_robin");
    // Лимит «в работе»: 0 = выключен. Нагрузка нужна и для лимита, и для least_loaded —
    // но round_robin без лимита не должен платить лишним вызовом HDE.
    const limit = Math.max(0, Number(getSetting(db, "max_in_work", "0")) || 0);
    const counts = (algorithm === "least_loaded" || limit > 0)
      ? (ctx.counts || (await hde.countInWork()))
      : null;
    let candidates = online;
    if (limit > 0) {
      candidates = online.filter((s) => (counts[s.id] || 0) < limit);
      if (!candidates.length) {
        if (!ctx.fromQueue) {
          queuePush(db, ticketId, now());
          logResult(db, { ticketId, result: "queued", reason: `все сотрудники на лимите (${limit} «в работе»)` }, now());
          scheduleQueue();
        }
        return { status: "no_candidates" };
      }
    }
    const lastMap = lastAssignedMap(db);
    const picked = algorithm === "least_loaded"
      ? pickLeastLoaded(candidates, counts, lastMap)
      : pickRoundRobin(candidates, lastMap);
```

В `runQueue` строку `const counts = algorithm === "least_loaded" ? await hde.countInWork() : null;` заменить на:

```js
        const limit = Math.max(0, Number(getSetting(db, "max_in_work", "0")) || 0);
        const counts = (algorithm === "least_loaded" || limit > 0) ? await hde.countInWork() : null;
```

- [ ] Step 4: `npm test` PASS (существующие тесты не трогаются). Step 5: commit `feat(engine): лимит тикетов «в работе» на сотрудника`.

### Task 3: панель — поле лимита

**Files:** Modify `panel/plugin.html` (карточка настроек + JS).

- [ ] Step 1: в разметке карточки настроек после `.asg-seg`:

```html
      <span class="asg-label">Лимит «в работе»:</span>
      <input type="number" id="asg-limit" min="0" max="999" style="width:64px; padding:6px 8px; border:1px solid #d5dce0; border-radius:8px; font:inherit;">
      <span class="asg-dim">0 — без лимита</span>
```

- [ ] Step 2: в `render(st)` рядом с `asg-enabled`: `$("asg-limit").value = st.settings.max_in_work;`
- [ ] Step 3: обработчик рядом с остальными:

```js
  $("asg-limit").addEventListener("change", function () {
    req("PATCH", "/panel/settings", { max_in_work: $("asg-limit").value }).then(load).catch(load);
  });
```

- [ ] Step 4: синтакс-проверка `new Function(script)`. Step 5: commit `feat(panel): поле лимита «в работе»`.

### Task 4: README + деплой

- [ ] README: в описание панели/настроек добавить лимит; `npm test` PASS.
- [ ] Деплой: tar-пайп + restart + health (паттерн сессии), smoke: PATCH `max_in_work=5` → state показывает 5 → вернуть 0.
- [ ] Напомнить: обновить содержимое плагина в админке HDE вручную.

## Self-review

- Спека покрыта: хранение (T1), движок оба пути (T2), панель (T3), доки/деплой (T4).
- Плейсхолдеров нет; типы согласованы (`max_in_work` number в API, строка в settings).
- `counts` в `tryAssign` из очереди: runQueue считает по тому же условию → ctx.counts не null, когда нужен; вебхучный путь считает сам.
