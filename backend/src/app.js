import express from "express";
import cors from "cors";
import {
  getSetting, setSetting, getListSetting, queueList, recentResults, recentErrors,
} from "./db.js";
import { createStats, classifyRequest, renderStatsHtml } from "./stats.js";
import { parseSchedule, withinSchedule } from "./schedule.js";

// Список кандидатов из панели: массив {id, name}. id — строка цифр (как ticket_id),
// name обрезается до 100 симв. null = невалидный ввод, вызывающий отвечает 400.
// Принимает и JSON-строку: прокси HDE form-урлкодирует тело, а пустой массив
// в form-encoding исчезает — панель шлёт списки строкой, чтобы очистка доезжала.
function normalizeUserList(v) {
  if (typeof v === "string") {
    try { v = JSON.parse(v); } catch { return null; }
  }
  if (!Array.isArray(v)) return null;
  const out = [];
  for (const item of v) {
    if (!item || typeof item !== "object") return null;
    const id = String(item.id ?? "").trim();
    if (!/^\d{1,20}$/.test(id)) return null;
    out.push({ id, name: String(item.name ?? "").slice(0, 100) });
  }
  return out;
}

// Расписание из панели: объект или JSON-строка (form-encoding прокси HDE).
// null = невалидно, вызывающий отвечает 400. Формат зеркалит parseSchedule
// (schedule.js), но строже: дубли дней отклоняются, enabled нормализуется
// (прокси доставляет строки, а "false" в JS truthy — как с тумблером).
function normalizeSchedule(v) {
  if (typeof v === "string") {
    try { v = JSON.parse(v); } catch { return null; }
  }
  if (!v || typeof v !== "object" || Array.isArray(v)) return null;
  const enabled = v.enabled === true || v.enabled === "true" || v.enabled === "1";
  const days = Array.isArray(v.days) ? v.days.map(Number) : [];
  if (!days.length || days.some((d) => !Number.isInteger(d) || d < 1 || d > 7)
    || new Set(days).size !== days.length) return null;
  const hhmm = /^([01]\d|2[0-3]):[0-5]\d$/;
  const start = String(v.start ?? ""), end = String(v.end ?? "");
  if (!hhmm.test(start) || !hhmm.test(end) || start >= end) return null;
  const tz = String(v.tz ?? "");
  try { new Intl.DateTimeFormat("ru", { timeZone: tz }); } catch { return null; }
  return { enabled, tz, days: days.slice().sort((a, b) => a - b), start, end };
}

