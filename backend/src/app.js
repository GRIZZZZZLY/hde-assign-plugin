import express from "express";
import cors from "cors";
import {
  getSetting, setSetting, getListSetting, queueList, recentResults, recentErrors,
  getShiftsMonth, replaceShiftsMonth, assignedForUserSince, logErrorThrottled,
} from "./db.js";
import { createStats, classifyRequest, renderStatsHtml } from "./stats.js";
import { SHEET_ID_RE } from "./sheets.js";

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

// Табель месяца из панели: массив ячеек или JSON-строка (form-encoding прокси HDE).
// null = невалидно (400). Формат зеркалит мягкий usableShift (schedule.js), но строже:
// дубли (userId, date) и даты вне месяца отклоняются целиком — bulk-замена не должна
// записывать полумесяц.
const SHIFT_HHMM = /^([01]\d|2[0-3]):[0-5]\d$/;
const SHIFT_DATE = /^\d{4}-\d{2}-(0[1-9]|[12]\d|3[01])$/;
function normalizeShifts(v, month) {
  if (typeof v === "string") {
    try { v = JSON.parse(v); } catch { return null; }
  }
  if (!Array.isArray(v)) return null;
  const seen = new Set();
  const out = [];
  for (const item of v) {
    if (!item || typeof item !== "object") return null;
    const userId = String(item.userId ?? "").trim();
    const date = String(item.date ?? "");
    const type = item.type === undefined || item.type === "shift" ? "shift"
      : item.type === "vacation" ? "vacation" : null;
    if (!/^\d{1,20}$/.test(userId) || !SHIFT_DATE.test(date) || !date.startsWith(month + "-") || type === null) return null;
    const key = userId + "|" + date;
    if (seen.has(key)) return null;
    seen.add(key);
    if (type === "shift") {
      const start = String(item.start ?? ""), end = String(item.end ?? "");
      if (!SHIFT_HHMM.test(start) || !SHIFT_HHMM.test(end)) return null; // end <= start валидно: ночная
      out.push({ userId, date, type, start, end });
    } else {
      out.push({ userId, date, type, start: null, end: null });
    }
  }
  return out;
}

// Метки вебхука. Кривая метка не должна стоить заявки (спека §4): любая метка,
// которую мы не узнали, отбрасывается — заявка идёт дальше без неё. Оба случая
// пишем в errors, чтобы опечатка в правиле диспетчера была видна в «Проблемах».
// Незнакомый kind нельзя подменять на "chat": непустой kind = кнопочный повод, и в
// дефолтном режиме not_ok_all движок отбросил бы такой вебхук молча — опечатка в
// правиле «Не ОК» (или будущее значение вроде "voice") стоила бы заявки. Пустой kind
// безопасен в обоих режимах: в tg_button вебхук без kind тоже принимается, теряется
// только значок типа в тосте.
const CHANNEL_RE = /^[a-z0-9_-]{1,16}$/;
function normalizeLabels(db, body, ts) {
  const rawChannel = String(body.channel ?? "").trim();
  const rawKind = String(body.kind ?? "").trim();
  let channel = "";
  if (rawChannel) {
    if (CHANNEL_RE.test(rawChannel)) channel = rawChannel;
    else logErrorThrottled(db, "webhook", `невалидная метка channel: ${rawChannel.slice(0, 40)}`, ts);
  }
  let kind = "";
  if (rawKind) {
    if (rawKind === "chat" || rawKind === "call") kind = rawKind;
    else logErrorThrottled(db, "webhook", `неизвестная метка kind: ${rawKind.slice(0, 40)}`, ts);
  }
  return { channel, kind };
}

// Маппинг «имя из шапки листа → HDE userId»: объект строк. Принимает и JSON-строку —
// прокси HDE.request form-урлкодирует тело и ломает вложенные структуры (как списки
// кандидатов выше). null = невалидно (400).
const SHEET_HOURS_RE = /^([01]\d|2[0-3]):[0-5]\d\s*-\s*([01]\d|2[0-3]):[0-5]\d$/;
function normalizeNameMap(v) {
  if (typeof v === "string") {
    try { v = JSON.parse(v); } catch { return null; }
  }
  if (!v || typeof v !== "object" || Array.isArray(v)) return null;
  const out = {};
  for (const [rawName, rawId] of Object.entries(v)) {
    const name = String(rawName).replace(/\s+/g, " ").trim();
    const id = String(rawId ?? "").trim();
    if (!name || name.length > 100 || !/^\d{1,20}$/.test(id)) return null;
    out[name] = id;
  }
  return out;
}

