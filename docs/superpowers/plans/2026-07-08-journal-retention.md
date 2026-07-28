# Ретенция журнала (7 дней) + больше записей — план реализации

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Ограничить рост SQLite окном 7 дней (`assignments` + `errors`) и показывать в панели до 500 последних записей вместо 50.

**Architecture:** Чистая функция `pruneOld` в `db.js` (локальный `DELETE`, HDE не трогает). Троттл-обёртка `maybePrune` в `engine.js` использует инжектируемый `now` и метку `last_cleanup_ts` в `settings` (не чаще 1/сут). Вызывается из `recover()` (старт) и с верха `processTask()`/`runQueue()` (активность). Лимит показа поднят в `app.js`/`db.js`. Панель не меняется.

**Tech Stack:** Node.js ≥ 22.5, `node:sqlite` (флаг `--experimental-sqlite`), `node:test` + `node:assert/strict`.

## Global Constraints

- Node.js ≥ 22.5; все запуски с `--experimental-sqlite` (уже в npm-скриптах).
- Инвариант: **никогда не опрашивать HDE фоном** — чистка это только локальные `DELETE` в SQLite, ни одного вызова HDE.
- Обработка строго последовательная (`chain`) — новые вызовы не создают параллельных путей.
- Тесты: БД через `openDb(":memory:")`; детерминизм — инъекцией `now` в `createEngine`.
- Все команды выполняются из `backend/`.
- Окно ретенции и лимит показа — хардкод-константы (7 сут = 604800 c; показ = 500). Без UI/env (YAGNI).

---

### Task 1: `pruneOld` — чистка обеих таблиц по окну

**Files:**
- Modify: `backend/src/db.js` (добавить экспорт `pruneOld` после `recentErrors`)
- Test: `backend/test/db.test.js`

**Interfaces:**
- Consumes: `openDb`, `logResult`, `recentResults`, `logError`, `recentErrors` (уже есть в `db.js`).
- Produces: `pruneOld(db, olderThanTs) → { assignments: number, errors: number }` — удаляет строки с `ts < olderThanTs` из `assignments` и `errors`, возвращает число удалённых в каждой.

- [ ] **Step 1: Написать падающий тест**

В `backend/test/db.test.js` добавить `pruneOld` в импорт из `../src/db.js` и в конец файла:

```js
test("pruneOld: удаляет старое из обеих таблиц, свежее оставляет", () => {
  const db = openDb(":memory:");
  logResult(db, { ticketId: "old", result: "assigned" }, 800);
  logResult(db, { ticketId: "fresh", result: "assigned" }, 950);
  logError(db, "task", "старая ошибка", 800);
  logError(db, "task", "свежая ошибка", 960);

  const removed = pruneOld(db, 900);

  assert.deepEqual(removed, { assignments: 1, errors: 1 });
  const journal = recentResults(db, 10);
  assert.equal(journal.length, 1);
  assert.equal(journal[0].ticket_id, "fresh");
  const errs = recentErrors(db, 10);
  assert.equal(errs.length, 1);
  assert.equal(errs[0].message, "свежая ошибка");
});
```

- [ ] **Step 2: Запустить тест — убедиться, что падает**

Run: `npm test`
Expected: FAIL — `pruneOld is not a function` (или `undefined`).

- [ ] **Step 3: Реализовать `pruneOld`**

В `backend/src/db.js` после функции `recentErrors` (конец файла) добавить:

```js
// Ретенция: чистим журнал и ошибки старше окна. Локальный DELETE, HDE не трогаем.
// Дедуп (handledRecently, окно dedupSec=600с) смотрит записи максимум за 10 мин —
// 7 дней >> 10 мин, поэтому чистка никогда не удаляет записи, релевантные дедупу.
export function pruneOld(db, olderThanTs) {
  const assignments = db.prepare("DELETE FROM assignments WHERE ts < ?").run(olderThanTs).changes;
  const errors = db.prepare("DELETE FROM errors WHERE ts < ?").run(olderThanTs).changes;
  return { assignments, errors };
}
```