export function createApp({ db, engine, hde, secret, hdeOrigin, now = () => Math.floor(Date.now() / 1000), stats = createStats() }) {
  const app = express();

  app.use(cors({
    origin: hdeOrigin,
    allowedHeaders: ["Content-Type", "X-Plugin-Secret"],
    methods: ["GET", "POST", "PATCH", "OPTIONS"],
  }));

  app.use((req, res, next) => {
    if (req.method !== "OPTIONS" && req.path !== "/stats") stats.record(classifyRequest(req.method, req.path));
    next();
  });

  // Health без авторизации — для внешнего uptime-мониторинга.
  app.get("/health", (req, res) => {
    try {
      db.prepare("SELECT 1").get();
      res.json({ ok: true, now: now() });
    } catch {
      res.status(500).json({ ok: false });
    }
  });

  app.get("/stats", (req, res) => {
    const ok = (req.query.key || "") === secret || req.get("X-Plugin-Secret") === secret;
    if (!ok) return res.status(401).json({ error: "unauthorized" });
    const snap = stats.snapshot();
    const hdeSnap = hde.snapshot();
    if (req.query.format === "json") return res.json({ now: now(), stats: snap, hde: hdeSnap });
    res.type("html").send(renderStatsHtml(snap, hdeSnap));
  });

  app.use(express.json());
  app.use(express.urlencoded({ extended: true })); // HDE-вебхук может слать form-urlencoded

  // Сохранённое расписание как есть (включая enabled:false) — панели нужен
  // конфиг для формы даже у выключенного расписания; parseSchedule здесь не
  // годится (он отбрасывает выключенное/битое в null для движка).
  function storedSchedule() {
    try {
      const v = JSON.parse(getSetting(db, "schedule", "null"));
      return v && typeof v === "object" && !Array.isArray(v) ? v : null;
    } catch { return null; }
  }

  // Вебхук эскалации. До auth-middleware: HDE-вебхук свой заголовок не шлёт → секрет в key.
  // Persist-first: engine.submit пишет задачу в SQLite синхронно, 200 уходит после записи.
  // Внешний URL остаётся /assign/webhook — nginx срезает префикс /assign/, внутренний путь /webhook.
  app.post("/webhook", (req, res) => {
    const b = req.body || {};
    if ((req.query.key || b.key) !== secret) return res.status(401).json({ error: "unauthorized" });
    const ticketId = String(b.ticket_id || b.ticketId || b.id || req.query.ticket_id || "").trim();
    if (!ticketId) return res.status(400).json({ error: "ticket_id required" });
    if (!/^\d{1,20}$/.test(ticketId)) return res.status(400).json({ error: "invalid ticket_id" }); // id тикета HDE — число; шальные строки не пускаем в БД/URL
    engine.submit(ticketId);
    res.json({ now: now(), ok: true });
  });

  app.use((req, res, next) => {
    if (req.get("X-Plugin-Secret") !== secret) return res.status(401).json({ error: "unauthorized" });
    next();
  });

  function settingsPayload() {
    return {
      algorithm: getSetting(db, "algorithm", "round_robin"),
      enabled: getSetting(db, "enabled", "1") === "1",
      exclude_users: getListSetting(db, "exclude_users"),
      pilot_users: getListSetting(db, "pilot_users"),
      max_in_work: Number(getSetting(db, "max_in_work", "0")),
      fair_max_in_work: Number(getSetting(db, "fair_max_in_work", "10")),
      fair_cooldown_sec: Number(getSetting(db, "fair_cooldown_sec", "120")),
      fair_window_sec: Number(getSetting(db, "fair_window_sec", "0")),
      department_ids: getListSetting(db, "department_ids"),
      schedule: storedSchedule(),
    };
  }

  // Подтяжка имён в сохранённый список из свежего справочника (посев из env — без
  // имён, а отдельный вызов HDE ради имён жёг бы бюджет). Кого в справочнике нет
  // (уволен/удалён) — имя не трогаем.
  function backfillNames(key, items) {
    const nameById = new Map(items.map((u) => [u.id, u.name]));
    const list = getListSetting(db, key);
    let changed = false;
    for (const u of list) {
      const name = nameById.get(u.id);
      if (name && name !== u.name) { u.name = name; changed = true; }
    }
    if (changed) setSetting(db, key, JSON.stringify(list));
  }

  app.get("/panel/state", (req, res) => {
    const hdeSnap = hde.snapshot();
    const queue = queueList(db);
    const journal = recentResults(db, 500);
    const failed = journal.filter((r) => r.result === "failed");
    // Бейдж агрегирует здоровье: error > warn > ok.
    let badge = "ok";
    if (queue.length || hdeSnap.cooldownUntil > now() || hdeSnap.dayCount >= hdeSnap.budget.perDay * 0.9) badge = "warn";
    if (failed.length || (hdeSnap.lastError && hdeSnap.lastError.ts > now() - 3600)) badge = "error";
    res.json({
      now: now(),
      badge,
      withinSchedule: withinSchedule(parseSchedule(getSetting(db, "schedule", null)), now()),
      settings: settingsPayload(),
      problems: {
        failed,
        lastError: hdeSnap.lastError,
        recentErrors: recentErrors(db, 10),
        budget: { minuteWindow: hdeSnap.minuteWindow, dayCount: hdeSnap.dayCount, ...hdeSnap.budget },
        cooldownUntil: hdeSnap.cooldownUntil,
        lastOkTs: hdeSnap.lastOkTs,
        oldestQueuedTs: queue.length ? queue[0].enqueued_ts : null,
        queueIntervalMs: engine.queueIntervalMs(),
      },
      queue,
      journal,
    });
  });

  // Диагностика: отражает запрос, как его видит бекенд (заголовки, тело, query).
  // Нужен спайкам «что реально доставляет прокси HDE.request» и разборам инцидентов.
  // Секрет и cookie замазываются — ответ отображается на экране в админке HDE.
  app.all("/panel/echo", (req, res) => {
    const headers = { ...req.headers };
    for (const h of ["x-plugin-secret", "cookie", "authorization"]) {
      if (headers[h] !== undefined) headers[h] = "[redacted]";
    }
    res.json({ now: now(), method: req.method, query: req.query, headers, body: req.body });
  });

  // Полный список сотрудников для выбора в панели. Вызов HDE происходит ТОЛЬКО
  // здесь, по явному клику в панели — фонового опроса нет (инвариант проекта).
  app.get("/panel/staff", async (req, res) => {
    try {
      const staff = await hde.listAllStaff();
      backfillNames("exclude_users", staff);
      backfillNames("pilot_users", staff);
      res.json({ now: now(), staff });
    } catch (e) {
      if (e.code === "budget" || e.code === "cooldown") return res.status(503).json({ error: "budget" });
      res.status(502).json({ error: String((e && e.message) || e) });
    }
  });

  // Справочник департаментов для управления пулом. Вызов HDE только по клику.
  app.get("/panel/departments", async (req, res) => {
    try {
      const departments = await hde.listDepartments();
      backfillNames("department_ids", departments);
      res.json({ now: now(), departments });
    } catch (e) {
      if (e.code === "budget" || e.code === "cooldown") return res.status(503).json({ error: "budget" });
      res.status(502).json({ error: String((e && e.message) || e) });
    }
  });

  // Снимок нагрузки для бейджей «N в работе» в панели. Вызов HDE происходит ТОЛЬКО
  // здесь, по явному действию в панели (кнопка / выбор Варианта 2) — фонового опроса нет.
  app.get("/panel/load", async (req, res) => {
    try {
      const { counts, statusesUsed } = await hde.countInWorkDetailed();
      res.json({ now: now(), counts, statusesUsed });
    } catch (e) {
      if (e.code === "budget" || e.code === "cooldown") return res.status(503).json({ error: "budget" });
      res.status(502).json({ error: String((e && e.message) || e) });
    }
  });

  app.patch("/panel/settings", (req, res) => {
    const { algorithm, enabled } = req.body || {};
    if (algorithm !== undefined
      && algorithm !== "round_robin" && algorithm !== "least_loaded" && algorithm !== "fair_daily") {
      return res.status(400).json({ error: "invalid algorithm" });
    }
    // Валидируем ВСЁ до первой записи: частичная запись при мусоре в одном из
    // ключей оставила бы настройки в неожиданном состоянии.
    const lists = {};
    for (const key of ["exclude_users", "pilot_users", "department_ids"]) {
      if (req.body && req.body[key] !== undefined) {
        const norm = normalizeUserList(req.body[key]);
        // Пустой пул департаментов запрещён: молча остановил бы распределение.
        if (norm === null || (key === "department_ids" && !norm.length)) {
          return res.status(400).json({ error: `invalid ${key}` });
        }
        lists[key] = norm;
      }
    }
    // Лимит «в работе»: целое 0..999, 0 = выключен. Прокси HDE доставляет строки.
    let maxInWork;
    if (req.body && req.body.max_in_work !== undefined) {
      const n = Number(req.body.max_in_work);
      if (!Number.isInteger(n) || n < 0 || n > 999) return res.status(400).json({ error: "invalid max_in_work" });
      maxInWork = n;
    }
    // Настройки Варианта 3: целые в своих диапазонах, 0 = выкл. Прокси HDE шлёт строки.
    // Валидируем до первой записи (как остальные ключи).
    const fair = {};
    for (const [key, max] of [["fair_max_in_work", 1000], ["fair_cooldown_sec", 86400], ["fair_window_sec", 604800]]) {
      if (req.body && req.body[key] !== undefined) {
        const n = Number(req.body[key]);
        if (!Number.isInteger(n) || n < 0 || n > max) return res.status(400).json({ error: `invalid ${key}` });
        fair[key] = n;
      }
    }
    // Расписание: валидируется целиком до записи, как остальные ключи.
    let schedule;
    if (req.body && req.body.schedule !== undefined) {
      schedule = normalizeSchedule(req.body.schedule);
      if (schedule === null) return res.status(400).json({ error: "invalid schedule" });
    }
    if (algorithm !== undefined) setSetting(db, "algorithm", algorithm);
    // Прокси HDE.request может доставить тело form-urlencoded → enabled приходит строкой,
    // а "false"/"0" в JS truthy — без нормализации выключение молча включало бы обратно.
    if (enabled !== undefined) {
      const on = enabled === true || enabled === "1" || enabled === "true";
      setSetting(db, "enabled", on ? "1" : "0");
    }
    for (const [key, value] of Object.entries(lists)) setSetting(db, key, JSON.stringify(value));
    if (maxInWork !== undefined) setSetting(db, "max_in_work", String(maxInWork));
    for (const [key, value] of Object.entries(fair)) setSetting(db, key, String(value));
    if (schedule !== undefined) setSetting(db, "schedule", JSON.stringify(schedule));
    res.json({ now: now(), ok: true, settings: settingsPayload() });
  });

  return app;
}