export function createApp({ db, engine, hde, secret, notifySecret, notifier, hdeOrigin, now = () => Math.floor(Date.now() / 1000), stats = createStats() }) {
  const app = express();

  app.use(cors({
    origin: hdeOrigin,
    allowedHeaders: ["Content-Type", "X-Plugin-Secret"],
    methods: ["GET", "POST", "PATCH", "PUT", "OPTIONS"],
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

  // Вебхук эскалации. До auth-middleware: HDE-вебхук свой заголовок не шлёт → секрет в key.
  // Persist-first: engine.submit пишет задачу в SQLite синхронно, 200 уходит после записи.
  // Внешний URL остаётся /assign/webhook — nginx срезает префикс /assign/, внутренний путь /webhook.
  app.post("/webhook", (req, res) => {
    const b = req.body || {};
    if ((req.query.key || b.key) !== secret) return res.status(401).json({ error: "unauthorized" });
    const ticketId = String(b.ticket_id || b.ticketId || b.id || req.query.ticket_id || "").trim();
    if (!ticketId) return res.status(400).json({ error: "ticket_id required" });
    if (!/^\d{1,20}$/.test(ticketId)) return res.status(400).json({ error: "invalid ticket_id" }); // id тикета HDE — число; шальные строки не пускаем в БД/URL
    engine.submit(ticketId, normalizeLabels(db, b, now()));
    res.json({ now: now(), ok: true });
  });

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
    // Буфер устарел (рестарт обнулил seq в notify.js): lastEventId клиента больше
    // текущего максимального id notifier'а → replay из буфера ничего не даст
    // (буфер пуст, seq снова с 0) — догоняем из журнала, как при первом коннекте.
    const bufferStale = lastEventId > notifier.currentId();
    if (!lastEventId || bufferStale) {
      for (const r of assignedForUserSince(db, userId, now() - NOTIFY_CATCHUP_SEC)) {
        // kind — из журнала (уже был на момент назначения), title тут не восстанавливаем
        // (второй getTicket ради дозвона нарушил бы инвариант «0 вызовов HDE»).
        res.write(`data: ${JSON.stringify({ ticketId: r.ticket_id, userId, title: "", kind: r.kind || "", ts: r.ts })}\n\n`);
      }
    }
    const unsubscribe = notifier.subscribe(res, userId, lastEventId);
    if (!unsubscribe) { res.end(); return; } // cap подписчиков исчерпан
    req.on("close", unsubscribe);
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
      trigger_mode: getSetting(db, "trigger_mode", "not_ok_all"),
      call_cooldown_sec: Number(getSetting(db, "call_cooldown_sec", "600")),
      channel_tg_only: getListSetting(db, "channel_tg_only"),
      channel_other_only: getListSetting(db, "channel_other_only"),
      sheet_id: getSetting(db, "sheet_id", ""),
      sheet_name_map: normalizeNameMap(getSetting(db, "sheet_name_map", "{}")) || {},
      sheet_tab_pattern: getSetting(db, "sheet_tab_pattern", "Расписание {month} {year}"),
      sheet_internship_hours: getSetting(db, "sheet_internship_hours", "09:00-18:00"),
      sheet_sync_enabled: getSetting(db, "sheet_sync_enabled", "1") === "1",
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
      withinSchedule: engine.inWindow(),
      distribution: engine.distributionSummary(),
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
        droppedButtonHooks: engine.droppedButtonHooks(),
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
      const excludedIds = new Set(getListSetting(db, "exclude_users").map((u) => u.id));
      const staffOut = staff.map((u) => ({ ...u, excluded: excludedIds.has(String(u.id)) }));
      res.json({ now: now(), staff: staffOut });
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
    const { trigger_mode: triggerMode } = req.body || {};
    if (triggerMode !== undefined && triggerMode !== "not_ok_all" && triggerMode !== "tg_button") {
      return res.status(400).json({ error: "invalid trigger_mode" });
    }
    // Валидируем ВСЁ до первой записи: частичная запись при мусоре в одном из
    // ключей оставила бы настройки в неожиданном состоянии.
    const lists = {};
    for (const key of ["exclude_users", "pilot_users", "department_ids", "channel_tg_only", "channel_other_only"]) {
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
    // Целочисленные настройки с диапазоном: 0 = выкл. Прокси HDE шлёт строки.
    // Валидируем до первой записи (как остальные ключи). Имя нейтральное, а не
    // fair: call_cooldown_sec к Варианту 3 отношения не имеет — это пауза звонков.
    const numeric = {};
    for (const [key, max] of [["fair_max_in_work", 1000], ["fair_cooldown_sec", 86400], ["fair_window_sec", 604800], ["call_cooldown_sec", 86400]]) {
      if (req.body && req.body[key] !== undefined) {
        const n = Number(req.body[key]);
        if (!Number.isInteger(n) || n < 0 || n > max) return res.status(400).json({ error: `invalid ${key}` });
        numeric[key] = n;
      }
    }
    // Настройки импорта из Google-таблицы. Валидация до первой записи, как и остальные.
    const sheetStrings = {};
    if (req.body && req.body.sheet_id !== undefined) {
      const v = String(req.body.sheet_id).trim();
      // Только id, не ссылка: URL снаружи не принимается принципиально (SSRF).
      if (v && !SHEET_ID_RE.test(v)) return res.status(400).json({ error: "invalid sheet_id" });
      sheetStrings.sheet_id = v;
    }
    if (req.body && req.body.sheet_tab_pattern !== undefined) {
      const v = String(req.body.sheet_tab_pattern).trim();
      if (!v || v.length > 80 || !v.includes("{month}") || !v.includes("{year}")) {
        return res.status(400).json({ error: "invalid sheet_tab_pattern" });
      }
      sheetStrings.sheet_tab_pattern = v;
    }
    if (req.body && req.body.sheet_internship_hours !== undefined) {
      const v = String(req.body.sheet_internship_hours).trim();
      if (!SHEET_HOURS_RE.test(v)) return res.status(400).json({ error: "invalid sheet_internship_hours" });
      sheetStrings.sheet_internship_hours = v;
    }
    if (req.body && req.body.sheet_name_map !== undefined) {
      const map = normalizeNameMap(req.body.sheet_name_map);
      if (map === null) return res.status(400).json({ error: "invalid sheet_name_map" });
      sheetStrings.sheet_name_map = JSON.stringify(map);
    }
    let sheetSync;
    if (req.body && req.body.sheet_sync_enabled !== undefined) {
      const v = req.body.sheet_sync_enabled;
      sheetSync = (v === true || v === "1" || v === "true") ? "1" : "0";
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
    for (const [key, value] of Object.entries(numeric)) setSetting(db, key, String(value));
    if (triggerMode !== undefined) setSetting(db, "trigger_mode", triggerMode);
    for (const [key, value] of Object.entries(sheetStrings)) setSetting(db, key, value);
    if (sheetSync !== undefined) setSetting(db, "sheet_sync_enabled", sheetSync);
    res.json({ now: now(), ok: true, settings: settingsPayload() });
  });

  // Табель смен. Только локальный SQLite — HDE не участвует.
  const MONTH_RE = /^\d{4}-(0[1-9]|1[0-2])$/;
  app.get("/panel/schedule", (req, res) => {
    const month = String(req.query.month || "");
    if (!MONTH_RE.test(month)) return res.status(400).json({ error: "invalid month" });
    const shifts = getShiftsMonth(db, month)
      .map((r) => ({ userId: r.user_id, date: r.date, type: r.type, start: r.start, end: r.end }));
    res.json({ now: now(), month, shifts });
  });

  // Полная замена месяца одной кнопкой «Сохранить» (транзакция в db.js).
  // POST-алиас: прокси HDE.request живьём проверен только на GET/POST/PATCH —
  // панель шлёт POST, PUT оставлен для curl/интеграций.
  const saveSchedule = (req, res) => {
    const b = req.body || {};
    const month = String(b.month || "");
    if (!MONTH_RE.test(month)) return res.status(400).json({ error: "invalid month" });
    const shifts = normalizeShifts(b.shifts, month);
    if (shifts === null) return res.status(400).json({ error: "invalid shifts" });
    replaceShiftsMonth(db, month, shifts);
    res.json({ now: now(), ok: true, month, count: shifts.length });
  };
  app.put("/panel/schedule", saveSchedule);
  app.post("/panel/schedule", saveSchedule);

  return app;
}
