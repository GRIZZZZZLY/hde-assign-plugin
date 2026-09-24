import {
  getSetting, setSetting, addTask, pendingTasks, finishTask, touchOperator, lastAssignedMap,
  logResult, handledRecently, queuePush, queueList, queueRemove, queueInc, inQueue, queueHasAny, logError, pruneOld,
  assignedCountsSince, assignedSince, getShiftsForDates, usersWithShiftsInMonth, operatorIds,
  getListSetting, operatorsList, lastCallMap, callCountsSince, logErrorThrottled,
} from "./db.js";
import { pickLeastLoaded, pickFairDaily, filterByChannel, filterCallCooldown } from "./picker.js";
import { onShiftAt, shiftStartSec, mskDateStr, mskMonthStr, mskHhmm, prevMonthStartStr, MSK_OFFSET_SEC } from "./schedule.js";

// Начало окна дневного счётчика Варианта 3. windowSec>0 → скользящее окно;
// 0 → полночь текущего дня по МСК (не зависит от TZ процесса сервера).
// Согласовано с MSK_OFFSET_SEC из schedule.js.
function windowStartTs(nowSec, windowSec) {
  if (windowSec > 0) return nowSec - windowSec;
  // Полночь текущих суток по МСК: сдвигаем в МСК, режем до суток, сдвигаем обратно.
  return Math.floor((nowSec + MSK_OFFSET_SEC) / 86400) * 86400 - MSK_OFFSET_SEC;
}

// Начало окна счёта Варианта 1 («поровну со смены»): позже полуночи МСК — начало
// смены САМОГО ПОЗДНЕГО из тех, кто сейчас на смене. Смысл: вышедший в 10:00 не
// догоняет счёт тех, кто с 08:00, — иначе час-полтора весь поток летит ему, а ранний
// в это время простаивает (живьём 13.09.2026: 75 % заявок за первые 90 минут одному,
// и 2 ч 14 мин без единой заявки у того, кто вышел раньше).
// Окно не едет в будущее и не уезжает во вчера: смена, которая ещё не началась, и
// ночной хвост со вчера его не двигают (shiftContext.startTs). Сотрудник без графика
// окно тоже не двигает — когда он начал, мы не знаем.
function fairShiftWindow(candidates, shifts, nowSec) {
  let ws = windowStartTs(nowSec, 0);
  for (const c of candidates) {
    const s = shifts.startTs(c.id);
    if (s > ws) ws = s;
  }
  return ws;
}

// Стареющий дневной счётчик Варианта 3 для одного прохода очереди. rows — сырые
// assigned-записи (по возрастанию ts), попадавшие в окно на старте прохода. advance(ws)
// выкидывает записи, вышедшие из окна за время прохода (движение окна / полночь МСК);
// add дописывает успешные назначения. Точность как у пересчёта на тикет, но без O(Q) SELECT.
function createFairCounter(rows) {
  const counts = {};
  for (const r of rows) counts[r.user_id] = (counts[r.user_id] || 0) + 1;
  let i = 0; // указатель на самую старую ещё учтённую запись
  return {
    counts,
    advance(ws) { while (i < rows.length && rows[i].ts < ws) { counts[rows[i].user_id]--; i++; } },
    add(userId, ts) { const u = String(userId); rows.push({ user_id: u, ts }); counts[u] = (counts[u] || 0) + 1; },
  };
}