- [ ] **Step 4: Запустить тест — убедиться, что проходит**

Run: `npm test`
Expected: PASS (все тесты, включая новый).

- [ ] **Step 5: Коммит**

```bash
git add backend/src/db.js backend/test/db.test.js
git commit -m "feat(db): pruneOld — ретенция assignments и errors по окну"
```

---

### Task 2: `maybePrune` — троттл-обёртка и точки вызова

**Files:**
- Modify: `backend/src/engine.js` (импорт, параметры `createEngine`, функция `maybePrune`, вызовы в `recover`/`processTask`/`runQueue`)
- Test: `backend/test/engine.test.js`

**Interfaces:**
- Consumes: `pruneOld` (Task 1), `getSetting`/`setSetting` из `db.js`, инжектируемый `now`.
- Produces: внутренняя `maybePrune()` — при `now() - last_cleanup_ts ≥ cleanupThrottleSec` пишет `last_cleanup_ts = now()` в `settings` и зовёт `pruneOld(db, now() - retentionSec)`; иначе ничего. Ошибки `pruneOld` глотает (чистка не критична, не роняет обработку). Новые параметры `createEngine`: `retentionSec = 604800`, `cleanupThrottleSec = 86400`.

- [ ] **Step 1: Написать падающие тесты**

В `backend/test/engine.test.js` добавить `getSetting`, `logResult`, `logError`, `recentResults`, `recentErrors` в импорт из `../src/db.js` (часть уже импортирована — дополнить недостающие) и в конец файла:

```js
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
```

- [ ] **Step 2: Запустить тесты — убедиться, что падают**

Run: `npm test`
Expected: FAIL — старьё не удаляется (`recentResults(...).length` == 2 в первом тесте; `last_cleanup_ts` == "0").

- [ ] **Step 3: Добавить импорт и параметры в `engine.js`**

В `backend/src/engine.js` в импорте из `./db.js` (строка с `logResult, handledRecently, ...`) добавить `setSetting` и `pruneOld` (`getSetting` уже импортирован выше):

```js
import {
  getSetting, setSetting, addTask, pendingTasks, finishTask, touchOperator, lastAssignedMap,
  logResult, handledRecently, queuePush, queueList, queueRemove, queueInc, inQueue, logError, pruneOld,
} from "./db.js";
```

> Примечание: приведи строку импорта к реально существующей — добавь только `setSetting` и `pruneOld`, остальное не трогай.

В сигнатуре `createEngine` добавить два параметра рядом с `dedupSec`:

```js
export function createEngine({
  db, hde, now = () => Math.floor(Date.now() / 1000),
  dedupSec = 600, maxAttempts = 5, retries = 3,
  retentionSec = 604800, cleanupThrottleSec = 86400,
  baseIntervalMs = 120000, maxIntervalMs = 900000,
  setTimeoutImpl = setTimeout, clearTimeoutImpl = clearTimeout,
}) {
```

- [ ] **Step 4: Добавить функцию `maybePrune`**

В теле `createEngine`, рядом с `inWindow()` (после неё), добавить:

```js
// Ретенция журнала/ошибок: локальный DELETE (HDE не трогаем), троттл через метку
// last_cleanup_ts в settings — не чаще раза в cleanupThrottleSec. Метку ставим ДО
// чистки, чтобы не долбить при частой активности; ошибку чистки глотаем (не критично).
function maybePrune() {
  const t = now();
  if (t - (Number(getSetting(db, "last_cleanup_ts", "0")) || 0) < cleanupThrottleSec) return;
  setSetting(db, "last_cleanup_ts", t);
  try { pruneOld(db, t - retentionSec); } catch { /* чистка не критична — обработку не роняем */ }
}
```

- [ ] **Step 5: Навесить вызовы на 3 точки**

1. `recover()` — первой строкой тела функции:

```js
  function recover() {
    maybePrune();
    for (const t of pendingTasks(db)) {
      chain = chain.then(() => processTask(t.id, t.ticket_id)).catch(() => {});
    }
    scheduleQueue();
  }
```

