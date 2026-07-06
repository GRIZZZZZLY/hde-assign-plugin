import express from "express";
import cors from "cors";
import {
  getSetting, setSetting, queueList, recentResults, recentErrors,
} from "./db.js";
import { createStats, classifyRequest, renderStatsHtml } from "./stats.js";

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

  app.get("/panel/state", (req, res) => {
    const hdeSnap = hde.snapshot();
    const queue = queueList(db);
    const journal = recentResults(db, 50);
    const failed = journal.filter((r) => r.result === "failed");
    // Бейдж агрегирует здоровье: error > warn > ok.
    let badge = "ok";
    if (queue.length || hdeSnap.cooldownUntil > now() || hdeSnap.dayCount >= hdeSnap.budget.perDay * 0.9) badge = "warn";
    if (failed.length || (hdeSnap.lastError && hdeSnap.lastError.ts > now() - 3600)) badge = "error";
    res.json({
      now: now(),
      badge,
      settings: {
        algorithm: getSetting(db, "algorithm", "round_robin"),
        enabled: getSetting(db, "enabled", "1") === "1",
      },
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

  app.patch("/panel/settings", (req, res) => {
    const { algorithm, enabled } = req.body || {};
    if (algorithm !== undefined) {
      if (algorithm !== "round_robin" && algorithm !== "least_loaded") return res.status(400).json({ error: "invalid algorithm" });
      setSetting(db, "algorithm", algorithm);
    }
    // Прокси HDE.request может доставить тело form-urlencoded → enabled приходит строкой,
    // а "false"/"0" в JS truthy — без нормализации выключение молча включало бы обратно.
    if (enabled !== undefined) {
      const on = enabled === true || enabled === "1" || enabled === "true";
      setSetting(db, "enabled", on ? "1" : "0");
    }
    res.json({
      now: now(),
      ok: true,
      settings: {
        algorithm: getSetting(db, "algorithm", "round_robin"),
        enabled: getSetting(db, "enabled", "1") === "1",
      },
    });
  });

  return app;
}
