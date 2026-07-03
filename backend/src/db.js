import { DatabaseSync } from "node:sqlite";

export function openDb(path) {
  const db = new DatabaseSync(path);
  if (path !== ":memory:") db.exec("PRAGMA journal_mode = WAL;");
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
  `);
  return db;
}

export function getSetting(db, key, def) {
  const r = db.prepare("SELECT value FROM settings WHERE key = ?").get(key);
  return r ? r.value : def;
}
export function setSetting(db, key, value) {
  db.prepare("INSERT INTO settings(key, value) VALUES(?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(key, String(value));
}

export function addTask(db, ticketId, ts) {
  return db.prepare("INSERT INTO tasks(ticket_id, received_ts) VALUES(?, ?)").run(ticketId, ts).lastInsertRowid;
}
export function pendingTasks(db) {
  return db.prepare("SELECT * FROM tasks WHERE state = 'pending' ORDER BY id").all();
}
export function finishTask(db, id) {
  db.prepare("UPDATE tasks SET state = 'done' WHERE id = ?").run(id);
}

export function touchOperator(db, userId, name, ts) {
  db.prepare("INSERT INTO operators(user_id, name, last_assigned_ts) VALUES(?, ?, ?) ON CONFLICT(user_id) DO UPDATE SET name = excluded.name, last_assigned_ts = excluded.last_assigned_ts").run(String(userId), name || "", ts);
}
export function lastAssignedMap(db) {
  const m = {};
  for (const r of db.prepare("SELECT user_id, last_assigned_ts FROM operators").all()) m[r.user_id] = r.last_assigned_ts;
  return m;
}

export function logResult(db, { ticketId, userId = "", userName = "", algorithm = "", result, reason = "" }, ts) {
  db.prepare("INSERT INTO assignments(ticket_id, user_id, user_name, algorithm, result, reason, ts) VALUES(?, ?, ?, ?, ?, ?, ?)")
    .run(String(ticketId), String(userId), userName, algorithm, result, reason, ts);
}
export function recentResults(db, limit = 50) {
  return db.prepare("SELECT * FROM assignments ORDER BY id DESC LIMIT ?").all(limit);
}
// Дедуп смотрит только на реальные исходы (assigned/queued): скипы не «обработка» —
// повторный вебхук после skipped_disabled должен пройти заново.
export function handledRecently(db, ticketId, sinceTs) {
  return !!db.prepare("SELECT 1 FROM assignments WHERE ticket_id = ? AND ts >= ? AND result IN ('assigned', 'queued') LIMIT 1").get(String(ticketId), sinceTs);
}

export function queuePush(db, ticketId, ts) {
  db.prepare("INSERT OR IGNORE INTO queue(ticket_id, enqueued_ts) VALUES(?, ?)").run(String(ticketId), ts);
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

export function logError(db, kind, message, ts) {
  db.prepare("INSERT INTO errors(ts, kind, message) VALUES(?, ?, ?)").run(ts, kind, String(message).slice(0, 500));
}
export function recentErrors(db, limit = 10) {
  return db.prepare("SELECT * FROM errors ORDER BY id DESC LIMIT ?").all(limit);
}
