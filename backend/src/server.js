import "dotenv/config";
import { openDb, getListSetting, seedListSetting, logErrorThrottled } from "./db.js";
import { createHde } from "./hde.js";
import { createEngine } from "./engine.js";
import { createApp } from "./app.js";
import { createStats } from "./stats.js";
import { createNotifier } from "./notify.js";
import { createSheets } from "./sheets.js";
import { createSlaAlerts } from "./sla.js";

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
  // TTL кэша состава сотрудников (сек). 0/не задано → выкл (каждая заявка тянет /users/).
  // Тот же принцип, что у countCacheSec: не фон, а переиспользование ответа в окне.
  staffCacheSec: Number(process.env.HDE_STAFF_CACHE_SEC) || undefined,
  // TTL справочника статусов (сек). Дефолт — час; 0 отключает.
  statusCacheSec: Number(process.env.HDE_STATUS_CACHE_SEC) || undefined,
  // Резерв общего лимита HDE (его тратим не только мы). 0/не задано → выкл.
  rateReserve: Number(process.env.HDE_RATE_RESERVE) || undefined,
  // Таймаут одного запроса к HDE (мс).
  requestTimeoutMs: Number(process.env.HDE_TIMEOUT_MS) || undefined,
  // Предупреждения клиента HDE (обрыв пагинации) — в «Проблемы» панели. Троттл: причина
  // держится, пока её не устранят, а панель показывает всего 10 последних записей.
  onWarn: (message) => {
    try { logErrorThrottled(db, "hde", message, Math.floor(Date.now() / 1000)); } catch { /* не роняем вызов */ }
  },
  getFilters: () => ({
    excludeSet: new Set(getListSetting(db, "exclude_users").map((u) => u.id)),
    pilotSet: new Set(getListSetting(db, "pilot_users").map((u) => u.id)),
    // Пустая строка → resolveFilters откатится на env HDE_DEPARTMENT_ID
    departmentCsv: getListSetting(db, "department_ids").map((u) => u.id).join(","),
  }),
});
const notifier = createNotifier();
const engine = createEngine({
  db, hde, notifier,
  // Ретенция журнала назначений и ошибок. Дефолт 7 суток, но на длинном замере
  // «сколько плагин экономит времени» данные должны пережить сам замер — иначе к его
  // концу в базе остаётся только последняя неделя. Env, чтобы менять без правки кода.
  retentionSec: (Number(process.env.JOURNAL_RETENTION_DAYS) || 7) * 86400,
  // Одна строка на решение в stdout → journald. До этого разбор «раздача встала,
  // а ошибок нет» вёлся только по SQLite, без привязки к минуте инцидента.
  logLine: (m) => console.log(`${new Date().toISOString()} ${m}`),
});
// Импорт табеля из Google-таблицы. Единственная точка исходящих вызовов к
// docs.google.com; настройки (id таблицы, маппинг имён) живут в SQLite, не в env.
const sheets = createSheets();
// Pre-SLA: предупреждение исполнителю за PRE_SLA_WARN_SEC до сгорания SLA на ответ.
// Таймер отдаёт правило диспетчера HDE («Минут от последнего ответа» = SLA − warnSec),
// здесь только приём сигнала и доставка. Ноль таймеров, ноль фонового опроса.
// ВАЖНО: warnSec связан с порогом правила в диспетчере — меняя одно, меняйте другое
// (см. README, «Правила в диспетчере HDE»).
const sla = createSlaAlerts({
  db, hde, notifier,
  warnSec: Number(process.env.PRE_SLA_WARN_SEC) || undefined,
  // Длина SLA на ответ сотрудника после ответа клиента. От неё считается дедлайн:
  // «время ответа клиента ({last_post_date} из правила) + PRE_SLA_REPLY_SEC». Это
  // главный путь, а warnSec остаётся fallback'ом на случай, если правило дату не
  // подставило: планировщик правил «Минут от последнего …» в HDE проверяет условия
  // раз в ~5 минут, и считать дедлайн от момента доставки значит врать на эту задержку.
  slaReplySec: Number(process.env.PRE_SLA_REPLY_SEC) || undefined,
  // Карта «департамент → длина SLA на ответ (сек)» из env: "Оборудование=1200,Вторая линия=1200".
  // Планы в HDE разные (поддержка 10 мин, оборудование и вторая линия 20), а диспетчер
  // подставляет {department} ИМЕНЕМ — поэтому ключи здесь человеческие, без id.
  replyMap: Object.fromEntries(
    String(process.env.PRE_SLA_REPLY_MAP || "").split(",")
      .map((pair) => pair.split("="))
      .filter(([k, v]) => String(k || "").trim() && Number(v) > 0)
      .map(([k, v]) => [String(k).trim(), Number(v)])
  ),
  dedupSec: Number(process.env.PRE_SLA_DEDUP_SEC) || undefined,
  // Департаменты (ID через запятую), которым предупреждение вообще положено. Здесь именно
  // id, а не имена как в карте выше: значение сверяется с ответом HDE (`department_id`),
  // а не с подстановкой диспетчера. Пусто = проверка выключена.
  departments: String(process.env.PRE_SLA_DEPARTMENTS || "").split(","),
  logLine: (m) => console.log(`${new Date().toISOString()} ${m}`),
});
const app = createApp({
  db, engine, hde, notifier, sheets, sla,
  secret: process.env.PLUGIN_SECRET,
  notifySecret: process.env.NOTIFY_SECRET,
  hdeOrigin: process.env.HDE_ORIGIN, stats,
  // Кто что менял в панели — той же строкой в journald, что и решения движка.
  logLine: (m) => console.log(`${new Date().toISOString()} ${m}`),
});

// Отказоустойчивость: подхватываем задачи и очередь, пережившие рестарт.
engine.recover();
// Ожидающие отсчёты pre-SLA живут в SQLite, а таймеры — в процессе: после рестарта
// их надо переставить, иначе предупреждения по уже принятым ответам клиентов
// молча не придут. Просроченные публикуются сразу — с честным дедлайном в прошлом.
sla.recover();

const port = Number(process.env.PORT || 3001);
const host = process.env.HOST || "127.0.0.1"; // наружу смотрит только nginx; секретные endpoint'ы не торчат на 0.0.0.0
app.listen(port, host, () => console.log(`HDE assign backend on ${host}:${port}`));

// Graceful shutdown: закрываем heartbeat-таймер notifier'а (SSE), чтобы не
// оставлять висящих интервалов при штатной остановке процесса.
for (const sig of ["SIGTERM", "SIGINT"]) {
  process.on(sig, () => { notifier.close(); process.exit(0); });
}

// Node по умолчанию убивает процесс при необработанном rejection. Раздача при этом
// исправна: упасть целиком из-за одного сорвавшегося промиса (напр. в обработчике
// панели) — хуже, чем продолжить работу с записью в журнал. systemd перезапустит
// процесс при настоящем падении; здесь мы гасим именно ложные.
process.on("unhandledRejection", (reason) => {
  const msg = String((reason && reason.message) || reason);
  console.error(`${new Date().toISOString()} unhandledRejection: ${msg}`);
  try { logErrorThrottled(db, "process", `unhandledRejection: ${msg}`, Math.floor(Date.now() / 1000)); } catch { /* не роняем обработчик */ }
});
