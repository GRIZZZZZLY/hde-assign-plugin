import {
  getSetting, setSetting, addTask, pendingTasks, finishTask, touchOperator, lastAssignedMap,
  logResult, handledRecently, queuePush, queueList, queueRemove, queueInc, inQueue, logError, pruneOld,
  assignedCountsSince,
} from "./db.js";
import { pickRoundRobin, pickLeastLoaded, pickFairDaily } from "./picker.js";
import { parseSchedule, withinSchedule } from "./schedule.js";

// Начало окна дневного счётчика Варианта 3. windowSec>0 → скользящее окно;
// 0 → полночь текущего дня по МСК (не зависит от TZ процесса сервера).
// Держать согласованным с SCHEDULE_TZ ("Europe/Moscow") в schedule.js: обе точки
// подразумевают МСК/UTC+3. Если РФ вернёт переход на летнее время — править обе.
const MSK_OFFSET_SEC = 3 * 3600; // МСК = UTC+3, без перехода на летнее время
function windowStartTs(nowSec, windowSec) {
  if (windowSec > 0) return nowSec - windowSec;
  // Полночь текущих суток по МСК: сдвигаем в МСК, режем до суток, сдвигаем обратно.
  return Math.floor((nowSec + MSK_OFFSET_SEC) / 86400) * 86400 - MSK_OFFSET_SEC;
}

