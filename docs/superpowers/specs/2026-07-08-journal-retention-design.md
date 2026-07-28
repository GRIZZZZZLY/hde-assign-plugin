# Ретенция журнала назначений (7 дней) + больше записей в панели

Дата: 2026-07-08

## Проблема

Таблицы `assignments` (журнал назначений) и `errors` в SQLite растут без ограничений —
чистки нет (кроме однократного `DELETE ... WHERE result = 'skipped_disabled'` в `openDb`).
Число «50» в коде — это лимит **отображения** (`recentResults(db, 50)`), а не хранения.

Нужно:

1. Показывать в панели больше 50 записей.
2. Не давать БД разрастаться — хранить данные только за окно 7 дней (обе таблицы).

## Решение (обзор)

- **Показ:** лимит отдачи журнала 50 → 500. Панель не меняется (уже пагинирует и фильтрует).
- **Хранение:** ретенция 7 дней для `assignments` и `errors` — локальный `DELETE` в SQLite.
- **Триггер чистки:** при старте (`recover`) и при активности (запись в журнал/очередь),
  с троттлингом «не чаще 1 раза в сутки» через метку в `settings`.

Инвариант «никогда не опрашивать HDE фоном» **не нарушается** — чистка это только
локальные `DELETE` в SQLite, ни одного вызова HDE API. Новых фоновых таймеров нет:
чистка навешивается на уже существующие точки (старт + последовательный chain обработки).

## Компоненты

### 1. `backend/src/db.js` — `pruneOld` (чистая функция)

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

- Единственное место маппинга остаётся `hde.js parse*` — `pruneOld` его не касается.
- `.changes` у `node:sqlite` `StatementSync.run()` — число удалённых строк (для тестов/лога).

### 2. `backend/src/engine.js` — `maybePrune` + новые параметры

Новые инжектируемые параметры `createEngine` (в духе `dedupSec`):

```js
retentionSec = 604800,      // 7 суток
cleanupThrottleSec = 86400, // не чаще 1 раза в сутки
```

Логика (использует инжектируемый `now` → детерминизм в тестах):

```js
function maybePrune() {
  const t = now();
  const last = Number(getSetting(db, "last_cleanup_ts", "0")) || 0;
  if (t - last < cleanupThrottleSec) return;
  setSetting(db, "last_cleanup_ts", t); // метку ставим ДО DELETE — не долбим при частой активности
  pruneOld(db, t - retentionSec);
}
```

Точки вызова (все дёшевы из-за троттла, все в последовательном chain — гонок нет):

- `recover()` — при старте процесса.
- Верх `processTask()` — путь вебхука (в т.ч. скипы: чистка идёт до early-return).
- Верх `runQueue()` — путь разбора очереди (активность без вебхуков).

Троттл-метка `last_cleanup_ts` живёт в `settings` → переживает рестарт: частые
перезапуски не приводят к чистке чаще раза в сутки.

Импорты в `engine.js` дополнить: `setSetting`, `pruneOld` из `db.js`
(`getSetting` уже импортирован).

### 3. `backend/src/app.js` — лимит показа

- [`app.js`](../../../backend/src/app.js): вызов `recentResults(db, 50)` → `recentResults(db, 500)`.
- [`db.js`](../../../backend/src/db.js): дефолт `recentResults(db, limit = 50)` → `500` для консистентности.
- `handledRecently` использует собственный запрос (не `recentResults`) — не затронут.

### 4. `panel/plugin.html` — без изменений

Панель уже загружает весь `st.journal`, пагинирует (15/стр) и фильтрует клиентски.
Метка «последних событий: N» остаётся корректной. Ручной перезалив `plugin.html`
в админку HDE **не требуется**.

## Данные / поток

```
вебхук/очередь/старт
  → maybePrune()  (throttle: >24ч с last_cleanup_ts?)
      → setSetting(last_cleanup_ts = now)
      → pruneOld(db, now - 604800)   // DELETE из assignments и errors
  → (дальше обычная обработка)

GET /panel/state → recentResults(db, 500) → journal (до 500 строк) → панель
```

## Обработка ошибок

- `pruneOld` — простой `DELETE`, при исключении пробрасывается; метка уже переставлена,
  повторных попыток в этот день не будет (приемлемо: DELETE тривиален).
- Отсутствие/битость `last_cleanup_ts` → `Number(...) || 0` → чистка сработает.

## Тесты

- `backend/test/db.test.js`: `pruneOld` — записи старше окна удалены из **обеих** таблиц,
  свежие остались; возвращает корректные `.changes`.
- `backend/test/engine.test.js`: инжект малых `retentionSec` / `cleanupThrottleSec` + `now`:
  - чистка срабатывает на `recover()`;
  - троттл: повторный триггер в пределах окна не чистит;
  - запись старше `retentionSec` удаляется, свежая остаётся;
  - `last_cleanup_ts` пишется в `settings`.

## Вне рамок (YAGNI)

- UI/env для настройки окна и лимита — хардкод-константы (окно 7д, показ 500).
- Ретенция по количеству строк (только по времени).
- Экспорт/архивация старых записей перед удалением.
