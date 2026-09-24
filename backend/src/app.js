import express from "express";
import cors from "cors";
import {
  getSetting, setSetting, getListSetting, queueList, recentResults, recentErrors,
  getShiftsMonth, replaceShiftsMonth, assignedForUserSince, logError, logErrorThrottled, viaCountsSince,
  slaAlertsActiveForUser, slaCountsSince, logAudit, recentAudit, knownUserName,
} from "./db.js";
import { createStats, classifyRequest, renderStatsHtml } from "./stats.js";
import { SHEET_ID_RE, parseCsv, parseTimesheet, mapToShifts, tabForMonth } from "./sheets.js";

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
  // via = повод доставки, а не свойство заявки: 'fallback' ставит страховочное правило
  // диспетчера («заявку N минут никто не взял»), которое существует ровно для случая,
  // когда обычный повод не наступил — например, внешнее ИИ-звено не проставило «Не ОК».
  // Значение одно, всё прочее → "" по тому же принципу, что у kind: кривая метка не
  // должна стоить заявки. Ошибочно принятый за страховку вебхук лишь исказил бы
  // статистику, поэтому распознаём строго.
  const rawVia = String(body.via ?? "").trim();
  let via = "";
  if (rawVia) {
    if (rawVia === "fallback") via = rawVia;
    else logErrorThrottled(db, "webhook", `неизвестная метка via: ${rawVia.slice(0, 40)}`, ts);
  }
  return { channel, kind, via };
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

