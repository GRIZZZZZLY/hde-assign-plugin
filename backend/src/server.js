import "dotenv/config";
import { openDb, getListSetting, seedListSetting } from "./db.js";
import { createHde } from "./hde.js";
import { createEngine } from "./engine.js";
import { createApp } from "./app.js";
import { createStats } from "./stats.js";
import { createNotifier } from "./notify.js";
import { createSheets } from "./sheets.js";

const REQUIRED = ["PLUGIN_SECRET", "NOTIFY_SECRET", "HDE_ORIGIN", "HDE_BASE_URL", "HDE_AUTH_USER", "HDE_AUTH_TOKEN", "HDE_DEPARTMENT_ID", "HDE_IN_WORK_STATUSES"];
const missing = REQUIRED.filter((k) => !process.env[k]);
if (missing.length) {
  console.error(`FATAL: не заданы ${missing.join(", ")} (см. .env.example)`);
  process.exit(1);
}

const db = openDb(process.env.DB_PATH || "./assign.db");

// Однократный перенос списков из env в SQLite: дальше источник истины — БД
// (правится из панели). Пустой список в БД валиден и не пересеивается.
seedListSetting(db, "exclude_users", process.env.HDE_EXCLUDE_USERS || "");
seedListSetting(db, "pilot_users", process.env.HDE_PILOT_USERS || "");
seedListSetting(db, "department_ids", process.env.HDE_DEPARTMENT_ID || "");

const stats = createStats();
const hde = createHde({
  baseUrl: process.env.HDE_BASE_URL,
  authUser: process.env.HDE_AUTH_USER,
  authToken: process.env.HDE_AUTH_TOKEN,
  departmentId: process.env.HDE_DEPARTMENT_ID,
  inWorkStatuses: process.env.HDE_IN_WORK_STATUSES,
  closedStatuses: process.env.HDE_CLOSED_STATUSES,
  staffGroups: process.env.HDE_STAFF_GROUPS || "2",
  // Бюджеты вызовов HDE — env переопределяет безопасный дефолт (30/1000).
  // Потолок самого HDE — 300/мин; ставить perMin выше 300 бессмысленно (пойдут 429 → cooldown).
  perMin: Number(process.env.HDE_BUDGET_PER_MIN) || undefined,
  perDay: Number(process.env.HDE_BUDGET_PER_DAY) || undefined,
  // TTL кэша подсчёта нагрузки (сек). 0/не задано → выкл. Гасит всплеск вызовов
  // countInWork при буре вебхуков во время инцидента. Ставить << дедуп-окна (600 сек).
  countCacheSec: Number(process.env.HDE_COUNT_CACHE_SEC) || undefined,
  getFilters: () => ({
    excludeSet: new Set(getListSetting(db, "exclude_users").map((u) => u.id)),
    pilotSet: new Set(getListSetting(db, "pilot_users").map((u) => u.id)),
    // Пустая строка → resolveFilters откатится на env HDE_DEPARTMENT_ID
    departmentCsv: getListSetting(db, "department_ids").map((u) => u.id).join(","),
  }),
});
const notifier = createNotifier();
const engine = createEngine({ db, hde, notifier });
// Импорт табеля из Google-таблицы. Единственная точка исходящих вызовов к
// docs.google.com; настройки (id таблицы, маппинг имён) живут в SQLite, не в env.
const sheets = createSheets();
const app = createApp({
  db, engine, hde, notifier, sheets,
  secret: process.env.PLUGIN_SECRET,
  notifySecret: process.env.NOTIFY_SECRET,
  hdeOrigin: process.env.HDE_ORIGIN, stats,
});

// Отказоустойчивость: подхватываем задачи и очередь, пережившие рестарт.
engine.recover();

const port = Number(process.env.PORT || 3001);
const host = process.env.HOST || "127.0.0.1"; // наружу смотрит только nginx; секретные endpoint'ы не торчат на 0.0.0.0
app.listen(port, host, () => console.log(`HDE assign backend on ${host}:${port}`));

// Graceful shutdown: закрываем heartbeat-таймер notifier'а (SSE), чтобы не
// оставлять висящих интервалов при штатной остановке процесса.
for (const sig of ["SIGTERM", "SIGINT"]) {
  process.on(sig, () => { notifier.close(); process.exit(0); });
}