2. `processTask(taskId, ticketId)` — первой строкой внутри `try {`:

```js
  async function processTask(taskId, ticketId) {
    try {
      maybePrune();
      if (inQueue(db, ticketId) || handledRecently(db, ticketId, now() - dedupSec)) {
```

3. `runQueue()` — первой строкой тела функции (найти `async function runQueue()` / `function runQueue()` и вставить `maybePrune();` первой строкой её тела).

- [ ] **Step 6: Запустить тесты — убедиться, что проходят**

Run: `npm test`
Expected: PASS (все тесты, включая два новых; существующие engine-тесты не сломаны).

- [ ] **Step 7: Коммит**

```bash
git add backend/src/engine.js backend/test/engine.test.js
git commit -m "feat(engine): maybePrune — троттл-чистка журнала на старте и активности"
```

---

### Task 3: Лимит показа журнала 50 → 500

**Files:**
- Modify: `backend/src/db.js` (дефолт `recentResults`)
- Modify: `backend/src/app.js` (вызов в `/panel/state`)
- Test: `backend/test/db.test.js`

**Interfaces:**
- Consumes: `recentResults(db, limit)` (уже есть).
- Produces: дефолт `recentResults` = 500; `/panel/state` отдаёт до 500 записей.

- [ ] **Step 1: Написать падающий тест**

В `backend/test/db.test.js` добавить в конец файла:

```js
test("recentResults: дефолтный лимит покрывает свыше 50 записей", () => {
  const db = openDb(":memory:");
  for (let i = 0; i < 60; i++) logResult(db, { ticketId: String(i), result: "assigned" }, 100 + i);
  assert.equal(recentResults(db).length, 60); // дефолт ≥ 500, а не 50
});
```

- [ ] **Step 2: Запустить тест — убедиться, что падает**

Run: `npm test`
Expected: FAIL — `recentResults(db).length` == 50 (старый дефолт).

- [ ] **Step 3: Поднять дефолт и лимит в `/panel/state`**

В `backend/src/db.js`:

```js
export function recentResults(db, limit = 500) {
  return db.prepare("SELECT * FROM assignments ORDER BY id DESC LIMIT ?").all(limit);
}
```

В `backend/src/app.js` в обработчике `GET /panel/state`:

```js
    const journal = recentResults(db, 500);
```

- [ ] **Step 4: Запустить тест — убедиться, что проходит**

Run: `npm test`
Expected: PASS (все тесты).

- [ ] **Step 5: Коммит**

```bash
git add backend/src/db.js backend/src/app.js backend/test/db.test.js
git commit -m "feat(panel): показ журнала до 500 записей (было 50)"
```

---

## Итоговая проверка (после всех задач)

- [ ] `npm test` — весь `backend/test/` зелёный.
- [ ] `assignments` и `errors` не растут дольше 7 дней (проверяется тестами Task 1/2).
- [ ] Панель показывает до 500 последних, `plugin.html` не менялся → ручной перезалив в HDE не нужен.
- [ ] Ни одного нового вызова HDE и ни одного нового фонового таймера — только локальный SQLite на существующих точках.

## Self-review (сверка со spec)

- **Показ 50→500:** Task 3. ✓
- **Ретенция 7 дней, обе таблицы:** Task 1 (`pruneOld`) + Task 2 (окно). ✓
- **Триггер старт + при записи, троттл 1/сут:** Task 2 (`recover`/`processTask`/`runQueue` + `last_cleanup_ts`). ✓
- **Инвариант HDE:** только `DELETE`, тесты без HDE-вызовов. ✓
- **Детерминизм тестов:** инъекция `now`, малые `retentionSec`/`cleanupThrottleSec`. ✓
- **Уточнение против spec:** `maybePrune` глотает ошибку `pruneOld` (try/catch) — spec говорил «пробрасывается»; обёртка безопаснее (чистка не должна ронять обработку тикета). Функциональность и инварианты не меняются.