export function createApp({ db, engine, hde, sheets, sla, secret, notifySecret, notifier, hdeOrigin, now = () => Math.floor(Date.now() / 1000), stats = createStats(), logLine = () => {} }) {
  const app = express();

  app.use(cors({
    origin: hdeOrigin,
    allowedHeaders: ["Content-Type", "X-Plugin-Secret", "X-Actor-Id"],
    methods: ["GET", "POST", "PATCH", "PUT", "OPTIONS"],
  }));

  app.use((req, res, next) => {
    // POST /webhook исключён намеренно: категорию для него пишет сам обработчик, уже
    // разобрав поле event. Здесь тело ещё не разобрано (express.json ниже), поэтому
    // стоп-вебхук pre-SLA — а он приходит на КАЖДЫЙ ответ сотрудника, десятки раз в
    // день — попал бы в категорию webhook и держал бы её ненулевой круглосуточно.
    // А на нуле этой категории держится индикатор «Не ОК никто не проставляет»
    // (problems.webhooksLastHour) — единственный признак отказа внешнего ИИ-звена.
    if (req.path === "/webhook") return next();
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

  // Лимит поднят с дефолтных 100 КБ: полный месяц табеля на ~16 человек — это ~40 КБ
  // JSON, а прокси HDE.request заворачивает тело панели в form-urlencoded (~74 КБ) —
  // с ростом штата (~22+ человек) apply/save начали бы получать 413 (m7).
  app.use(express.json({ limit: "1mb" }));
  app.use(express.urlencoded({ extended: true, limit: "1mb" })); // HDE-вебхук может слать form-urlencoded

  // Вебхук эскалации. До auth-middleware: HDE-вебхук свой заголовок не шлёт → секрет в key.
  // Persist-first: engine.submit пишет задачу в SQLite синхронно, 200 уходит после записи.
  // Внешний URL остаётся /assign/webhook — nginx срезает префикс /assign/, внутренний путь /webhook.
  app.post("/webhook", (req, res) => {
    const b = req.body || {};
    // Поле event разделяет два разных повода, приходящих на один URL: пусто — эскалация
    // (раздача, прежнее поведение до байта), pre_sla / staff_reply — предупреждение о
    // сгорании SLA на ответ и его отмена. Незнакомое значение НЕ уходит в раздачу:
    // опечатка в правиле диспетчера не должна ни назначать исполнителя, ни теряться молча.
    const event = String(b.event || req.query.event || "").trim();
    // Статистика — здесь, а не в общем middleware: там тело ещё не разобрано, а
    // категории обязаны разойтись (см. комментарий у middleware). Пишем до проверки
    // секрета, как раньше делал middleware: счётчик считает входящие запросы, а не
    // принятые. Категория webhook = только вебхуки раздачи.
    stats.record(event ? "webhook_sla" : "webhook");
    if ((req.query.key || b.key) !== secret) return res.status(401).json({ error: "unauthorized" });
    const ticketId = String(b.ticket_id || b.ticketId || b.id || req.query.ticket_id || "").trim();
    if (!ticketId) return res.status(400).json({ error: "ticket_id required" });
    if (!/^\d{1,20}$/.test(ticketId)) return res.status(400).json({ error: "invalid ticket_id" }); // id тикета HDE — число; шальные строки не пускаем в БД/URL

    if (event) {
      if (event !== "pre_sla" && event !== "staff_reply" && event !== "client_reply") {
        logErrorThrottled(db, "webhook", `неизвестный event в вебхуке: ${event.slice(0, 40)}`, now());
        return res.status(400).json({ error: "unknown event" });
      }
      if (!sla) return res.status(503).json({ error: "sla disabled" });
      if (event === "staff_reply") {
        // Локальный UPDATE, ноль вызовов HDE: стоп-вебхук приходит на каждый ответ
        // сотрудника в отделе, и он обязан быть дешёвым.
        sla.onStaffReply(ticketId);
        return res.json({ now: now(), ok: true });
      }
      // Асинхронно: 200 уходит сразу, HDE не ждёт нашего похода за владельцем. Ошибки
      // ловит сам модуль (onPreSla / onClientReply никогда не отклоняются), catch —
      // страховка на случай синхронного throw до входа в промис.
      // client_reply — главный путь: событийное правило доставляет момент ответа клиента
      // за секунду, а нужную секунду показа плагин выжидает сам. pre_sla остаётся
      // страховкой на случай, если это событие не долетело.
      const handler = event === "client_reply" ? sla.onClientReply : sla.onPreSla;
      try {
        Promise.resolve(handler(ticketId, b)).catch((e) => logError(db, "sla", `#${ticketId}: ${e.message}`, now()));
      } catch (e) {
        logError(db, "sla", `#${ticketId}: ${e.message}`, now());
      }
      return res.json({ now: now(), ok: true });
    }

    engine.submit(ticketId, normalizeLabels(db, b, now()));
    res.json({ now: now(), ok: true });
  });

  // SSE-поток уведомлений о назначении. До auth-middleware: EventSource не шлёт
  // кастомные заголовки → секрет в key (свой, read-only NOTIFY_SECRET; админский
  // PLUGIN_SECRET сюда не годится). Внешний путь /assign/events (nginx срезает
  // /assign/). Ноль вызовов HDE: живые события из notifier, догон — из SQLite.
  const NOTIFY_CATCHUP_SEC = 600;
  // Предел ВОССТАНОВЛЕНИЯ отсчёта pre-SLA при подключении, считается от ДЕДЛАЙНА. На живой
  // странице тост висит, пока его не снимет ответ сотрудника или крестик — по времени не
  // гаснет ничто. Но воскрешать его перезагрузкой вечно нельзя: заявку могли закрыть, не
  // ответив клиенту, или удалить — стоп-вебхука по ней уже не будет (события удаления среди
  // 23 событий диспетчера нет), и алярм остаётся непогашенным навсегда. Полчаса после нуля
  // — предупреждение давно отработало как предупреждение, дальше это шум, за которым не
  // видно горящих сейчас. Держать в паре с SLA_STALE_MS в panel/notify.html: разойдутся —
  // либо клиент снимет то, что бекенд вернёт следующим реконнектом, либо наоборот.
  const SLA_STALE_SEC = 1800;
  // Отбор в SQL идёт по fired_ts (дедлайн в индексе не лежит), поэтому берём с запасом и
  // режем точно по дедлайну уже в цикле: дедлайн всегда позже fired_ts на warnSec.
  const SLA_FIRED_SLACK_SEC = 3600;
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
    // Разрыв шире буфера: клиент был отключён дольше, чем живёт кольцевой буфер, и
    // события (lastEventId, oldestId) из него уже вытеснены — replay их не отдаст.
    // Дыру закрываем журналом, как при первом коннекте. Дубли с тем, что буфер ВСЁ ЖЕ
    // отдаст (id >= oldestId), гасит клиентский дедуп по ticketId+ts: журнал и буфер
    // несут одни и те же значения этих полей.
    const oldestBuffered = typeof notifier.oldestId === "function" ? notifier.oldestId() : 0;
    const gapBeyondBuffer = oldestBuffered > lastEventId + 1;
    // since — метка последнего события, которое человек уже видел (клиент держит её в
    // localStorage, то есть на браузер, а не на вкладку). Без неё догон повторялся на
    // КАЖДОМ новом потоке: HDE пересоздаёт iframe плагина при навигации SPA, поток
    // рвётся, EventSource переподключается — и агенту заново сыпались все назначения за
    // окно («после обновления страницы уведомления снова появляются», 2026-09-08).
    // Граница включительно (since + 1): иначе последнее увиденное событие приезжало бы
    // повторно на каждом реконнекте. Окно остаётся жёстким потолком независимо от since,
    // чтобы кривая или подделанная метка не вытащила историю за пределами окна.
    const windowStart = now() - NOTIFY_CATCHUP_SEC;
    const sinceParam = Number(req.query.since || 0) || 0;
    const catchupFrom = sinceParam > 0 ? Math.max(windowStart, sinceParam + 1) : windowStart;
    if (!lastEventId || bufferStale || gapBeyondBuffer) {
      for (const r of assignedForUserSince(db, userId, catchupFrom)) {
        // kind — из журнала (уже был на момент назначения), title тут не восстанавливаем
        // (второй getTicket ради дозвона нарушил бы инвариант «0 вызовов HDE»).
        // catchup: true — признак «это не случилось сейчас, это ты пропустил»: клиент
        // сворачивает пачку в один тост и звенит один раз, а не N раз подряд.
        res.write(`data: ${JSON.stringify({ ticketId: r.ticket_id, userId, title: "", kind: r.kind || "", ts: r.ts, catchup: true })}\n\n`);
      }
    }
    // Непогашенные pre-SLA алярмы отдаются при КАЖДОМ подключении — независимо от
    // Last-Event-ID и since. Отсчёт актуален сам по себе: агент перезагрузил страницу, HDE
    // пересоздал iframe — счётчик обязан появиться снова, даже если человек его уже видел,
    // и даже если он свернул тост в чип (свёрнутость — состояние вкладки, оно нигде не
    // хранится). Истёкший дедлайн восстановлению не мешает: SLA после нуля горит сильнее,
    // чем до. Дубли с replay буфера гасит клиент (узел тоста один на тикет). Локальный
    // SELECT, 0 вызовов HDE.
    const activeSla = [];
    for (const a of slaAlertsActiveForUser(db, userId, now() - SLA_STALE_SEC - SLA_FIRED_SLACK_SEC)) {
      // Единственная причина НЕ восстанавливать отсчёт — он давно перестал быть
      // предупреждением. Заявку могли удалить: события удаления среди 23 событий
      // диспетчера нет, стоп-вебхук по ней не придёт никогда, и отсчёт остаётся
      // непогашенным навсегда (2026-09-11: ложный «истёк» по #202750 висел час и мешал
      // читать свежие). Клиент такие узлы подметает сам (SLA_STALE_MS в notify.html), но
      // без этой проверки первый же реконнект — а их десятки в час, HDE пересоздаёт
      // iframe при навигации SPA — возвращал бы их обратно.
      if (now() - a.deadline_ts > SLA_STALE_SEC) continue;
      activeSla.push(String(a.ticket_id));
      res.write(`event: pre_sla\ndata: ${JSON.stringify({
        ticketId: a.ticket_id, userId, title: a.title || "", deadlineTs: a.deadline_ts, ts: a.fired_ts, catchup: true,
      })}\n\n`);
    }
    // catchupFrom уезжает и в replay буфера: у него потолка возраста не было вовсе,
    // и после долгого обрыва он отдавал события старше окна догона — те приходили
    // клиенту как свежие. Теперь обе дороги к агенту ограничены одной границей.
    // tab — идентификатор вкладки браузера (sessionStorage на клиенте). По нему
    // вытесняется ПРЕЖНИЙ поток этой же вкладки, а не старейший поток агента: см.
    // subscribe в notify.js. Формат не наш — режем длину и небезопасные символы, как
    // у любого значения из query.
    const tabId = String(req.query.tab || "").replace(/[^A-Za-z0-9._-]/g, "").slice(0, 64);
    const unsubscribe = notifier.subscribe(res, userId, lastEventId, catchupFrom, tabId);
    if (!unsubscribe) {
      // Отказ был молчаливым, и это скрыло двухсуточный инцидент: агенту уведомления не
      // приходят вовсе (EventSource получает 13 байт retry и бьётся в реконнект каждые
      // 3 сек), а панель показывает «100 подписчиков» — то есть полное здоровье.
      // Троттл обязателен: отказов тысячи в час, без него они вытеснят всё из «Проблем».
      logErrorThrottled(db, "notify", "нет свободных слотов уведомлений — агент не подключился", now());
      res.end();
      return;
    }
    // Сверка отсчётов — ПОСЛЕ replay буфера, и порядок тут существенный: буфер отдаёт
    // pre_sla, не зная, погашен ли алярм, поэтому снятый отсчёт он же и воскрешает.
    // Снятие висит на доставке ОДНОГО pre_sla_clear, а тост отсчёта по времени не гаснет
    // (требование заказчика 2026-09-11) — значит потерянный фрейм оставляет на экране
    // вечное «SLA истёк» по заявке, на которую агент уже ответил. Живой случай
    // 19.09.2026, заявка 204803: бекенд опубликовал clear в 10:32:17, тост доработал до
    // «истёк». Потерять фрейм есть где: поток агента рвётся каждые ~20 сек (nginx
    // закрывает раньше heartbeat), а событие выпадает из окна догона и из буфера.
    // Список горящих — это ответ на вопрос «что снято», которого у клиента не было
    // вовсе. Отдаётся ВСЕГДА, в том числе пустым: пустой список и есть самый частый
    // случай («всё погашено, сними всё»). Подключений десятки в час, поэтому осиротевший
    // узел живёт до ближайшего реконнекта, а не до конца смены. Локальный SELECT (уже
    // сделан выше), 0 вызовов HDE.
    res.write(`event: pre_sla_sync\ndata: ${JSON.stringify({ ticketIds: activeSla })}\n\n`);
    req.on("close", unsubscribe);
  });

  app.use((req, res, next) => {
    if (req.get("X-Plugin-Secret") !== secret) return res.status(401).json({ error: "unauthorized" });
    next();
  });

  function settingsPayload() {
    return {
      algorithm: getSetting(db, "algorithm", "fair_shift"),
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

  // ——— Кто что менял. Панель прикладывает X-Actor-Id: номер вошедшего сотрудника из
  // страницы HDE (тот же приём, что у notify.html). Прокси HDE личность не передаёт, а
  // наши заголовки пропускает (docs/spike-results.md). Номер сообщает браузер, поэтому
  // это ответ на «кто нажал», а не доказательство: подделать его может только тот, у
  // кого и так есть доступ к панели. Нет заголовка → '' = изменение не из панели.
  function actorOf(req) {
    const id = String(req.get("X-Actor-Id") || "").trim();
    return /^\d{1,20}$/.test(id) ? { id, name: knownUserName(db, id) } : { id: "", name: "" };
  }
  function audit(actor, action, detail) {
    try {
      logAudit(db, { actorId: actor.id, actorName: actor.name, action, detail }, now());
      logLine(`audit ${action} от ${actor.id || "—"}${actor.name ? " (" + actor.name + ")" : ""}: ${detail}`);
    } catch { /* журнал изменений не важнее самого изменения — оно уже записано */ }
  }
  const onOff = (v) => (v ? "вкл" : "выкл");
  const ALG_NAMES = { fair_shift: "поровну со смены", least_loaded: "кому меньше в работе", fair_daily: "поровну за день" };
  const TRIGGER_NAMES = { not_ok_all: "Не ОК", tg_button: "Telegram по кнопке" };
  // Порядок — порядок строк в записи. Ключ, которого здесь нет, в журнал не попадёт.
  const SETTING_LABELS = [
    ["enabled", "Раздача", onOff],
    ["algorithm", "Алгоритм", (v) => ALG_NAMES[v] || v],
    ["trigger_mode", "Повод", (v) => TRIGGER_NAMES[v] || v],
    ["max_in_work", "Лимит в работе"],
    ["fair_max_in_work", "Лимит в работе (поровну за день)"],
    ["fair_cooldown_sec", "Пауза после выдачи, сек"],
    ["fair_window_sec", "Окно счёта, сек"],
    ["call_cooldown_sec", "Пауза между звонками, сек"],
    ["exclude_users", "Не в раздаче"],
    ["pilot_users", "Пилот"],
    ["department_ids", "Департаменты"],
    ["channel_tg_only", "Только Telegram"],
    ["channel_other_only", "Только прочие каналы"],
    ["sheet_id", "Google-таблица"],
    ["sheet_tab_pattern", "Шаблон листа"],
    ["sheet_internship_hours", "Часы стажёра"],
    ["sheet_name_map", "Сопоставление имён"],
    ["sheet_sync_enabled", "Ночная синхронизация", onOff],
  ];
  function listDiff(before, after) {
    const ids = (l) => new Set(l.map((u) => String(u.id)));
    const b = ids(before), a = ids(after);
    const who = (u) => u.name || `id ${u.id}`;
    return [
      ...after.filter((u) => !b.has(String(u.id))).map((u) => "+" + who(u)),
      ...before.filter((u) => !a.has(String(u.id))).map((u) => "−" + who(u)),
    ].join(", ");
  }
  function describeSettingsChange(before, after) {
    const parts = [];
    for (const [key, label, fmt = (v) => (v === "" ? "пусто" : String(v))] of SETTING_LABELS) {
      if (JSON.stringify(before[key]) === JSON.stringify(after[key])) continue;
      if (Array.isArray(after[key])) {
        const d = listDiff(before[key] || [], after[key]);
        if (d) parts.push(`${label}: ${d}`); // тот же состав с новыми именами — не изменение
      } else if (key === "sheet_name_map") {
        parts.push(`${label}: изменено (было ${Object.keys(before[key] || {}).length}, стало ${Object.keys(after[key]).length})`);
      } else {
        parts.push(`${label}: ${fmt(before[key])} → ${fmt(after[key])}`);
      }
    }
    return parts.join("; ");
  }
  const shiftsDiffText = (month, d) => `${month}: +${d.added} ~${d.changed} −${d.removed}`;
  const hasShiftsDiff = (d) => d.added + d.changed + d.removed > 0;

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
        // Кто и когда последним включал или выключал раздачу + сколько заявок с тех пор
        // пропущено. Панель рисует строку «Раздача выключена · кем · когда», пока она
        // выключена: без неё 2026-09-24 выключение выглядело как поломка плагина.
        enabledChange: (() => {
          try { return JSON.parse(getSetting(db, "enabled_changed", "null")); } catch { return null; }
        })(),
        skippedWhileDisabled: typeof engine.disabledSkips === "function" ? engine.disabledSkips() : 0,
        // Живые SSE-подписчики (агенты с открытым плагином-уведомителем). Локальный
        // размер Set, 0 вызовов HDE. Инцидент 2026-09-08: уведомления не доставлялись
        // НИ ОДНОМУ агенту (0 подключений), и в панели это выглядело здоровой системой —
        // раздача шла, ошибок не было. Число подписчиков — единственный признак,
        // отличающий «плагин у агентов не запущен» от «событий пока не было».
        // notifier не обязателен (в части тестов приложение собирается без него) —
        // отсутствие даёт 0, а не падение всего /panel/state.
        sseSubscribers: typeof notifier?.size === "function" ? notifier.size() : 0,
        sheetSync: (() => {
          // Локальное чтение метки последнего прогона: 0 запросов куда-либо.
          try { return JSON.parse(getSetting(db, "sheet_last_sync", "null")); } catch { return null; }
        })(),
        // Пустой текущий месяц в табеле: раздача не встаёт, но табель молча
        // выключается (все «мягкие», окно 24/7) — тихий регресс, нужен алярм.
        scheduleEmptyMonth: getShiftsMonth(db, mskMonthNow()).length === 0,
        // Пустой СЛЕДУЮЩИЙ месяц, начиная с 25-го числа: к этому времени лист на новый
        // месяц обычно уже заведён (тот же порог, что у ночного импорта). Без этого
        // «график на октябрь не создан» стало бы видно только 1-го в 00:00 — когда
        // табель уже пуст, все «мягкие», окно раскрылось в 24/7, и заявки ночью
        // уходят любому, кто просто не закрыл браузер.
        scheduleNextMonthMissing: (() => {
          const t = now();
          const day = Number(new Date((t + 3 * 3600) * 1000).toISOString().slice(8, 10));
          if (day < 25) return false;
          const [y, m] = mskMonthNow().split("-").map(Number);
          const next = new Date(Date.UTC(y, m, 1)).toISOString().slice(0, 7);
          return getShiftsMonth(db, next).length === 0;
        })(),
        // Поток входящих вебхуков за час (stats считает их и так) и доля раздач через
        // страховку за сутки. Вместе они показывают отказ внешнего ИИ-звена, у которого
        // нет ни метрик, ни health: ноль вебхуков при открытом окне = «Не ОК» никто не
        // проставляет; растущая доля fallback = заявки доходят только по времени.
        // stats не обязателен (часть тестов собирает приложение без него).
        webhooksLastHour: (() => {
          try { return stats?.snapshot ? (stats.snapshot().hour.webhook || 0) : 0; } catch { return 0; }
        })(),
        assignedLastDay: viaCountsSince(db, now() - 86400),
        // Pre-SLA за сутки: сколько раз предупредили и сколько из них сняты ответом
        // сотрудника. Локальный SELECT, 0 вызовов HDE. Отображение в панели появится
        // после первых живых цифр — сначала надо увидеть порядок величин.
        preSlaLastDay: slaCountsSince(db, now() - 86400),
      },
      queue,
      journal,
    });
  });

  // Вкладка «Логи»: кто что менял. Локальный SQLite, 0 вызовов HDE.
  app.get("/panel/audit", (req, res) => {
    const n = Number(req.query.limit);
    const limit = Number.isInteger(n) && n > 0 ? Math.min(n, 500) : 200;
    res.json({ now: now(), rows: recentAudit(db, limit) });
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
      && algorithm !== "fair_shift" && algorithm !== "least_loaded" && algorithm !== "fair_daily") {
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
    const before = settingsPayload();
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
    const after = settingsPayload();
    const detail = describeSettingsChange(before, after);
    if (detail) {
      const actor = actorOf(req);
      audit(actor, "settings", detail);
      if (before.enabled !== after.enabled) {
        setSetting(db, "enabled_changed", JSON.stringify({ ts: now(), actorId: actor.id, actorName: actor.name, on: after.enabled }));
        engine.resetDisabledSkips?.(); // счёт пропущенных — с момента выключения
      }
    }
    res.json({ now: now(), ok: true, settings: after });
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
    const diff = diffShifts(getShiftsMonth(db, month), shifts);
    replaceShiftsMonth(db, month, shifts);
    if (hasShiftsDiff(diff)) audit(actorOf(req), "schedule_save", shiftsDiffText(month, diff));
    res.json({ now: now(), ok: true, month, count: shifts.length });
  };
  app.put("/panel/schedule", saveSchedule);
  app.post("/panel/schedule", saveSchedule);

  // — Импорт табеля из Google-таблицы —
  // Разделение preview/apply снимает две вещи: гонку «таблицу поправили между
  // просмотром и применением» (apply пишет ровно то, что человек видел) и затирание
  // месяца кривым парсом (replaceShiftsMonth меняет месяц целиком, а пустой месяц
  // делает всех «мягкими» и раскрывает окно раздачи в 24/7).

  function diffShifts(current, next) {
    const key = (r) => `${r.userId ?? r.user_id}|${r.date}`;
    const cur = new Map(current.map((r) => [key(r), r]));
    const nxt = new Map(next.map((r) => [key(r), r]));
    let added = 0, changed = 0, removed = 0;
    for (const [k, v] of nxt) {
      const c = cur.get(k);
      if (!c) { added++; continue; }
      if (c.type !== v.type || (c.start || "") !== (v.start || "") || (c.end || "") !== (v.end || "")) changed++;
    }
    for (const k of cur.keys()) if (!nxt.has(k)) removed++;
    return { added, changed, removed };
  }

  // userId, у которых в текущем месяце была хоть одна ячейка, а в новом импорте — ни
  // одной. Отдельно от diff.removed: снос 22 ячеек одного человека из ~200 в месяце
  // порог «половины месяца» не пробивает, а сотрудник тем временем пропадает из
  // табеля целиком (движок увидит «оператора без графика» → окно раздачи 24/7, а сам
  // он станет кандидатом круглосуточно по online). Типичная причина — переименование
  // в шапке листа или в sheet_name_map. Принимает готовые массивы (не трогает БД сама
  // — currentRows уже прочитаны один раз вызывающим).
  function lostOperators(currentRows, nextShifts) {
    const cur = new Set(currentRows.map((r) => String(r.userId ?? r.user_id)));
    const next = new Set(nextShifts.map((r) => String(r.userId)));
    return [...cur].filter((id) => !next.has(id));
  }

  // Защита авто-применения (ручной путь её не использует — там решает человек).
  // unrecognized/ambiguous НЕ блокируют: кривая ячейка в живом листе уже есть, из-за
  // неё ночной импорт встал бы навсегда.
  function guardAuto({ count, currentCount, diff, error, duplicates, lostOperators: lost }) {
    if (error) return { ok: false, reason: error };
    if (!count) return { ok: false, reason: "разбор дал 0 ячеек" };
    // Дубль (userId, date) — ошибка данных (две колонки на одного сотрудника), а не
    // случайность: ночью такое применять нельзя, PK shifts (user_id, date) всё равно
    // откатил бы транзакцию по UNIQUE (I6).
    if (duplicates && duplicates.length) {
      const names = [...new Set(duplicates.map((d) => d.name))].join(", ");
      return { ok: false, reason: `дубль колонок на одного сотрудника (${names}, ${duplicates.length} ячеек) — опечатка в шапке листа или в sheet_name_map` };
    }
    if (lost && lost.length) {
      return { ok: false, reason: `сотрудники ${lost.join(", ")} потеряли все ячейки месяца — переименование в шапке листа?` };
    }
    if (currentCount > 0 && diff.removed > currentCount / 2 && diff.added < diff.removed / 4) {
      return { ok: false, reason: `снесло бы ${diff.removed} из ${currentCount} ячеек — похоже, взят не тот лист` };
    }
    return { ok: true, reason: "" };
  }

  // Общий путь preview и ночного прогона: сеть + разбор, БЕЗ записи.
  async function importPreview(month) {
    const sheetId = getSetting(db, "sheet_id", "");
    if (!SHEET_ID_RE.test(sheetId)) { const e = new Error("sheet_id не задан"); e.code = "config"; throw e; }
    const pattern = getSetting(db, "sheet_tab_pattern", "Расписание {month} {year}");
    const internshipHours = getSetting(db, "sheet_internship_hours", "09:00-18:00");
    const nameMap = (() => { try { return JSON.parse(getSetting(db, "sheet_name_map", "{}")); } catch { return {}; } })();
    const current = getShiftsMonth(db, month); // один снимок: и count, и diff, и lostOperators — из него
    const currentCount = current.length;
    const base = { now: now(), month, gid: "", count: 0, shifts: [], names: [], unmapped: [], duplicates: [],
                   unrecognized: [], ambiguous: [], foreignRows: [], diff: { added: 0, changed: 0, removed: currentCount } };

    const tab = tabForMonth(await sheets.listTabs(sheetId), month, pattern);
    if (tab.error) return { ...base, guard: { ok: false, reason: tab.error } };

    const parsed = parseTimesheet(parseCsv(await sheets.fetchCsv(sheetId, tab.gid)), { internshipHours });
    if (parsed.report.error) return { ...base, gid: tab.gid, guard: { ok: false, reason: parsed.report.error } };
    if (parsed.month !== month) {
      return { ...base, gid: tab.gid, guard: { ok: false, reason: `в листе даты месяца ${parsed.month}, а запрошен ${month}` } };
    }
    const { shifts, unmapped, duplicates } = mapToShifts(parsed.cells, nameMap);
    const diff = diffShifts(current, shifts);
    return {
      ...base, gid: tab.gid, count: shifts.length, shifts, names: parsed.names, unmapped, duplicates,
      unrecognized: parsed.report.unrecognized, ambiguous: parsed.report.ambiguous,
      foreignRows: parsed.report.foreignRows, diff,
      guard: guardAuto({ count: shifts.length, currentCount, diff, duplicates, lostOperators: lostOperators(current, shifts) }),
    };
  }

  function mskMonthNow() {
    return new Date((now() + 3 * 3600) * 1000).toISOString().slice(0, 7);
  }

  // Запись в errors о сбоях импорта — вынесена в общую обёртку, потому что и preview,
  // и run вызывают её из своих catch-блоков: если бы logErrorThrottled сам бросил
  // (напр. errors распухла/SQLITE_FULL), это исключение убежало бы из catch без
  // дальнейшей защиты и уронило бы обработчик (двойной сбой, см. m11).
  function safeLogSheets(message) {
    try { logErrorThrottled(db, "sheets", message, now()); } catch { /* не даём сбою логирования уронить обработчик */ }
  }

  app.post("/panel/schedule/import/preview", async (req, res) => {
    let month = "";
    try {
      month = String((req.body && req.body.month) || mskMonthNow());
      if (!MONTH_RE.test(month)) return res.status(400).json({ error: "invalid month" });
      const out = await importPreview(month);
      // Причину отказа пишем в журнал: «лист на месяц не найден» — это и есть сигнал
      // «график не заведён», он должен быть виден в «Проблемах», а не только на экране.
      if (!out.guard.ok) safeLogSheets(`импорт ${month}: ${out.guard.reason}`);
      res.json(out);
    } catch (e) {
      // Весь обработчик в try: чтение month/mskMonthNow тоже не должно уронить
      // процесс необработанным rejection'ом, если вдруг бросит (Express 4 + async, m11).
      const msg = String((e && e.message) || e);
      safeLogSheets(`импорт ${month || "?"}: ${msg}`);
      res.status(e && e.code === "config" ? 400 : 502).json({ error: msg });
    }
  });

  app.post("/panel/schedule/import/apply", (req, res) => {
    const b = req.body || {};
    const month = String(b.month || "");
    if (!MONTH_RE.test(month)) return res.status(400).json({ error: "invalid month" });
    const shifts = normalizeShifts(b.shifts, month);
    if (shifts === null) return res.status(400).json({ error: "invalid shifts" });
    // Пустой импорт не применяем: обнулять месяц — осознанное действие через
    // POST /panel/schedule, а не побочный эффект импорта.
    if (!shifts.length) return res.status(400).json({ error: "empty import" });
    const diff = diffShifts(getShiftsMonth(db, month), shifts);
    replaceShiftsMonth(db, month, shifts);
    if (hasShiftsDiff(diff)) audit(actorOf(req), "schedule_import", shiftsDiffText(month, diff));
    res.json({ now: now(), ok: true, month, count: shifts.length });
  });

  // Ночной прогон (системный cron на проде; в процессе Node таймеров не появляется).
  // Текущий месяц всегда, следующий — с 25-го числа: к этому времени лист следующего
  // месяца обычно уже заведён (августовский был готов 30 июля).
  app.post("/panel/schedule/import/run", async (req, res) => {
    try {
      if (getSetting(db, "sheet_sync_enabled", "1") !== "1") return res.json({ now: now(), skipped: "disabled" });
      // Неконфигурированная установка: sheet_id по умолчанию пуст, а sheet_sync_enabled
      // по умолчанию "1" — без этой развилки каждая ночь писала бы «sheet_id не задан»
      // в errors, и одно и то же сообщение занимало бы большинство из 10 слотов
      // recentErrors (троттл logErrorThrottled не спасает — окно 1ч короче суток
      // между прогонами). В сеть не ходим, ничего не пишем (I4).
      if (!SHEET_ID_RE.test(getSetting(db, "sheet_id", ""))) return res.json({ now: now(), skipped: "unconfigured" });
      let months = req.body && req.body.months;
      if (typeof months === "string") { try { months = JSON.parse(months); } catch { months = null; } }
      if (!Array.isArray(months) || !months.length) {
        const cur = mskMonthNow();
        const day = Number(new Date((now() + 3 * 3600) * 1000).toISOString().slice(8, 10));
        months = [cur];
        if (day >= 25) {
          const [y, m] = cur.split("-").map(Number);
          months.push(new Date(Date.UTC(y, m, 1)).toISOString().slice(0, 7));
        }
      }
      const out = [];
      for (const raw of months) {
        const month = String(raw);
        if (!MONTH_RE.test(month)) { out.push({ month, applied: false, count: 0, reason: "invalid month" }); continue; }
        try {
          const p = await importPreview(month);
          if (!p.guard.ok) {
            safeLogSheets(`ночной импорт ${month}: ${p.guard.reason}`);
            out.push({ month, applied: false, count: p.count, reason: p.guard.reason, unmapped: p.unmapped.length, skippedCells: p.unrecognized.length + p.ambiguous.length });
            continue;
          }
          replaceShiftsMonth(db, month, p.shifts);
          // Автор ночного прогона — cron, а не человек: actor пустой, действие своё.
          if (hasShiftsDiff(p.diff)) audit({ id: "", name: "" }, "schedule_import_auto", shiftsDiffText(month, p.diff));
          out.push({ month, applied: true, count: p.count, reason: "", unmapped: p.unmapped.length, skippedCells: p.unrecognized.length + p.ambiguous.length, diff: p.diff });
        } catch (e) {
          const msg = String((e && e.message) || e);
          safeLogSheets(`ночной импорт ${month}: ${msg}`);
          out.push({ month, applied: false, count: 0, reason: msg });
        }
      }
      const summary = { ts: now(), months: out };
      setSetting(db, "sheet_last_sync", JSON.stringify(summary));
      res.json({ now: now(), ...summary });
    } catch (e) {
      // Внешняя обёртка: чтение sheet_sync_enabled/sheet_id и финальная запись
      // sheet_last_sync лежат вне цикла по месяцам — без этого try/catch их сбой
      // (напр. SQLITE_FULL) ушёл бы unhandledRejection'ом и уронил процесс на
      // Node 22 (Express 4 не ловит исключения из async-обработчиков сам, m11).
      res.status(502).json({ error: String((e && e.message) || e) });
    }
  });

  return app;
}