// Вся обработка — последовательная цепочка promise'ов: одновременные вебхуки не
// гоняются за одним кандидатом. Persist-first: submit пишет задачу в SQLite синхронно
// и только потом ставит её в цепочку — падение процесса не теряет тикет (recover()).
export function createEngine({
  db, hde, now = () => Math.floor(Date.now() / 1000),
  notifier = { publish() {} },
  dedupSec = 600, maxAttempts = 5, retries = 3,
  retentionSec = 604800, cleanupThrottleSec = 86400, auditRetentionSec = 90 * 86400,
  // Потолок backoff — 3 минуты, не 15. Проход при «никого нет» стоит 1 вызов HDE
  // (состав; getTicket до кандидатов не доходит), то есть частые проверки дёшевы.
  // А 15 минут — это 15 минут, которые заявка лежит невидимой ровно в тот момент,
  // когда сотрудник вернулся в сеть; на проде это регулярно кончалось тем, что
  // человек забирал заявку руками, а плагин потом писал skipped_has_owner.
  baseIntervalMs = 120000, maxIntervalMs = 180000,
  setTimeoutImpl = setTimeout, clearTimeoutImpl = clearTimeout,
  // Протухание очереди. Элемент, которому некого назначить (заявку закрыли, не проставив
  // исполнителя), раньше лежал вечно и стоил одного getTicket на каждом проходе.
  queueTtlSec = 86400,
  // Троттл дренажа очереди по событию: буря вебхуков не должна гонять полный проход
  // очереди на каждую заявку (каждый элемент прохода стоит getTicket).
  queueDrainThrottleSec = 60,
  // Свежесть «известного оператора» для окна раздачи (30 суток). Кто не получал
  // назначений дольше — из раздачи выбыл (уволен, переведён), и держать окно
  // открытым круглосуточно от его имени нельзя: это скрывает пустой табель.
  operatorFreshSec = 2592000,
  // Одна строка в stdout на решение (journald). Разбор инцидента «раздача встала, а
  // ошибок нет» до этого шёл только по SQLite. По умолчанию — тишина (тесты).
  logLine = () => {},
}) {
  let chain = Promise.resolve();
  let queueTimer = null;
  let intervalMs = baseIntervalMs;
  let lastDrainTs = 0;

  // Лог решения. Никогда не роняет конвейер: stdout может быть закрыт/заполнен
  // (тот же принцип, что у maybePrune и notifier.publish).
  function say(msg) {
    try { logLine(msg); } catch { /* лог не важнее раздачи */ }
  }

  // Счётчик кнопочных вебхуков, отброшенных режимом. В памяти (рестарт обнуляет) —
  // отброшенный вебхук по определению не должен ничего писать в БД. Панель
  // показывает его в «Проблемах»: ненулевой счётчик в режиме not_ok_all означает,
  // что кнопки в боте уже включены, а плагин не переключён (опасная комбинация).
  let droppedButtonHooks = 0;

  // Заявки, пропущенные при выключенной раздаче (enabled=0 молчит по замыслу: ни журнала,
  // ни очереди). Панель показывает их число рядом с «кто выключил»: 2026-09-24 раздачу
  // выключили на ночь, утром сигналы «Не ОК» шли, а снаружи это выглядело как «плагин
  // сломался». Set, а не счётчик: правило диспетчера шлёт один тикет много раз. В памяти
  // — рестарт обнуляет; потолок защищает от роста при многодневном выключении.
  const disabledSkipped = new Set();
  const DISABLED_SKIP_CAP = 1000;

  // Снимок табеля «на сейчас»: ячейки сегодня+вчера (ночные хвосты) и множество тех,
  // у кого в текущем месяце МСК есть хоть одна ячейка (строгий режим). Только локальный
  // SQLite — 0 вызовов HDE. В разборе очереди переиспользуется на весь проход.
  function shiftContext() {
    const t = now();
    const midnight = windowStartTs(t, 0);
    const today = mskDateStr(t), yesterday = mskDateStr(t - 86400);
    const byUser = {};
    for (const r of getShiftsForDates(db, [today, yesterday])) (byUser[r.user_id] ||= {})[r.date] = r;
    const monthUsers = usersWithShiftsInMonth(db, mskMonthStr(t));
    return {
      monthUsers,
      onShift(id) { const u = byUser[String(id)] || {}; return onShiftAt(u[today], u[yesterday], t); },
      // Начало СЕГОДНЯШНЕЙ смены (0 = нет такой или она ещё не началась). Вчерашняя
      // ночная сюда не попадает по построению: окно счёта не должно уезжать за полночь,
      // а ещё не начавшаяся сегодняшняя (ночь 20:00–08:00, сейчас утро) обнулила бы
      // счёт всем разом, отправив окно в будущее.
      startTs(id) {
        const sec = shiftStartSec((byUser[String(id)] || {})[today]);
        if (sec < 0) return 0;
        const ts = midnight + sec;
        return ts <= t ? ts : 0;
      },
      // строгий режим: график в месяце есть → вне смены не кандидат (пустой день = выходной);
      // ни одной ячейки за месяц → мягкий режим, доступен по online (безопасный выкат).
      allows(id) { return !monthUsers.has(String(id)) || this.onShift(id); },
    };
  }

  // Рабочее окно распределения — из табеля. Пустой месяц → 24/7 (табель не ведут).
  // Иначе окно открыто, если сейчас хоть у кого-то смена ИЛИ есть известные операторы
  // без графика (мягкий режим; пул приближаем таблицей operators — полный список
  // кандидатов знает только HDE, а звать его отсюда нельзя).
  function inWindow() {
    try {
      const ctx = shiftContext();
      if (!ctx.monthUsers.size) return true;
      for (const id of ctx.monthUsers) if (ctx.onShift(id)) return true;
      // «Известный оператор без графика» держит окно открытым только пока он ЖИВОЙ
      // участник раздачи: получал назначение за operatorFreshSec и не исключён.
      // Иначе уволенный сотрудник, навсегда оставшийся в operators, держит окно 24/7
      // и маскирует главный признак поломки табеля — «в месяце нет ни одной ячейки».
      // Живой пример: 2026-09 окно держали уволенная Дина (последнее назначение за
      // полтора месяца до осмотра) и сотрудник из списка «не в раздаче».
      const excluded = new Set(getListSetting(db, "exclude_users").map((u) => String(u.id)));
      return operatorIds(db, now() - operatorFreshSec)
        .some((id) => !ctx.monthUsers.has(id) && !excluded.has(String(id)));
    } catch (e) {
      logError(db, "schedule", e.message, now());
      return true; // сбой табеля не должен останавливать распределение
    }
  }

  // Сводка «Раздача сегодня» для панели: кто в раздаче (график месяца ∪ operators,
  // минус exclude), сколько назначено за окно fair_daily и в смене ли сейчас.
  // Только локальный SQLite — 0 вызовов HDE (инвариант). Сбой не роняет /panel/state.
  function distributionSummary() {
    try {
      const ctx = shiftContext();
      const excluded = new Set(getListSetting(db, "exclude_users").map((u) => String(u.id)));
      const names = {};
      for (const o of operatorsList(db)) names[o.user_id] = o.name;
      const counts = assignedCountsSince(db, windowStartTs(now(), fairWindowSec()));
      const calls = callCountsSince(db, windowStartTs(now(), fairWindowSec()));
      // Те же призраки, что и в inWindow: сотрудник без графика показывается в сводке
      // только пока он живой участник раздачи. Иначе уволенный годами висит строкой
      // «нет графика» и приучает не доверять этому признаку.
      const fresh = new Set(operatorIds(db, now() - operatorFreshSec).map(String));
      const out = [];
      for (const id of new Set([...ctx.monthUsers, ...Object.keys(names)])) {
        if (excluded.has(id)) continue;
        if (!ctx.monthUsers.has(id) && !fresh.has(id)) continue;
        out.push({
          id,
          name: names[id] || "",
          assignedToday: counts[id] || 0,
          callsToday: calls[id] || 0,
          shift: ctx.monthUsers.has(id) ? (ctx.onShift(id) ? "on_shift" : "off_shift") : "no_schedule",
        });
      }
      return out;
    } catch (e) {
      try { logError(db, "summary", e.message, now()); } catch { /* не роняем панель */ }
      return [];
    }
  }

  // Ретенция журнала/ошибок: локальный DELETE (HDE не трогаем), троттл через метку
  // last_cleanup_ts в settings — не чаще раза в cleanupThrottleSec. Метку ставим ДО
  // чистки, чтобы не долбить при частой активности; ошибку чистки глотаем (не критично).
  function maybePrune() {
    // Чистка не критична: любой сбой (в т.ч. SQLITE_FULL при setSetting) не должен
    // ронять обработку тикета или разбор очереди (scheduleQueue после вызова в runQueue).
    try {
      const t = now();
      if (t - (Number(getSetting(db, "last_cleanup_ts", "0")) || 0) < cleanupThrottleSec) return;
      setSetting(db, "last_cleanup_ts", t);
      pruneOld(db, t - retentionSec, prevMonthStartStr(t), t - auditRetentionSec);
    } catch { /* никогда не роняем вызывающий путь */ }
  }

  // Источник жёсткого лимита «в работе» зависит от алгоритма: Вариант 3 использует
  // свой fair_max_in_work (дефолт 10), Варианты 1/2 — общий max_in_work (дефолт 0).
  function effectiveLimit(algorithm) {
    const key = algorithm === "fair_daily" ? "fair_max_in_work" : "max_in_work";
    const def = algorithm === "fair_daily" ? "10" : "0";
    return Math.max(0, Number(getSetting(db, key, def)) || 0);
  }

  // Политика каналов из настроек панели. Попадание сотрудника в оба списка —
  // противоречие: считаем «получает всё» и пишем в «Проблемы», чтобы опечатка
  // была видна. Только локальный SQLite.
  function channelPolicy() {
    const tgOnly = new Set(getListSetting(db, "channel_tg_only").map((u) => String(u.id)));
    const otherOnly = new Set(getListSetting(db, "channel_other_only").map((u) => String(u.id)));
    const both = [...tgOnly].filter((id) => otherOnly.has(id));
    for (const id of both) {
      tgOnly.delete(id); otherOnly.delete(id);
      // Троттл: channelPolicy() пересчитывается на КАЖДЫЙ тикет, а противоречие в
      // списках живёт до правки админом — без окна одна опечатка вытеснила бы из
      // «Проблем» (recentErrors, 10 строк) всё остальное.
      logErrorThrottled(db, "settings", `сотрудник ${id} в обоих списках каналов — считаем «все каналы»`, now());
    }
    return { tgOnly, otherOnly };
  }

  function fairWindowSec() {
    return Math.max(0, Number(getSetting(db, "fair_window_sec", "0")) || 0);
  }
  // Кулдаун звонков (0 = выключен): развод двух звонков подряд, не трогает чаты.
  function callCooldownSec() {
    return Math.max(0, Number(getSetting(db, "call_cooldown_sec", "600")) || 0);
  }
  // Дневной счётчик Варианта 3 из локального журнала (один SELECT) для пути вебхука.
  function fairDayCounts() {
    return assignedCountsSince(db, windowStartTs(now(), fairWindowSec()));
  }

  // Выбор кандидата по алгоритму. counts (нагрузка HDE) нужен только Варианту 2
  // и порогу; Вариант 3 сортирует по дневному счётчику из локального журнала.
  // dayCounts инъектируется при разборе очереди (батч на проход); иначе считается тут.
  function pickCandidate(algorithm, candidates, counts, lastMap, dayCounts) {
    if (algorithm === "least_loaded") return pickLeastLoaded(candidates, counts, lastMap);
    // Варианты 1 и 3 — один и тот же выбор, разные окна счёта. Окно Варианта 1
    // считается в tryAssign (оно зависит от состава смены) и приезжает в dayCounts;
    // fairDayCounts() — окно Варианта 3 (полночь МСК / fair_window_sec).
    const cooldownSec = Math.max(0, Number(getSetting(db, "fair_cooldown_sec", "120")) || 0);
    return pickFairDaily(candidates, dayCounts || fairDayCounts(), lastMap, { cooldownSec, now: now() });
  }

  // Триплет «в очередь + запись в журнал + переармировать таймер» повторялся пятью
  // копиями, и в каждой вручную дублировался суффикс меток — расхождение в одной из
  // копий тихо теряло бы channel/kind у тикета в очереди. Одна метка времени на оба
  // вызова: строка журнала и элемент очереди не должны разъезжаться на границе секунды.
  function queueAndLog(ticketId, reason, ctx = {}) {
    const meta = { channel: ctx.channel || "", kind: ctx.kind || "", via: ctx.via || "" };
    const ts = now();
    queuePush(db, ticketId, ts, meta);
    logResult(db, { ticketId, result: "queued", reason, ...meta }, ts);
    say(`queued #${ticketId}: ${reason}`);
    scheduleQueue();
  }

  function submit(ticketId, meta = {}) {
    const channel = meta.channel || "", kind = meta.kind || "", via = meta.via || "";
    // Наличие kind = кнопочный триггер. В режиме not_ok_all он не наш повод:
    // отбрасываем молча и до записи в БД (как enabled=0 и «вне окна табеля»).
    // Исключение — страховка (via='fallback'): её правило в диспетчере срабатывает
    // ПО ВРЕМЕНИ и именно в тех случаях, когда обычный повод не наступил (внешнее
    // ИИ-звено не проставило «Не ОК»). Отбрасывать её по trigger_mode значило бы
    // выключить страховку переключателем повода — тихо и ровно тогда, когда она нужна.
    if (kind && via !== "fallback" && getSetting(db, "trigger_mode", "not_ok_all") !== "tg_button") {
      // Счётчик растёт только при включённой раздаче: он сигналит «бот уже на
      // кнопках, а плагин нет». При enabled=0 раздачи нет по решению админа —
      // негасимая красная строка в «Проблемах» приучала бы их игнорировать.
      if (getSetting(db, "enabled", "1") === "1") droppedButtonHooks++;
      return null;
    }
    const taskId = addTask(db, ticketId, now(), { channel, kind, via });
    chain = chain.then(() => processTask(taskId, ticketId, { channel, kind, via })).catch(() => {});
    return taskId;
  }

  async function processTask(taskId, ticketId, meta = {}) {
    try {
      maybePrune();
      if (inQueue(db, ticketId) || handledRecently(db, ticketId, now() - dedupSec)) {
        logResult(db, { ticketId, result: "skipped_duplicate", reason: "уже в очереди или обработан недавно", channel: meta.channel || "", kind: meta.kind || "", via: meta.via || "" }, now());
      } else if (getSetting(db, "enabled", "1") !== "1") {
        // Распределение выключено, а правило в HDE продолжает слать вебхуки —
        // пропускаем молча, иначе журнал засоряется записями «скип: выключено».
        if (disabledSkipped.size < DISABLED_SKIP_CAP) disabledSkipped.add(String(ticketId));
      } else if (!inWindow()) {
        // Вне окна табеля заявку НЕ теряем: кладём в очередь с явной причиной, и
        // проход раздаст её, когда смена начнётся. Это 0 вызовов HDE — при закрытом
        // окне runQueue только переармирует таймер, не касаясь HDE. Прежний
        // молчаливый пропуск делал потерю невидимой: ни журнала, ни stdout, ни
        // «Проблем», то есть ровно то семейство тихих инцидентов, от которого
        // защищает весь остальной код. Потолок ожидания — queueTtlSec (24 ч).
        queueAndLog(ticketId, "вне окна табеля", meta);
      } else {
        const r = await tryAssign(ticketId, { fromQueue: false, channel: meta.channel || "", kind: meta.kind || "", via: meta.via || "" });
        // Дренаж по событию: данные для назначения уже получены под этот вебхук, а в
        // очереди лежат тикеты, ждущие будильника (до 15 мин backoff). Разбираем их
        // тем же chain'ом — при включённом кэше состава (HDE_STAFF_CACHE_SEC) это ноль
        // дополнительных вызовов за составом. Троттл — чтобы буря вебхуков не гоняла
        // полный проход очереди на каждую заявку.
        // Свой try/catch: заявка этого вебхука уже назначена, и сбой разбора очереди
        // не должен уйти во внешний catch — тот положил бы её в очередь повторно
        // с причиной «ошибка HDE», хотя исполнитель у неё уже есть.
        if (r.status === "assigned" && queueHasAny(db) && now() - lastDrainTs >= queueDrainThrottleSec) {
          lastDrainTs = now();
          try { await runQueue(); } catch (e) { logError(db, "queue", `дренаж после #${ticketId}: ${e.message}`, now()); }
        }
      }
    } catch (e) {
      // Любой сбой (HDE недоступен, бюджет, cooldown) → тикет в очередь, не теряем.
      logError(db, "task", `#${ticketId}: ${e.message}`, now());
      queueAndLog(ticketId, "ошибка HDE: " + e.message, meta);
    } finally {
      finishTask(db, taskId);
    }
  }

  // Общий путь вебхука и очереди. ctx.staff/ctx.counts переиспользуются в батче очереди.
  // Возвращает {status: 'assigned'|'skipped_has_owner'|'no_candidates', scope?, picked?}.
  // scope у no_candidates говорит разбору очереди, насколько широка причина отказа:
  //   'pass'   — причина общая для всего прохода (никого online, никого в смене, все
  //              на лимите при одинаковом для всех пуле) → перебирать остаток очереди
  //              бессмысленно, проход прерывается;
  //   'ticket' — причина в метках ЭТОГО тикета (канальный фильтр) → соседям по очереди
  //              она ничего не говорит, их надо попробовать.
  async function tryAssign(ticketId, ctx) {
    const ticket = await hde.getTicket(ticketId);
    if (ticket.ownerId) {
      logResult(db, { ticketId, result: "skipped_has_owner", reason: `исполнитель уже назначен (id ${ticket.ownerId})`, channel: ctx.channel || "", kind: ctx.kind || "", via: ctx.via || "" }, now());
      say(`skipped_has_owner #${ticketId}: исполнитель ${ticket.ownerId}`);
      queueRemove(db, ticketId);
      return { status: "skipped_has_owner" };
    }
    // Закрытая заявка без исполнителя — не повод занимать живого человека: тикет уже
    // отработан, назначение только исказит нагрузку и счётчики справедливости.
    // Неизвестный статус (нет поля / нет списка) закрытым НЕ считается — ошибиться
    // в сторону «назначить» безопаснее, чем молча потерять заявку.
    if (hde.isClosedStatus?.(ticket.statusId)) {
      logResult(db, { ticketId, result: "skipped_closed", reason: `заявка закрыта (статус ${ticket.statusId})`, channel: ctx.channel || "", kind: ctx.kind || "", via: ctx.via || "" }, now());
      say(`skipped_closed #${ticketId}: статус ${ticket.statusId}`);
      queueRemove(db, ticketId);
      return { status: "skipped_closed" };
    }
    const staff = ctx.staff || (await hde.listSupportStaff());
    const online = staff.filter((s) => s.online);
    if (!online.length) {
      if (!ctx.fromQueue) queueAndLog(ticketId, "никого «В сети» в отделе поддержки", ctx);
      return { status: "no_candidates", scope: "pass" };
    }
    // Фильтр по табелю: строгие (есть график в месяце) — только в свою смену,
    // мягкие (без графика) — по online, как раньше. Снимок ctx.shifts переиспользуется
    // в батче очереди (как staff/counts).
    const shifts = ctx.shifts || shiftContext();
    const inShift = online.filter((s) => shifts.allows(s.id));
    if (!inShift.length) {
      if (!ctx.fromQueue) queueAndLog(ticketId, "никого в смене по табелю", ctx);
      return { status: "no_candidates", scope: "pass" };
    }
    // Канальный фильтр: жёсткий, в отличие от кулдауна звонков. Локальный —
    // стоит до дорогого countInWork (если своих нет, в HDE не идём вовсе).
    const channel = ctx.channel || "";
    const byChannel = filterByChannel(inShift, ctx.channels || channelPolicy(), channel);
    if (!byChannel.length) {
      if (!ctx.fromQueue) queueAndLog(ticketId, `нет свободных на канал ${channel}`, ctx);
      // scope 'ticket': отказ зависит от канала именно этого тикета — у соседей по
      // очереди канал другой, и для них кандидаты могут быть.
      return { status: "no_candidates", scope: "ticket" };
    }
    // Кулдаун звонков: только для kind='call' и только мягко — если в кулдауне
    // все, раздаём всё равно. Локальный SELECT, до countInWork.
    let pool = byChannel;
    const kind = ctx.kind || "";
    if (kind === "call") {
      const cd = callCooldownSec();
      if (cd > 0) {
        const calls = ctx.lastCalls || lastCallMap(db, now() - cd);
        pool = filterCallCooldown(byChannel, calls, { cooldownSec: cd, now: now() });
      }
    }
    const algorithm = getSetting(db, "algorithm", "fair_shift");
    // Вариант 1: окно счёта — от начала смены последнего вышедшего. Считаем по ВСЕМ,
    // кто сейчас на смене (inShift), а не по суженному каналом/кулдауном списку:
    // «кто работает прямо сейчас» не должно зависеть от канала конкретной заявки,
    // иначе окно скакало бы от тикета к тикету. Один локальный SELECT, 0 вызовов HDE;
    // батч-счётчик прохода очереди здесь не нужен — окно у каждого тикета своё.
    let dayCounts = ctx.dayCounts;
    let shiftWindowTs = 0;
    if (algorithm === "fair_shift") {
      shiftWindowTs = fairShiftWindow(inShift, shifts, now());
      dayCounts = assignedCountsSince(db, shiftWindowTs);
    }
    // Лимит «в работе»: 0 = выключен. Нагрузка нужна для лимита и least_loaded —
    // но fair_shift/fair_daily без лимита не должны платить лишним вызовом HDE.
    const limit = effectiveLimit(algorithm);
    const counts = (algorithm === "least_loaded" || limit > 0)
      ? (ctx.counts || (await hde.countInWork()))
      : null;
    // Лимит «в работе» — МЯГКИЙ, как кулдаун звонков и fair_cooldown_sec: пока есть
    // хоть кто-то под порогом, перегруженные из кандидатов убраны; если под порогом
    // нет никого — порог игнорируется, и заявка всё равно уходит человеку.
    //
    // Раньше это была стена: все выше порога → тикет в очередь, проход очереди
    // прерывался, интервал разбора удваивался. То есть ровно в пик, когда заявок
    // больше всего, раздача останавливалась целиком, а заявки лежали невидимыми до
    // 24 ч TTL. Цена жёсткого порога — потерянная заявка, цена мягкого — ещё одна
    // заявка у самого свободного из занятых; второе дешевле (тот же принцип, что
    // «ошибиться в сторону назначить» у неизвестного статуса).
    //
    // При обходе порога выбираем НАИМЕНЕЕ загруженного, а не по алгоритму: смысл
    // порога — не валить на перегруженного, и когда перегружены все, ближе всего к
    // этому смыслу «кому меньше всех». counts уже получены (порог > 0 их требует),
    // так что обход не стоит ни одного лишнего вызова HDE.
    let candidates = pool;
    let overLimit = false;
    if (limit > 0) {
      const under = pool.filter((s) => (counts[s.id] || 0) < limit);
      if (under.length) candidates = under;
      else overLimit = true;
    }
    const lastMap = lastAssignedMap(db);
    const picked = overLimit
      ? pickLeastLoaded(candidates, counts, lastMap)
      : pickCandidate(algorithm, candidates, counts, lastMap, dayCounts);
    await assignWithRetry(ticketId, picked.id);
    // Отражаем назначение в кэше нагрузки hde (если включён TTL): следующий тикет
    // в окне кэша увидит +1 у этого оператора и уйдёт другому. No-op без кэша.
    hde.bumpInWork?.(picked.id);
    // Одна метка времени на назначение: touchOperator/logResult и локальный счётчик
    // Варианта 3 (fair.add) используют её же — иначе на переходе секунды локальный
    // ts мог бы разойтись с журналом на самой границе окна.
    const assignedTs = now();
    touchOperator(db, picked.id, picked.name, assignedTs);
    // Обход порога попадает в журнал причиной у УСПЕШНОГО назначения (обычно reason
    // пуст): «раздача продолжилась, хотя все перегружены» — событие, ради которого
    // админ и ставил порог, и без записи оно было бы неотличимо от обычной выдачи.
    const overReason = overLimit ? `все выше лимита (${limit} «в работе») — отдано наименее загруженному` : "";
    // Момент, с которого считали заявки, — в причину УСПЕШНОГО назначения (обычно она
    // пуста). Без него «дали тому, у кого за день больше» неотличимо от поломки: в
    // панели видны дневные счётчики, а решение принято по счёту с начала смены.
    // Пишем только когда окно реально сдвинулось с полуночи — иначе шум в каждой строке.
    const windowReason = shiftWindowTs > windowStartTs(assignedTs, 0) ? `счёт с ${mskHhmm(shiftWindowTs)}` : "";
    const reason = [overReason, windowReason].filter(Boolean).join("; ");
    logResult(db, { ticketId, userId: picked.id, userName: picked.name, algorithm, result: "assigned", reason, channel, kind: ctx.kind || "", via: ctx.via || "" }, assignedTs);
    say(`assigned #${ticketId} → ${picked.id} (${picked.name || "?"}) алгоритм=${algorithm}${overLimit ? " (все выше лимита)" : ""}${channel ? " канал=" + channel : ""}${ctx.kind ? " тип=" + ctx.kind : ""}${ctx.fromQueue ? " из очереди" : ""}`);
    // Уведомление адресату (SSE). Целиком в try/catch: сбой доставки уведомления
    // не должен ронять конвейер назначения (принцип maybePrune). 0 вызовов HDE —
    // title взят из уже полученного ticket.
    try {
      notifier.publish({ ticketId, userId: picked.id, title: ticket.title, kind: ctx.kind || "", ts: assignedTs });
    } catch (e) {
      logError(db, "notify", `#${ticketId}: ${e.message}`, now());
    }
    queueRemove(db, ticketId);
    return { status: "assigned", picked, assignedTs };
  }

  async function assignWithRetry(ticketId, userId) {
    let lastErr;
    for (let i = 0; i < retries; i++) {
      try {
        await hde.assignTicket(ticketId, userId);
        return;
      } catch (e) {
        lastErr = e;
        if (e.code === "budget" || e.code === "cooldown") throw e; // ретраить бессмысленно — бюджет не откроется мгновенно
        // 4xx повтором не лечится: «тикета нет», «пользователь не staff», кривой id —
        // ответ будет тем же, а два лишних вызова уйдут из общего лимита HDE.
        // Сеть, таймаут и 5xx ретраим, как раньше: это временные сбои.
        if (e.code === "http" && e.status >= 400 && e.status < 500) throw e;
        if (i < retries - 1) await new Promise((r) => setTimeoutImpl(r, 1000 * (i + 1)));
      }
    }
    throw lastErr;
  }

  // Проход очереди запускаем через тот же chain, что и вебхуки: иначе таймер
  // очереди и submit() могли бы выполнять await hde.* параллельно и выбрать
  // одного кандидата для двух разных тикетов — защита от гонки за кандидата.
  function scheduleQueue() {
    if (queueTimer !== null || !queueHasAny(db)) return;
    queueTimer = setTimeoutImpl(() => {
      queueTimer = null;
      chain = chain.then(() => runQueue()).catch(() => {});
    }, intervalMs);
  }

  // Один проход очереди: один запрос сотрудников (+один запрос нагрузки для
  // least_loaded) — назначаем все возможные тикеты FIFO за этот набор данных.
  async function runQueue() {
    maybePrune();
    let assignedAny = false;
    try {
      const items = queueList(db);
      if (!items.length) { intervalMs = baseIntervalMs; return; } // пустая очередь = следующая эскалация не должна ждать старый backoff
      if (getSetting(db, "enabled", "1") !== "1" || !inWindow()) { scheduleQueue(); return; } // выключатель/расписание гасят разбор очереди — ни одного вызова HDE
      const staff = await hde.listSupportStaff();
      const online = staff.filter((s) => s.online);
      if (online.length) {
        const shifts = shiftContext();
        const channels = channelPolicy();
        // Снимок кулдауна звонков на весь проход (как counts/fair): без этого второй
        // звонок в батче не увидел бы назначение первого секунду назад и ушёл бы тому же.
        const callCd = callCooldownSec();
        const lastCalls = callCd > 0 ? lastCallMap(db, now() - callCd) : null;
        const algorithm = getSetting(db, "algorithm", "fair_shift");
        const limit = effectiveLimit(algorithm);
        const counts = (algorithm === "least_loaded" || limit > 0) ? await hde.countInWork() : null;
        // Вариант 3: сырые assigned грузим один раз на проход; окно двигается по ходу
        // (advance) — записи, выпавшие за время прохода, перестают считаться (симметрично
        // пересчёту на тикет), без O(Q) SELECT. windowSec фиксируем на проход, ws — по now().
        const windowSec = algorithm === "fair_daily" ? fairWindowSec() : 0;
        const fair = algorithm === "fair_daily"
          ? createFairCounter(assignedSince(db, windowStartTs(now(), windowSec)))
          : null;
        for (const item of items) {
          try {
            // Протухший элемент выбывает ДО getTicket: заявке, которой некого назначить
            // (её закрыли, не проставив исполнителя), незачем стоить одного вызова HDE
            // на каждом проходе очереди до скончания века. Только локальные записи.
            if (queueTtlSec > 0 && now() - item.enqueued_ts > queueTtlSec) {
              queueRemove(db, item.ticket_id);
              const age = Math.floor((now() - item.enqueued_ts) / 3600);
              logResult(db, { ticketId: item.ticket_id, result: "expired", reason: `в очереди ${age} ч — дольше TTL, снят`, channel: item.channel || "", kind: item.kind || "", via: item.via || "" }, now());
              say(`expired #${item.ticket_id}: в очереди ${age} ч`);
              continue;
            }
            if (fair) fair.advance(windowStartTs(now(), windowSec));
            const r = await tryAssign(item.ticket_id, { fromQueue: true, staff, counts, shifts, channels, lastCalls, dayCounts: fair ? fair.counts : null, channel: item.channel || "", kind: item.kind || "", via: item.via || "" });
            if (r.status === "assigned") {
              assignedAny = true;
              if (counts) counts[r.picked.id] = (counts[r.picked.id] || 0) + 1; // батч остаётся честным
              if (fair) fair.add(r.picked.id, r.assignedTs); // та же метка, что ушла в журнал
              if (lastCalls && item.kind === "call") lastCalls[r.picked.id] = r.assignedTs; // тот же приём, что у counts/fair
            }
            // Причина, общая для прохода (никого online/в смене, общая стена лимита),
            // прерывает перебор: у остальных элементов тот же набор данных, и getTicket
            // на каждого был бы сожжённым бюджетом. Пер-тикетный отказ (канальный фильтр)
            // прерывать проход не должен — иначе tg-тикет в голове очереди блокировал бы
            // other-тикет, которого свободный подходящий сотрудник мог взять (плюс
            // assignedAny остался бы false и интервал разбора удвоился бы до 15 минут).
            // Цена continue — один getTicket на пропущенный элемент, ровно та же, что
            // цикл платит за каждый обрабатываемый элемент; очередь в проде мала.
            if (r.status === "no_candidates") {
              if (r.scope === "ticket") continue;
              break;
            }
          } catch (e) {
            logError(db, "queue", `#${item.ticket_id}: ${e.message}`, now());
            // attempts считает только ТВЁРДЫЕ ошибки — те, где повтор даст тот же ответ
            // (4xx: «тикета нет», «пользователь не staff», кривой id). Бюджет, cooldown,
            // сеть, таймаут и 5xx откроются сами, и наращивать на них попытки значит
            // превращать недоступность HDE в потерю заявки силами нашей же самозащиты:
            // за пять проходов backoff'а (~45 мин молчащего HDE) элемент уходил в failed,
            // хотя ни одной попытки назначения по существу не было. Потолок для таких
            // заявок — queueTtlSec (24 ч), он снимет их как expired, а не как «ошибку».
            const transient = e.code === "budget" || e.code === "cooldown"
              || e.code === "network" || e.code === "timeout"
              || (e.code === "http" && e.status >= 500);
            if (!transient) {
              queueInc(db, item.ticket_id);
              if (item.attempts + 1 > maxAttempts) {
                queueRemove(db, item.ticket_id);
                logResult(db, { ticketId: item.ticket_id, result: "failed", reason: `ошибка HDE: ${e.message} (попыток: ${item.attempts + 1})`, channel: item.channel || "", kind: item.kind || "", via: item.via || "" }, now());
              }
            }
            if (e.code === "budget" || e.code === "cooldown") break; // бюджета нет — дальше в проходе делать нечего
          }
        }
      }
    } catch (e) {
      logError(db, "queue", e.message, now());
    }
    intervalMs = assignedAny ? baseIntervalMs : Math.min(intervalMs * 2, maxIntervalMs);
    scheduleQueue();
  }

  function recover() {
    maybePrune();
    for (const t of pendingTasks(db)) {
      chain = chain.then(() => processTask(t.id, t.ticket_id, { channel: t.channel, kind: t.kind, via: t.via })).catch(() => {});
    }
    scheduleQueue();
  }

  return {
    submit,
    recover,
    inWindow,
    distributionSummary,
    runQueueNow: () => {
      if (queueTimer !== null) { clearTimeoutImpl(queueTimer); queueTimer = null; }
      chain = chain.then(() => runQueue()).catch(() => {});
      return chain;
    },
    idle: () => chain,
    queueIntervalMs: () => intervalMs,
    droppedButtonHooks: () => droppedButtonHooks,
    disabledSkips: () => disabledSkipped.size,
    resetDisabledSkips: () => disabledSkipped.clear(),
  };
}
