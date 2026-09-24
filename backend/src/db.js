import { DatabaseSync } from "node:sqlite";

// Метки вебхука (канал, тип обращения, повод доставки) хранятся рядом с тикетом:
// решение может приниматься позже — после очереди или рестарта. Колонки добавляются
// миграцией, а не в CREATE TABLE: на проде базы уже существуют. Дефолт '' = «метки
// нет» = прежнее поведение, поэтому старые строки не требуют особых случаев в коде.
// via: '' — обычный повод, 'fallback' — страховочное правило диспетчера, которое
// срабатывает по времени, когда обычный повод не наступил (внешнее ИИ-звено молчит).
export function migrateLabels(db) {
  for (const table of ["tasks", "queue", "assignments"]) {
    const cols = db.prepare(`PRAGMA table_info(${table})`).all().map((c) => c.name);
    for (const col of ["channel", "kind", "via"]) {
      if (!cols.includes(col)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${col} TEXT NOT NULL DEFAULT ''`);
    }
  }
}

export function openDb(path) {
  const db = new DatabaseSync(path);
  // synchronous=NORMAL под WAL: fsync на каждом коммите не нужен — при падении
  // ПРОЦЕССА данные целы (их держит WAL), риск только при отказе питания всей машины,
  // и цена ему — потеря последних записей журнала. Записи у нас синхронные и лежат
  // на горячем пути вебхука (persist-first), поэтому выигрыш идёт прямо в задержку ответа.
  if (path !== ":memory:") db.exec("PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL;");
  db.exec(`
    CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS operators (
      user_id TEXT PRIMARY KEY,
      name TEXT NOT NULL DEFAULT '',
      last_assigned_ts INTEGER NOT NULL DEFAULT 0
    );
    CREATE TABLE IF NOT EXISTS tasks (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      ticket_id TEXT NOT NULL,
      received_ts INTEGER NOT NULL,
      state TEXT NOT NULL DEFAULT 'pending'
    );
    CREATE INDEX IF NOT EXISTS idx_tasks_state ON tasks(state);
    CREATE TABLE IF NOT EXISTS assignments (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      ticket_id TEXT NOT NULL,
      user_id TEXT NOT NULL DEFAULT '',
      user_name TEXT NOT NULL DEFAULT '',
      algorithm TEXT NOT NULL DEFAULT '',
      result TEXT NOT NULL,
      reason TEXT NOT NULL DEFAULT '',
      ts INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_assign_ticket_ts ON assignments(ticket_id, ts);
    -- retention: pruneOld удаляет по ts < X — иначе полный SCAN (при синхронном SQLite блокирует сервер).
    CREATE INDEX IF NOT EXISTS idx_assign_ts ON assignments(ts);
    -- Вариант 3: assignedCountsSince фильтрует result='assigned' AND ts>=X — частичный индекс убирает SCAN на каждый тикет.
    CREATE INDEX IF NOT EXISTS idx_assign_assigned_ts_user ON assignments(ts, user_id) WHERE result = 'assigned';
    CREATE TABLE IF NOT EXISTS queue (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      ticket_id TEXT NOT NULL UNIQUE,
      enqueued_ts INTEGER NOT NULL,
      attempts INTEGER NOT NULL DEFAULT 0
    );
    CREATE TABLE IF NOT EXISTS errors (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      ts INTEGER NOT NULL,
      kind TEXT NOT NULL,
      message TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_errors_ts ON errors(ts);
    -- Табель смен: ячейка (сотрудник, день). type='vacation' — отпуск (start/end NULL,
    -- для движка = не в смене, но месяц считается заполненным). "end" <= start — ночная,
    -- конец на следующий день. Даты — 'YYYY-MM-DD' по МСК.
    CREATE TABLE IF NOT EXISTS shifts (
      user_id TEXT NOT NULL,
      date    TEXT NOT NULL,
      type    TEXT NOT NULL DEFAULT 'shift',
      start   TEXT,
      "end"   TEXT,
      PRIMARY KEY (user_id, date)
    );
    -- Диапазонные выборки по датам (месяц, сегодня+вчера, ретенция) — PK начинается
    -- с user_id и по date не помогает.
    CREATE INDEX IF NOT EXISTS idx_shifts_date ON shifts(date);
    -- Pre-SLA алярмы: «клиент ждёт, SLA на ответ сгорит через warnSec». Таймер отдаёт
    -- правило диспетчера HDE, здесь только факт и дедлайн — фонового опроса нет.
    -- id, а не ticket_id PK: один тикет проходит несколько циклов «клиент написал →
    -- сотрудник ответил» за день, и история нужна счётчикам «Проблем».
    CREATE TABLE IF NOT EXISTS sla_alerts (
      id          INTEGER PRIMARY KEY AUTOINCREMENT,
      ticket_id   TEXT    NOT NULL,
      user_id     TEXT    NOT NULL,
      title       TEXT    NOT NULL DEFAULT '',
      fired_ts    INTEGER NOT NULL,
      deadline_ts INTEGER NOT NULL,
      cleared_ts  INTEGER
    );
    -- Дедуп по тикету и стоп-сигнал бьют по непогашенным — частичный индекс убирает SCAN
    -- (стоп-вебхук приходит на КАЖДЫЙ ответ сотрудника в отделе, это десятки раз в день).
    CREATE INDEX IF NOT EXISTS idx_sla_ticket_open ON sla_alerts(ticket_id) WHERE cleared_ts IS NULL;
    -- Догон при подключении агента: живые алярмы конкретного пользователя.
    CREATE INDEX IF NOT EXISTS idx_sla_user_deadline ON sla_alerts(user_id, deadline_ts) WHERE cleared_ts IS NULL;
    -- Ретенция и счётчики за сутки идут по fired_ts.
    CREATE INDEX IF NOT EXISTS idx_sla_fired ON sla_alerts(fired_ts);
    -- Ожидающие отсчёты pre-SLA: клиент ответил, срок ответа ещё не подошёл. Нужна
    -- потому, что правила «Минут от последнего …» в HDE проверяются пачками раз в
    -- 10–15 минут (замер 2026-09-11: срабатывания в 11:26, 11:40, 11:50, задержка сверх
    -- порога до 9,5 мин, у одной заявки предупреждение опоздало на 82 сек ПОСЛЕ сгорания).
    -- Событийное правило «клиент ответил» доставляет сигнал за секунду, а ждать нужный
    -- момент плагин умеет сам. PK по ticket_id: новый ответ клиента заменяет ожидание —
    -- отсчёт должен идти от ПОСЛЕДНЕГО сообщения, а не от первого.
    CREATE TABLE IF NOT EXISTS sla_pending (
      ticket_id   TEXT PRIMARY KEY,
      user_id     TEXT    NOT NULL,
      title       TEXT    NOT NULL DEFAULT '',
      department  TEXT    NOT NULL DEFAULT '',
      event_ts    INTEGER NOT NULL,
      deadline_ts INTEGER NOT NULL,
      fire_at     INTEGER NOT NULL
    );
    -- Восстановление после рестарта идёт по fire_at (ближайшие первыми).
    CREATE INDEX IF NOT EXISTS idx_sla_pending_fire ON sla_pending(fire_at);
    -- Кто что менял в панели. Инцидент 2026-09-24: раздачу выключили в 22:34 и включили
    -- в 10:38, а автора не знал никто — утром коллеги сочли плагин сломанным и
    -- «чинили» его значением по умолчанию у поля «ИИ», чем остановили раздачу второй
    -- раз. actor_id '' = изменение пришло не из панели (curl, ночной cron).
    CREATE TABLE IF NOT EXISTS settings_audit (
      id         INTEGER PRIMARY KEY AUTOINCREMENT,
      ts         INTEGER NOT NULL,
      actor_id   TEXT    NOT NULL DEFAULT '',
      actor_name TEXT    NOT NULL DEFAULT '',
      action     TEXT    NOT NULL,
      detail     TEXT    NOT NULL DEFAULT ''
    );
    CREATE INDEX IF NOT EXISTS idx_settings_audit_ts ON settings_audit(ts);
  `);
  migrateLabels(db);
  // Частичный индекс под кулдаун звонков: создаётся ПОСЛЕ миграции, иначе колонки
  // kind ещё нет. Покрывающий (ts, user_id) — lastCallMap идёт без SCAN.
  db.exec(`CREATE INDEX IF NOT EXISTS idx_assign_call_ts_user
    ON assignments(ts, user_id) WHERE result = 'assigned' AND kind = 'call';`);
  // «скип: выключено» больше не пишется (вебхуки при выключенном распределении
  // пропускаются молча) — накопленные записи вычищаем при старте.
  db.exec("DELETE FROM assignments WHERE result = 'skipped_disabled';");
  // Завершённые задачи старой схемы: она писала state='done' и строку не удаляла,
  // поэтому tasks росла вместе с потоком заявок (на проде — 1878 строк). Текущий
  // finishTask строку удаляет; мёртвый груз вычищаем один раз при открытии базы.
  // pending не трогаем — на них держится persist-first (recover после рестарта).
  db.exec("DELETE FROM tasks WHERE state = 'done';");
  // Глобальное расписание {days,start,end} заменено табелем смен (shifts) —
  // осиротевшую настройку вычищаем, чтобы не вводила в заблуждение при разборах БД.
  db.exec("DELETE FROM settings WHERE key = 'schedule';");
  return db;
}

export function getSetting(db, key, def) {
  const r = db.prepare("SELECT value FROM settings WHERE key = ?").get(key);
  return r ? r.value : def;
}
export function setSetting(db, key, value) {
  db.prepare("INSERT INTO settings(key, value) VALUES(?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(key, String(value));
}

// Списки кандидатов (exclude/pilot) — JSON-массив [{id, name}] в settings.
// Нет ключа или битый JSON → [] (панель и фильтры не должны падать из-за данных).
export function getListSetting(db, key) {
  const raw = getSetting(db, key, null);
  if (raw === null) return [];
  try {
    const v = JSON.parse(raw);
    return Array.isArray(v) ? v : [];
  } catch {
    return [];
  }
}

// Однократный посев из env-csv: только если ключа нет ВООБЩЕ.
// Пустой список — валидное состояние (админ всё удалил), пересеивать нельзя.
export function seedListSetting(db, key, csv) {
  if (getSetting(db, key, null) !== null) return;
  const items = String(csv || "").split(",").map((s) => s.trim()).filter(Boolean)
    .map((id) => ({ id, name: "" }));
  setSetting(db, key, JSON.stringify(items));
}

export function addTask(db, ticketId, ts, meta = {}) {
  return db.prepare("INSERT INTO tasks(ticket_id, received_ts, channel, kind, via) VALUES(?, ?, ?, ?, ?)")
    .run(ticketId, ts, meta.channel || "", meta.kind || "", meta.via || "").lastInsertRowid;
}
export function pendingTasks(db) {
  return db.prepare("SELECT * FROM tasks WHERE state = 'pending' ORDER BY id").all();
}
// Завершённая задача больше нигде не читается (журнал назначений — отдельно),
// поэтому удаляем строку, а не помечаем 'done': иначе tasks растёт без границ.
// Persist-first сохранён — незавершённые (pending) переживают рестарт (recover).
export function finishTask(db, id) {
  db.prepare("DELETE FROM tasks WHERE id = ?").run(id);
}

export function touchOperator(db, userId, name, ts) {
  db.prepare("INSERT INTO operators(user_id, name, last_assigned_ts) VALUES(?, ?, ?) ON CONFLICT(user_id) DO UPDATE SET name = excluded.name, last_assigned_ts = excluded.last_assigned_ts").run(String(userId), name || "", ts);
}
export function lastAssignedMap(db) {
  const m = {};
  for (const r of db.prepare("SELECT user_id, last_assigned_ts FROM operators").all()) m[r.user_id] = r.last_assigned_ts;
  return m;
}

export function logResult(db, { ticketId, userId = "", userName = "", algorithm = "", result, reason = "", channel = "", kind = "", via = "" }, ts) {
  db.prepare("INSERT INTO assignments(ticket_id, user_id, user_name, algorithm, result, reason, ts, channel, kind, via) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?)")
    .run(String(ticketId), String(userId), userName, algorithm, result, reason, ts, channel, kind, via);
}
export function recentResults(db, limit = 500) {
  return db.prepare("SELECT * FROM assignments ORDER BY id DESC LIMIT ?").all(limit);
}
// Дедуп смотрит только на реальные исходы (assigned/queued): скипы не «обработка» —
// повторный вебхук после скипа должен пройти заново.
export function handledRecently(db, ticketId, sinceTs) {
  return !!db.prepare("SELECT 1 FROM assignments WHERE ticket_id = ? AND ts >= ? AND result IN ('assigned', 'queued') LIMIT 1").get(String(ticketId), sinceTs);
}

// Вариант 3: число назначений (assigned) с ts >= sinceTs, по операторам.
// Только локальный SELECT — HDE не трогаем. Окно ≤ суток << ретенции (7 дней).
export function assignedCountsSince(db, sinceTs) {
  const m = {};
  for (const r of db.prepare(
    "SELECT user_id, COUNT(*) c FROM assignments WHERE result = 'assigned' AND ts >= ? GROUP BY user_id"
  ).all(sinceTs)) m[r.user_id] = r.c;
  return m;
}

// Сколько назначений сделано за окно и сколько из них доехало страховочным правилом
// диспетчера (via='fallback'). Единственный доступный индикатор здоровья внешнего
// ИИ-звена, которое ставит «Не ОК»: своих метрик и health у него нет, а учётка HDE
// общая с плагином, так что по аудиту заявки его тоже не отделить. Ноль страховки =
// обычный повод работает; растущая доля = «Не ОК» перестали проставлять, и заявки
// доходят только по времени. Локальный SELECT, 0 вызовов HDE.
export function viaCountsSince(db, sinceTs) {
  const r = db.prepare(
    "SELECT COUNT(*) total, SUM(CASE WHEN via = 'fallback' THEN 1 ELSE 0 END) fallback FROM assignments WHERE result = 'assigned' AND ts >= ?"
  ).get(sinceTs);
  return { total: Number(r.total) || 0, fallback: Number(r.fallback) || 0 };
}

// Число ЗВОНКОВ за окно по сотрудникам — для колонки «звонков» в панели.
export function callCountsSince(db, sinceTs) {
  const m = {};
  for (const r of db.prepare(
    "SELECT user_id, COUNT(*) c FROM assignments WHERE result = 'assigned' AND kind = 'call' AND ts >= ? GROUP BY user_id"
  ).all(sinceTs)) m[r.user_id] = r.c;
  return m;
}

// Когда сотрудник последний раз получал ЗВОНОК (для мягкого кулдауна на звонки).
// Только локальный SELECT — HDE не трогаем. Окно кулдауна (минуты) на порядки
// меньше ретенции журнала (7 дней), поэтому чистка ему не мешает.
export function lastCallMap(db, sinceTs) {
  const m = {};
  for (const r of db.prepare(
    "SELECT user_id, MAX(ts) t FROM assignments WHERE result = 'assigned' AND kind = 'call' AND ts >= ? GROUP BY user_id"
  ).all(sinceTs)) m[r.user_id] = r.t;
  return m;
}

// Сырые assigned-записи с ts >= sinceTs, по возрастанию ts. Для батча разбора очереди:
// один запрос на проход, дальше стареющие записи выкидываются локально (окно движется /
// полночь МСК), а успешные назначения дописываются — счётчик остаётся точным без O(Q) SELECT.
// Использует покрывающий частичный индекс idx_assign_assigned_ts_user (ts, user_id).
export function assignedSince(db, sinceTs) {
  return db.prepare(
    "SELECT user_id, ts FROM assignments WHERE result = 'assigned' AND ts >= ? ORDER BY ts"
  ).all(sinceTs);
}

// Догон уведомления адресату при первом коннекте SSE: assigned этому user_id за
// окно (по умолчанию 10 мин). Только локальный SELECT — HDE не трогаем.
// kind нужен догону, чтобы клиент показал «📞 Звонок», а не только «Тикет #N назначен».
export function assignedForUserSince(db, userId, sinceTs) {
  return db.prepare(
    "SELECT ticket_id, ts, kind FROM assignments WHERE result = 'assigned' AND user_id = ? AND ts >= ? ORDER BY ts"
  ).all(String(userId), sinceTs);
}

// — Pre-SLA алярмы: локальный SQLite, HDE не трогаем —

// Живой алярм по тикету: не погашен и выстрелил не раньше sinceTs. На нём стоит дедуп
// (повторный вебхук того же цикла ничего не публикует) — семантика повторного
// срабатывания события диспетчера живьём не проверена, и дедуп делает нас к ней
// нечувствительными.
export function slaAlertActive(db, ticketId, sinceTs) {
  return db.prepare(
    "SELECT * FROM sla_alerts WHERE ticket_id = ? AND cleared_ts IS NULL AND fired_ts >= ? ORDER BY id DESC LIMIT 1"
  ).get(String(ticketId), sinceTs);
}

export function slaAlertInsert(db, { ticketId, userId, title = "", firedTs, deadlineTs }) {
  const r = db.prepare(
    "INSERT INTO sla_alerts(ticket_id, user_id, title, fired_ts, deadline_ts) VALUES(?, ?, ?, ?, ?)"
  ).run(String(ticketId), String(userId), String(title).slice(0, 300), firedTs, deadlineTs);
  return Number(r.lastInsertRowid);
}

// Гасит все непогашенные алярмы тикета и отдаёт, кого уведомить о снятии. Пустой массив —
// штатный и самый частый случай: стоп-вебхук приходит на каждый ответ сотрудника, а
// алярм по этому тикету обычно не выстреливал.
// Ожидание отсчёта: клиент ответил, предупреждение надо показать в fire_at.
// UPSERT, а не INSERT: клиент мог написать ещё раз, и тогда прежний отсчёт неверен.
export function slaPendingUpsert(db, { ticketId, userId, title = "", department = "", eventTs, deadlineTs, fireAt }) {
  db.prepare(`INSERT INTO sla_pending(ticket_id, user_id, title, department, event_ts, deadline_ts, fire_at)
    VALUES(?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(ticket_id) DO UPDATE SET
      user_id = excluded.user_id, title = excluded.title, department = excluded.department,
      event_ts = excluded.event_ts, deadline_ts = excluded.deadline_ts, fire_at = excluded.fire_at`)
    .run(String(ticketId), String(userId), title, department, eventTs, deadlineTs, fireAt);
}

export function slaPendingGet(db, ticketId) {
  const r = db.prepare("SELECT * FROM sla_pending WHERE ticket_id = ?").get(String(ticketId));
  return r ? { ...r } : undefined;
}

// Снятие ожидания. Возвращает число удалённых: вызывающий по нему решает, был ли отсчёт.
export function slaPendingDelete(db, ticketId) {
  return db.prepare("DELETE FROM sla_pending WHERE ticket_id = ?").run(String(ticketId)).changes;
}

// Все ожидания для восстановления таймеров после рестарта (persist-first: таймер живёт
// в памяти процесса, а факт ожидания — в базе, иначе рестарт терял бы отсчёты).
export function slaPendingList(db) {
  return db.prepare("SELECT * FROM sla_pending ORDER BY fire_at").all().map((r) => ({ ...r }));
}

export function slaAlertClear(db, ticketId, ts) {
  const rows = db.prepare(
    "SELECT DISTINCT user_id FROM sla_alerts WHERE ticket_id = ? AND cleared_ts IS NULL"
  ).all(String(ticketId));
  if (!rows.length) return [];
  db.prepare("UPDATE sla_alerts SET cleared_ts = ? WHERE ticket_id = ? AND cleared_ts IS NULL")
    .run(ts, String(ticketId));
  return rows;
}

// Догон при подключении агента: НЕПОГАШЕННЫЕ алярмы, выстрелившие не раньше minFiredTs.
// Отдаётся при КАЖДОМ подключении, независимо от since — перезагрузил страницу, отсчёт
// должен появиться снова. Отбора по дедлайну тут нет и быть не должно: тост отсчёта висит,
// пока в тикете не ответят, и после нуля он не менее актуален — он и есть сигнал «SLA уже
// горит». Верхний предел ВОССТАНОВЛЕНИЯ задаёт вызывающий (SLA_STALE_SEC в app.js, точный
// отбор — по дедлайну, здесь только грубая граница по возрасту): без него алярм по заявке,
// которую закрыли или удалили, не ответив клиенту, воскресал бы при каждой перезагрузке
// вечно — стоп-вебхука по такой заявке уже не будет.
export function slaAlertsActiveForUser(db, userId, minFiredTs) {
  return db.prepare(
    "SELECT ticket_id, title, fired_ts, deadline_ts FROM sla_alerts WHERE user_id = ? AND cleared_ts IS NULL AND fired_ts >= ? ORDER BY deadline_ts"
  ).all(String(userId), minFiredTs);
}

export function slaCountsSince(db, sinceTs) {
  const r = db.prepare(
    "SELECT COUNT(*) AS fired, SUM(CASE WHEN cleared_ts IS NOT NULL THEN 1 ELSE 0 END) AS cleared FROM sla_alerts WHERE fired_ts >= ?"
  ).get(sinceTs);
  return { fired: Number(r.fired || 0), cleared: Number(r.cleared || 0) };
}

// — Табель смен (Вариант «график»): только локальный SQLite, HDE не трогаем —

export function getShiftsForDates(db, dates) {
  const q = dates.map(() => "?").join(",");
  return db.prepare(`SELECT user_id, date, type, start, "end" FROM shifts WHERE date IN (${q})`).all(...dates);
}

// Кто «ведёт график» в месяце: есть хоть одна ячейка → строгий режим (пустой день = выходной).
export function usersWithShiftsInMonth(db, month) {
  return new Set(
    db.prepare("SELECT DISTINCT user_id FROM shifts WHERE date >= ? || '-01' AND date <= ? || '-31'")
      .all(month, month).map((r) => r.user_id)
  );
}

export function getShiftsMonth(db, month) {
  return db.prepare(`SELECT user_id, date, type, start, "end" FROM shifts WHERE date >= ? || '-01' AND date <= ? || '-31' ORDER BY user_id, date`)
    .all(month, month);
}

// Bulk-замена месяца целиком (DELETE + INSERT в транзакции): панель шлёт весь табель
// одной кнопкой — частичных PATCH нет, два админа не размажут состояние.
export function replaceShiftsMonth(db, month, rows) {
  db.exec("BEGIN");
  try {
    db.prepare("DELETE FROM shifts WHERE date >= ? || '-01' AND date <= ? || '-31'").run(month, month);
    const ins = db.prepare(`INSERT INTO shifts(user_id, date, type, start, "end") VALUES(?, ?, ?, ?, ?)`);
    for (const r of rows) ins.run(String(r.userId), r.date, r.type, r.start ?? null, r.end ?? null);
    db.exec("COMMIT");
  } catch (e) {
    db.exec("ROLLBACK");
    throw e;
  }
}

// Известные операторы — приближение пула для проверки «есть сотрудники без графика»
// в окне распределения. sinceTs > 0 оставляет только тех, кто получал назначение не
// раньше этой метки: уволенный сотрудник выпадает из «известных» сам, без обращения
// к справочнику HDE (звать его из этого места нельзя — инвариант «0 вызовов HDE»).
export function operatorIds(db, sinceTs = 0) {
  return db.prepare("SELECT user_id FROM operators WHERE last_assigned_ts >= ?").all(sinceTs).map((r) => r.user_id);
}

// Операторы с именами — для сводки раздачи (имя появляется после первого назначения
// через touchOperator; до того сводка покажет голый id).
export function operatorsList(db) {
  // .map(...) — node:sqlite возвращает строки с null-прототипом (не проходят
  // assert.deepEqual/strict); плоские объекты нужны и для сравнения в тестах.
  return db.prepare("SELECT user_id, name FROM operators").all().map((r) => ({ user_id: r.user_id, name: r.name }));
}

export function queuePush(db, ticketId, ts, meta = {}) {
  db.prepare("INSERT OR IGNORE INTO queue(ticket_id, enqueued_ts, channel, kind, via) VALUES(?, ?, ?, ?, ?)")
    .run(String(ticketId), ts, meta.channel || "", meta.kind || "", meta.via || "");
}
export function queueList(db) {
  return db.prepare("SELECT * FROM queue ORDER BY id").all();
}
export function queueRemove(db, ticketId) {
  db.prepare("DELETE FROM queue WHERE ticket_id = ?").run(String(ticketId));
}
export function queueInc(db, ticketId) {
  db.prepare("UPDATE queue SET attempts = attempts + 1 WHERE ticket_id = ?").run(String(ticketId));
}
export function inQueue(db, ticketId) {
  return !!db.prepare("SELECT 1 FROM queue WHERE ticket_id = ?").get(String(ticketId));
}
// Проверка «очередь непуста» без загрузки всех строк (scheduleQueue вызывается часто).
export function queueHasAny(db) {
  return !!db.prepare("SELECT 1 FROM queue LIMIT 1").get();
}

export function logError(db, kind, message, ts) {
  db.prepare("INSERT INTO errors(ts, kind, message) VALUES(?, ?, ?)").run(ts, kind, String(message).slice(0, 500));
}
export function recentErrors(db, limit = 10) {
  return db.prepare("SELECT * FROM errors ORDER BY id DESC LIMIT ?").all(limit);
}

// Для ошибок КОНФИГУРАЦИИ (кривая метка в правиле диспетчера, противоречие в списках
// каналов): они повторяются на каждом вебхуке, весь день, одним и тем же текстом.
// Панель показывает только recentErrors(db, 10) — без троттла одно сообщение занимает
// все десять слотов и вытесняет оттуда всё остальное, то есть та самая диагностика,
// ради которой запись и делается, слепнет. Дедуп по (kind, message) в окне: локальный
// SELECT по idx_errors_ts, без таймеров и без состояния в памяти (переживает рестарт).
// Сообщение сравниваем ПОСЛЕ обрезки до 500 — иначе длинный текст всегда «новый».
// Для рантайм-ошибок (HDE недоступен, сбой очереди) троттл не нужен: там важен каждый случай.
export function logErrorThrottled(db, kind, message, ts, windowSec = 3600) {
  const msg = String(message).slice(0, 500);
  const dup = db.prepare("SELECT 1 FROM errors WHERE kind = ? AND message = ? AND ts >= ? LIMIT 1")
    .get(kind, msg, ts - windowSec);
  if (dup) return false;
  logError(db, kind, msg, ts);
  return true;
}

// Ретенция: чистим журнал и ошибки старше окна. Локальный DELETE, HDE не трогаем.
// Дедуп (handledRecently, окно dedupSec=600с) смотрит записи максимум за 10 мин —
// 7 дней >> 10 мин, поэтому чистка никогда не удаляет записи, релевантные дедупу.
export function logAudit(db, { actorId = "", actorName = "", action, detail = "" }, ts) {
  db.prepare("INSERT INTO settings_audit(ts, actor_id, actor_name, action, detail) VALUES(?, ?, ?, ?, ?)")
    .run(ts, String(actorId), actorName || "", action, detail);
}
export function recentAudit(db, limit = 200) {
  return db.prepare("SELECT * FROM settings_audit ORDER BY id DESC LIMIT ?").all(limit);
}

// Имя сотрудника из того, что уже лежит в базе: получавшие заявки (operators) и
// сохранённые списки настроек. 0 вызовов HDE — журнал изменений не должен тратить
// общий лимит инсталляции. Не нашли → '' (панель подставит имя из справочника).
export function knownUserName(db, userId) {
  const id = String(userId || "");
  if (!id) return "";
  const op = db.prepare("SELECT name FROM operators WHERE user_id = ?").get(id);
  if (op && op.name) return op.name;
  for (const key of ["exclude_users", "pilot_users", "channel_tg_only", "channel_other_only"]) {
    const u = getListSetting(db, key).find((x) => String(x.id) === id && x.name);
    if (u) return u.name;
  }
  return "";
}

// auditBeforeTs — свой порог (90 суток у движка): 7-дневная ретенция журнала стёрла бы
// ответ на «кто выключил раздачу» раньше, чем про это вообще спросят.
export function pruneOld(db, olderThanTs, shiftsBeforeDate, auditBeforeTs = 0) {
  const assignments = db.prepare("DELETE FROM assignments WHERE ts < ?").run(olderThanTs).changes;
  const errors = db.prepare("DELETE FROM errors WHERE ts < ?").run(olderThanTs).changes;
  // Смены чистим по границе месяца, НЕ по retentionSec: 7-дневная ретенция стёрла бы
  // начало текущего месяца и сломала признак «есть график в месяце» (строгий режим).
  const shifts = shiftsBeforeDate
    ? db.prepare("DELETE FROM shifts WHERE date < ?").run(shiftsBeforeDate).changes
    : 0;
  // Алярмы pre-SLA: та же 7-дневная ретенция, что у журнала. По fired_ts, а не по
  // deadline_ts — второй у просроченного всегда в прошлом, и разницы нет, но fired_ts
  // покрыт индексом и совпадает по смыслу с ts остальных таблиц.
  const slaAlerts = db.prepare("DELETE FROM sla_alerts WHERE fired_ts < ?").run(olderThanTs).changes;
  // Брошенные ожидания: заявку удалили или закрыли, а стоп-сигнал не пришёл. Чистим по
  // event_ts той же ретенцией — таймер у них давно отработал, строка только занимает место.
  const slaPending = db.prepare("DELETE FROM sla_pending WHERE event_ts < ?").run(olderThanTs).changes;
  const audit = auditBeforeTs ? db.prepare("DELETE FROM settings_audit WHERE ts < ?").run(auditBeforeTs).changes : 0;
  return { assignments, errors, shifts, slaAlerts, slaPending, audit };
}