// Вся обработка — последовательная цепочка promise'ов: одновременные вебхуки не
// гоняются за одним кандидатом. Persist-first: submit пишет задачу в SQLite синхронно
// и только потом ставит её в цепочку — падение процесса не теряет тикет (recover()).
export function createEngine({
  db, hde, now = () => Math.floor(Date.now() / 1000),
  dedupSec = 600, maxAttempts = 5, retries = 3,
  retentionSec = 604800, cleanupThrottleSec = 86400,
  baseIntervalMs = 120000, maxIntervalMs = 900000,
  setTimeoutImpl = setTimeout, clearTimeoutImpl = clearTimeout,
}) {
  let chain = Promise.resolve();
  let queueTimer = null;
  let intervalMs = baseIntervalMs;

  // Окно расписания читается из настроек при каждой проверке — правка в панели
  // действует сразу, без рестарта (симметрично проверке enabled).
  function inWindow() {
    return withinSchedule(parseSchedule(getSetting(db, "schedule", null)), now());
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
      pruneOld(db, t - retentionSec);
    } catch { /* никогда не роняем вызывающий путь */ }
  }

  // Источник жёсткого лимита «в работе» зависит от алгоритма: Вариант 3 использует
  // свой fair_max_in_work (дефолт 10), Варианты 1/2 — общий max_in_work (дефолт 0).
  function effectiveLimit(algorithm) {
    const key = algorithm === "fair_daily" ? "fair_max_in_work" : "max_in_work";
    const def = algorithm === "fair_daily" ? "10" : "0";
    return Math.max(0, Number(getSetting(db, key, def)) || 0);
  }

  // Выбор кандидата по алгоритму. counts (нагрузка HDE) нужен только Варианту 2
  // и порогу; Вариант 3 сортирует по дневному счётчику из локального журнала.
  function pickCandidate(algorithm, candidates, counts, lastMap) {
    if (algorithm === "fair_daily") {
      const windowSec = Math.max(0, Number(getSetting(db, "fair_window_sec", "0")) || 0);
      const cooldownSec = Math.max(0, Number(getSetting(db, "fair_cooldown_sec", "120")) || 0);
      const dayCounts = assignedCountsSince(db, windowStartTs(now(), windowSec));
      return pickFairDaily(candidates, dayCounts, lastMap, { cooldownSec, now: now() });
    }
    if (algorithm === "least_loaded") return pickLeastLoaded(candidates, counts, lastMap);
    return pickRoundRobin(candidates, lastMap);
  }

  function submit(ticketId) {
    const taskId = addTask(db, ticketId, now());
    chain = chain.then(() => processTask(taskId, ticketId)).catch(() => {});
    return taskId;
  }

  async function processTask(taskId, ticketId) {
    try {
      maybePrune();
      if (inQueue(db, ticketId) || handledRecently(db, ticketId, now() - dedupSec)) {
        logResult(db, { ticketId, result: "skipped_duplicate", reason: "уже в очереди или обработан недавно" }, now());
      } else if (getSetting(db, "enabled", "1") !== "1") {
        // Распределение выключено, а правило в HDE продолжает слать вебхуки —
        // пропускаем молча, иначе журнал засоряется записями «скип: выключено».
      } else if (!inWindow()) {
        // Вне окна расписания — молчаливый пропуск по той же причине: ночные
        // вебхуки не должны засорять журнал. Накопления в очередь нет (спека).
      } else {
        await tryAssign(ticketId, { fromQueue: false });
      }
    } catch (e) {
      // Любой сбой (HDE недоступен, бюджет, cooldown) → тикет в очередь, не теряем.
      logError(db, "task", `#${ticketId}: ${e.message}`, now());
      queuePush(db, ticketId, now());
      logResult(db, { ticketId, result: "queued", reason: "ошибка HDE: " + e.message }, now());
      scheduleQueue();
    } finally {
      finishTask(db, taskId);
    }
  }

  // Общий путь вебхука и очереди. ctx.staff/ctx.counts переиспользуются в батче очереди.
  // Возвращает {status: 'assigned'|'skipped_has_owner'|'no_candidates', picked?}.
  async function tryAssign(ticketId, ctx) {
    const ticket = await hde.getTicket(ticketId);
    if (ticket.ownerId) {
      logResult(db, { ticketId, result: "skipped_has_owner", reason: `исполнитель уже назначен (id ${ticket.ownerId})` }, now());
      queueRemove(db, ticketId);
      return { status: "skipped_has_owner" };
    }
    const staff = ctx.staff || (await hde.listSupportStaff());
    const online = staff.filter((s) => s.online);
    if (!online.length) {
      if (!ctx.fromQueue) {
        queuePush(db, ticketId, now());
        logResult(db, { ticketId, result: "queued", reason: "никого «В сети» в отделе поддержки" }, now());
        scheduleQueue();
      }
      return { status: "no_candidates" };
    }
    const algorithm = getSetting(db, "algorithm", "round_robin");
    // Лимит «в работе»: 0 = выключен. Нагрузка нужна для лимита и least_loaded —
    // но round_robin/fair_daily без лимита не должны платить лишним вызовом HDE.
    const limit = effectiveLimit(algorithm);
    const counts = (algorithm === "least_loaded" || limit > 0)
      ? (ctx.counts || (await hde.countInWork()))
      : null;
    let candidates = online;
    if (limit > 0) {
      candidates = online.filter((s) => (counts[s.id] || 0) < limit);
      if (!candidates.length) {
        if (!ctx.fromQueue) {
          queuePush(db, ticketId, now());
          logResult(db, { ticketId, result: "queued", reason: `все сотрудники на лимите (${limit} «в работе»)` }, now());
          scheduleQueue();
        }
        return { status: "no_candidates" };
      }
    }
    const lastMap = lastAssignedMap(db);
    const picked = pickCandidate(algorithm, candidates, counts, lastMap);
    await assignWithRetry(ticketId, picked.id);
    // Отражаем назначение в кэше нагрузки hde (если включён TTL): следующий тикет
    // в окне кэша увидит +1 у этого оператора и уйдёт другому. No-op без кэша.
    hde.bumpInWork?.(picked.id);
    touchOperator(db, picked.id, picked.name, now());
    logResult(db, { ticketId, userId: picked.id, userName: picked.name, algorithm, result: "assigned" }, now());
    queueRemove(db, ticketId);
    return { status: "assigned", picked };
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
        if (i < retries - 1) await new Promise((r) => setTimeoutImpl(r, 1000 * (i + 1)));
      }
    }
    throw lastErr;
  }

  // Проход очереди запускаем через тот же chain, что и вебхуки: иначе таймер
  // очереди и submit() могли бы выполнять await hde.* параллельно и выбрать
  // одного кандидата для двух разных тикетов — защита от гонки за кандидата.
  function scheduleQueue() {
    if (queueTimer !== null || !queueList(db).length) return;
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
        const algorithm = getSetting(db, "algorithm", "round_robin");
        const limit = effectiveLimit(algorithm);
        const counts = (algorithm === "least_loaded" || limit > 0) ? await hde.countInWork() : null;
        for (const item of items) {
          try {
            const r = await tryAssign(item.ticket_id, { fromQueue: true, staff, counts });
            if (r.status === "assigned") {
              assignedAny = true;
              if (counts) counts[r.picked.id] = (counts[r.picked.id] || 0) + 1; // батч остаётся честным
            }
            if (r.status === "no_candidates") break;
          } catch (e) {
            queueInc(db, item.ticket_id);
            logError(db, "queue", `#${item.ticket_id}: ${e.message}`, now());
            if (item.attempts + 1 > maxAttempts) {
              queueRemove(db, item.ticket_id);
              logResult(db, { ticketId: item.ticket_id, result: "failed", reason: `ошибка HDE: ${e.message} (попыток: ${item.attempts + 1})` }, now());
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
      chain = chain.then(() => processTask(t.id, t.ticket_id)).catch(() => {});
    }
    scheduleQueue();
  }

  return {
    submit,
    recover,
    runQueueNow: () => {
      if (queueTimer !== null) { clearTimeoutImpl(queueTimer); queueTimer = null; }
      chain = chain.then(() => runQueue()).catch(() => {});
      return chain;
    },
    idle: () => chain,
    queueIntervalMs: () => intervalMs,
  };
}
