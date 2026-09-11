import {
  slaAlertActive, slaAlertInsert, slaAlertClear, logError, logErrorThrottled,
  slaPendingUpsert, slaPendingGet, slaPendingDelete, slaPendingList,
} from "./db.js";

// Pre-SLA: предупреждение исполнителю за warnSec до сгорания SLA на ответ.
//
// Два пути доставки, и главный — событийный.
//
// 1. event: "client_reply" — правило диспетчера на событие «Новый ответ в заявке».
//    Событийные правила HDE срабатывают за секунду, поэтому момент ответа клиента
//    известен точно. Плагин сам ждёт нужной секунды: один setTimeout на заявку,
//    снимаемый ответом сотрудника. Это НЕ фоновый опрос и не периодика — таймер
//    заводится строго в ответ на событие, как backoff очереди в engine.js, и не
//    делает ни одного вызова HDE.
// 2. event: "pre_sla" — прежнее правило «Минут от последнего ответа», теперь
//    страховка. Правила по времени HDE проверяет пачками раз в 10–15 минут (замер
//    2026-09-11: срабатывания в 11:26, 11:40, 11:50; задержка сверх порога до 9,5 мин,
//    а по заявке 202739 предупреждение опоздало на 82 секунды ПОСЛЕ сгорания SLA).
//    Для десятиминутного SLA такая гранулярность не годится, но как второй шанс,
//    если событие клиента не долетело, правило полезно.
//
// Ожидания лежат в SQLite (sla_pending), поэтому рестарт их не теряет: recover()
// переставляет таймеры, а просроченные публикует сразу. Сверку «сотрудник уже ответил» тоже делает HDE — условием правила в
// момент срабатывания, плюс стоп-вебхуком event: "staff_reply" на любой ответ сотрудника.
// Поэтому в модуле нет ни таймеров, ни опроса: цена алярма — ноль вызовов HDE, если
// правило подставило owner_id, и ровно один getTicket, если не подставило.
//
// Обработка НЕ идёт через chain движка: гонки за кандидата тут нет, а зависший на HDE
// конвейер раздачи не должен задерживать алярм, которому жить три минуты.
const OWNER_RE = /^\d{1,20}$/;

// {last_post_date} диспетчера приходит как "HH:MM:SS DD.MM.YYYY" — время ПЕРВЫМ, с
// секундами (живая проверка 2026-09-11: «11:26:26 11.09.2026»). Тот же порядок у поля
// date_created в API v2. Обратный порядок "DD.MM.YYYY HH:MM" встречается в других местах
// HDE (его разбирает соседний сервис), поэтому принимаем оба: цена — одна лишняя регулярка,
// а ошибка распознавания стоит неверного дедлайна на экране у всей смены.
// Время локальное для инсталляции (МСК, UTC+3, без DST).
const TIME_FIRST_RE = /^(\d{1,2}):(\d{2})(?::(\d{2}))?\s+(\d{2})\.(\d{2})\.(\d{4})$/;
const DATE_FIRST_RE = /^(\d{2})\.(\d{2})\.(\d{4})\s+(\d{1,2}):(\d{2})(?::(\d{2}))?$/;
const MSK_OFFSET_SEC = 3 * 3600;

// Время события из {last_post_date} → unix. null, если поле пустое, не подставилось
// (в теле остался литерал) или дата невалидна: тогда вызывающий берёт fallback.
// Компоненты сверяем обратным преобразованием — иначе "31.02.2026" молча превратилось
// бы в 3 марта, и дедлайн уехал бы на сутки вперёд.
export function parsePostDate(raw) {
  const s = String(raw ?? "").trim();
  let yyyy, mm, dd, hh, mi, ss;
  const tf = TIME_FIRST_RE.exec(s);
  if (tf) {
    [, hh, mi, ss, dd, mm, yyyy] = tf;
  } else {
    const df = DATE_FIRST_RE.exec(s);
    if (!df) return null;
    [, dd, mm, yyyy, hh, mi, ss] = df;
  }
  [yyyy, mm, dd, hh, mi] = [yyyy, mm, dd, hh, mi].map(Number);
  ss = ss === undefined ? 0 : Number(ss);
  const ms = Date.UTC(yyyy, mm - 1, dd, hh, mi, ss);
  const d = new Date(ms);
  if (d.getUTCFullYear() !== yyyy || d.getUTCMonth() !== mm - 1 || d.getUTCDate() !== dd
      || d.getUTCHours() !== hh || d.getUTCMinutes() !== mi || d.getUTCSeconds() !== ss) return null;
  return Math.floor(ms / 1000) - MSK_OFFSET_SEC;
}

export function createSlaAlerts({
  db, hde, notifier,
  now = () => Math.floor(Date.now() / 1000),
  // Сколько остаётся до сгорания SLA в момент срабатывания правила. Используется только
  // как fallback, когда правило не подставило {last_post_date}: связано с порогом правила
  // в диспетчере (порог = SLA − warnSec), меняется одно — меняется другое.
  warnSec = 180,
  // Длина SLA на ответ ПО ДЕПАРТАМЕНТАМ: {"оборудование": 1200, ...}. Ключи сравниваются
  // без учёта регистра и пробелов по краям, потому что диспетчер подставляет {department}
  // человеческим именем («Оборудование»), а не id. В инсталляции планы разные: «Отдел
  // поддержки» — 10 минут, «Оборудование» и «Вторая линия» — 20. Считая всем 10, мы
  // показывали оборудованию «истёк» за десять минут до реального сгорания.
  replyMap = {},
  // Длина SLA на ответ по умолчанию — для департаментов, которых нет в карте.
  // Дедлайн считается как «время ответа клиента + slaReplySec», и это главный путь:
  // планировщик правил «Минут от последнего …» в HDE проверяет условия раз в ~5 минут
  // (замер 2026-09-11: задержка сверх порога до 3,9 мин), поэтому момент ДОСТАВКИ
  // сигнала не равен моменту события. Считая от доставки, тост показывал бы «осталось
  // 3 минуты» тогда, когда SLA уже сгорел.
  slaReplySec = 600,
  // Окно «живого» алярма по тикету = длина SLA на ответ. Внутри него повторный вебхук по
  // тому же тикету считается тем же срабатыванием и ничего не публикует.
  dedupSec = 600,
  // Потолок одновременных ожиданий: буря ответов клиентов не должна превращаться в
  // тысячи живых таймеров. Сверх лимита отсчёт не ставится — заявку подхватит
  // страховочное правило «Минут от последнего ответа», пусть и с задержкой.
  maxPending = 500,
  // Департаменты (id), для которых предупреждение вообще имеет смысл. Проверяется ТОЛЬКО
  // в момент показа, по свежему ответу HDE: правила диспетчера сужены теми же id, но они
  // смотрят на заявку в момент события, а заявку между событием и показом переводят в
  // другой отдел (живой случай 202861). Пустой список = проверка выключена.
  departments = [],
  setTimeoutImpl = setTimeout, clearTimeoutImpl = clearTimeout,
  logLine = () => {},
}) {
  function say(msg) {
    try { logLine(msg); } catch { /* лог не важнее алярма */ }
  }

  // Карта приводится к нижнему регистру один раз на сборку: сравнивать на каждом
  // сигнале дешевле по нормализованному ключу, а имя департамента приходит как есть.
  const replyByDept = new Map(
    Object.entries(replyMap || {}).map(([k, v]) => [String(k).trim().toLowerCase(), Number(v) || 0])
  );

  // Список id департаментов — сравнение строковое, как везде с id из HDE.
  const allowedDepartments = new Set(
    (Array.isArray(departments) ? departments : String(departments || "").split(","))
      .map((d) => String(d).trim()).filter(Boolean)
  );

  // Сколько длится SLA на ответ для этой заявки. Департамента нет в теле или он
  // незнаком — берём дефолт: ошибиться в сторону «покажем меньше остатка» безопаснее,
  // чем промолчать, и это ровно прежнее поведение.
  function slaSecFor(department) {
    const key = String(department ?? "").trim().toLowerCase();
    const hit = key && replyByDept.get(key);
    return hit && hit > 0 ? hit : slaReplySec;
  }

  // Сырое значение поля из тела: null — поля нет вовсе (а не пустая строка), это разные
  // случаи для жалобы в «Проблемы» ниже.
  function ownerFieldRaw(body) {
    const raw = body && (body.owner_id ?? body.ownerId);
    return raw === undefined || raw === null ? null : String(raw).trim();
  }

  // Владелец из тела вебхука, если правило его подставило. "0" — это «нет исполнителя» в
  // HDE, а литерал {owner_id} означает, что подстановки нет вовсе: оба случая — не владелец.
  function ownerFromRaw(raw) {
    return raw !== null && OWNER_RE.test(raw) && raw !== "0" ? raw : null;
  }

  // Живые таймеры ожиданий: ticketId → handle. В памяти, потому что таймер по своей
  // природе привязан к процессу; факт ожидания при этом лежит в базе (persist-first).
  const timers = new Map();

  function cancelTimer(ticketId) {
    const id = String(ticketId);
    const h = timers.get(id);
    if (h === undefined) return false;
    timers.delete(id);
    try { clearTimeoutImpl(h); } catch { /* снятие таймера не важнее алярма */ }
    return true;
  }

  // Публикация предупреждения: одна точка для всех путей (событие, страховка, recover).
  // Persist-first — строка в журнале появляется до доставки, и догон отдаст её агенту,
  // даже если сокет в этот момент был мёртв.
  function publish({ ticketId, userId, title, deadlineTs, ts, src }) {
    slaAlertInsert(db, { ticketId, userId, title, firedTs: ts, deadlineTs });
    say(`pre_sla #${ticketId} → ${userId} дедлайн=${new Date(deadlineTs * 1000).toISOString()} src=${src}`);
    try {
      notifier.publish({ type: "pre_sla", ticketId: String(ticketId), userId, title, deadlineTs, ts });
    } catch (e) {
      logError(db, "sla", `#${ticketId}: доставка pre_sla: ${e.message}`, ts);
    }
  }

  // Показ с проверкой актуальности. Недоступность HDE не должна стоить предупреждения:
  // ему жить warnSec секунд, второго шанса не будет — поэтому при сетевой ошибке,
  // таймауте или исчерпанном бюджете показываем по данным, с которыми отсчёт заводился.
  // А вот «заявки нет» и «заявка закрыта» — это ответ по существу: показывать нечего.
  async function verifyAndPublish({ ticketId, userId, title, deadlineTs, ts }) {
    let ticket;
    try {
      ticket = await hde.getTicket(ticketId);
    } catch (e) {
      // 4xx = заявки нет или доступа к ней нет (HDE отвечает 403 «Ticket is deleted»).
      if (e.code === "http" && e.status >= 400 && e.status < 500) {
        say(`pre_sla_dropped #${ticketId} reason=gone`);
        return;
      }
      say(`pre_sla #${ticketId} → ${userId} проверка не удалась (${e.code || "error"}), показываем по прежним данным`);
      publish({ ticketId, userId, title, deadlineTs, ts, src: "client_reply/unverified" });
      return;
    }
    if (!ticket || !ticket.ownerId) {
      // Исполнителя сняли: неназначенная заявка — забота раздачи, а не отсчёта ответа.
      say(`pre_sla_dropped #${ticketId} reason=no_owner`);
      return;
    }
    if (hde.isClosedStatus?.(ticket.statusId)) {
      say(`pre_sla_dropped #${ticketId} reason=closed`);
      return;
    }
    // Департамент мог смениться ровно так же, как исполнитель, и правила диспетчера этого
    // не ловят: они смотрят на заявку в момент СОБЫТИЯ, а между событием и показом лежат
    // минуты. Живой случай 202861 (2026-09-11): отсчёт завёлся законно в «Отделе
    // поддержки», за две минуты до показа заявку перевели в «Оборудование» — и
    // предупреждение ушло человеку из отдела, для которого pre-SLA выключен совсем, да
    // ещё с остатком по чужому плану SLA (10 минут вместо 20). Пустой список = проверка
    // выключена, неизвестный департамент = показываем: ошибаться в сторону «показать»,
    // как с неизвестным статусом.
    if (allowedDepartments.size && ticket.departmentId && !allowedDepartments.has(String(ticket.departmentId))) {
      say(`pre_sla_dropped #${ticketId} reason=department deps=${ticket.departmentId}`);
      return;
    }
    // Исполнитель мог смениться, пока шёл отсчёт: предупреждение нужно тому, кто отвечает
    // за заявку СЕЙЧАС, иначе тост уйдёт человеку, у которого её уже нет.
    publish({
      ticketId, userId: String(ticket.ownerId), title: ticket.title || title,
      deadlineTs, ts, src: "client_reply",
    });
  }

  // Ставим (или переносим) отсчёт. Момент показа — deadline − warnSec; если он уже
  // прошёл, предупреждение выпускается немедленно: опоздавшее с честным дедлайном
  // полезнее, чем отсутствующее, а клиент по дедлайну в прошлом покажет «истёк».
  function schedule({ ticketId, userId, title, department, eventTs, deadlineTs, ts, src }) {
    const fireAt = deadlineTs - warnSec;
    if (fireAt <= ts) {
      cancelTimer(ticketId);
      slaPendingDelete(db, ticketId);
      if (slaAlertActive(db, ticketId, ts - dedupSec)) { say(`pre_sla_dup #${ticketId}`); return "dup"; }
      publish({ ticketId, userId, title, deadlineTs, ts, src });
      return "published";
    }
    const known = slaPendingGet(db, ticketId) !== undefined;
    if (!known && timers.size >= maxPending) {
      logErrorThrottled(db, "sla",
        `pre_sla: потолок ожиданий ${maxPending} исчерпан — отсчёт для #${ticketId} не поставлен, ждём страховочное правило`, ts);
      say(`pre_sla_dropped #${ticketId} reason=max_pending`);
      return "dropped";
    }
    cancelTimer(ticketId); // повторный ответ клиента: прежний момент показа уже неверен
    slaPendingUpsert(db, { ticketId: String(ticketId), userId, title, department, eventTs, deadlineTs, fireAt });
    const h = setTimeoutImpl(() => {
      timers.delete(String(ticketId));
      const t = now();
      // Ожидание могло быть снято ответом сотрудника, пока таймер тикал: база — истина.
      if (slaPendingGet(db, ticketId) === undefined) return;
      slaPendingDelete(db, ticketId);
      if (slaAlertActive(db, ticketId, t - dedupSec)) { say(`pre_sla_dup #${ticketId}`); return; }
      // Проверка актуальности — единственный способ узнать, что заявку УДАЛИЛИ: среди 23
      // событий диспетчера события удаления нет, и стоп-вебхук по такой заявке не придёт
      // никогда (живой случай 2026-09-11: тестовую заявку удалили, тост висел семь минут).
      // Заодно отсекается закрытая заявка и подхватывается смена исполнителя. Это не фон
      // и не опрос: один вызов ровно в момент показа, десятки раз в сутки против лимита
      // 300/мин. Планирование по-прежнему бесплатное — в HDE мы туда не ходим.
      verifyAndPublish({ ticketId, userId, title, deadlineTs, ts: t })
        .catch((e) => logError(db, "sla", `#${ticketId}: показ: ${e.message}`, now()));
    }, (fireAt - ts) * 1000);
    if (h && typeof h.unref === "function") h.unref(); // таймер не держит event loop и тесты
    timers.set(String(ticketId), h);
    say(`pre_sla_scheduled #${ticketId} → ${userId} показ=${new Date(fireAt * 1000).toISOString()} sla=${deadlineTs - eventTs}с`);
    return "scheduled";
  }

  // Клиент ответил: считаем дедлайн и заводим отсчёт. Ни одного вызова HDE, если правило
  // подставило owner_id; неназначенная заявка — забота раздачи, а не отсчёта.
  async function onClientReply(ticketId, body = {}) {
    const ts = now();
    try {
      const userId = ownerFromRaw(ownerFieldRaw(body));
      if (!userId) { say(`pre_sla_dropped #${ticketId} reason=no_owner`); return "dropped"; }
      const rawDate = body && (body.last_post_date ?? body.lastPostDate);
      const eventTs = parsePostDate(rawDate) ?? ts;
      const slaSec = slaSecFor(body && body.department);
      return schedule({
        ticketId, userId, title: String(body.title || ""), department: String(body.department || ""),
        eventTs, deadlineTs: eventTs + slaSec, ts, src: "client_reply",
      });
    } catch (e) {
      logError(db, "sla", `#${ticketId}: client_reply: ${e.message}`, ts);
      return "dropped";
    }
  }

  // Восстановление после рестарта: таймеры живут в процессе, ожидания — в базе.
  // Вызывается из server.js один раз при старте; без него рестарт молча терял отсчёты.
  function recover() {
    const stats = { scheduled: 0, published: 0 };
    try {
      const ts = now();
      for (const row of slaPendingList(db)) {
        const res = schedule({
          ticketId: row.ticket_id, userId: row.user_id, title: row.title, department: row.department,
          eventTs: row.event_ts, deadlineTs: row.deadline_ts, ts, src: "recover",
        });
        if (res === "scheduled") stats.scheduled++;
        else if (res === "published") stats.published++;
      }
      if (stats.scheduled || stats.published) {
        say(`pre_sla_recover: переставлено ${stats.scheduled}, опубликовано сразу ${stats.published}`);
      }
    } catch (e) {
      logError(db, "sla", `recover: ${e.message}`, now());
    }
    return stats;
  }

  async function onPreSla(ticketId, body = {}) {
    const ts = now();
    try {
      // Дедуп до всего остального: он локальный и снимает вопрос о том, срабатывает ли
      // событие диспетчера повторно каждую минуту, пока условие держится.
      if (slaAlertActive(db, ticketId, ts - dedupSec)) {
        say(`pre_sla_dup #${ticketId}`);
        return "dup";
      }

      // Живой отсчёт главнее страховки. Порог правила по времени стоит НИЖЕ момента
      // показа таймера (5 минут против «дедлайн − warnSec», то есть седьмой минуты при
      // SLA 10), поэтому страховка регулярно успевает первой: живьём 2026-09-11 она
      // перехватила 8 показов из 10 — предупреждение приходило за 5 минут до сгорания
      // вместо трёх, а событийный отсчёт снимался, ни разу не доработав. Одним числом
      // это не лечится: порог ниже нужен для покрытия (страховка умеет опаздывать, но не
      // опережать выборочно), поэтому приоритет решаем здесь. Локальный SELECT, 0 вызовов
      // HDE — и ни одного вызова в самом частом случае, когда отсчёт уже стоит.
      const pending = slaPendingGet(db, ticketId);
      if (pending !== undefined && pending.fire_at > ts) {
        say(`pre_sla_defer #${ticketId} показ=${new Date(pending.fire_at * 1000).toISOString()}`);
        return "pending";
      }

      const rawOwner = ownerFieldRaw(body);
      let userId = ownerFromRaw(rawOwner);
      let title = "";
      let src = "body";
      if (!userId) {
        // Жалуемся ТОЛЬКО когда поле есть и не разбирается как id: это и означает, что
        // плейсхолдер {owner_id} правило не подставило и админу есть что чинить.
        // Молчим в двух законных случаях, иначе запись повторялась бы вечно, а карточка
        // «Настройки и метки» в панели возвращалась бы раз в час, и её научились бы
        // игнорировать: "0" — «исполнитель снят с заявки» (правило всё подставило),
        // поля нет / пусто — админ убрал неработающий плейсхолдер, как советует README.
        // Троттл на час: сообщение повторялось бы на каждом срабатывании и выело бы все
        // десять слотов «Проблем» (recentErrors отдаёт 10).
        if (rawOwner !== null && rawOwner !== "" && rawOwner !== "0") {
          logErrorThrottled(db, "webhook", "pre_sla: правило не подставило owner_id — владелец берётся отдельным запросом к HDE", ts);
        }
        const ticket = await hde.getTicket(ticketId);
        if (!ticket || !ticket.ownerId) {
          say(`pre_sla_dropped #${ticketId} reason=no_owner`);
          return "dropped";
        }
        if (hde.isClosedStatus(ticket.statusId)) {
          say(`pre_sla_dropped #${ticketId} reason=closed`);
          return "dropped";
        }
        userId = String(ticket.ownerId);
        title = ticket.title || "";
        src = "ticket";
      }

      // Дедлайн — от времени ответа клиента, если правило его подставило: только так
      // цифра на экране не зависит от того, насколько опоздал планировщик HDE. Битую,
      // пустую или неподставленную дату молча заменяем прежним «доставка + warnSec» —
      // предупреждение с неточным остатком полезнее отсутствия предупреждения.
      const rawDate = body && (body.last_post_date ?? body.lastPostDate);
      const eventTs = parsePostDate(rawDate);
      const slaSec = slaSecFor(body && body.department);
      const deadlineTs = eventTs !== null ? eventTs + slaSec : ts + warnSec;
      // Жалуемся, когда дата ПРИШЛА, но не разобралась: это единственный признак того,
      // что диспетчер отдаёт её иначе, чем мы ждём (другой формат, литерал вместо
      // подстановки). Молчим, когда поля нет вовсе — значит его убрали из тела осознанно.
      // Сырое значение в тексте: без него причину не установить, а подставляется оно
      // на каждом срабатывании, поэтому троттл на час обязателен.
      if (eventTs === null && rawDate !== undefined && rawDate !== null && String(rawDate).trim() !== "") {
        logErrorThrottled(db, "webhook",
          `pre_sla: {last_post_date} не разобран, дедлайн по fallback — пришло «${String(rawDate).slice(0, 40)}»`, ts);
      }
      // Persist-first: строка появляется до публикации. Если доставка сорвётся, алярм
      // отдаст догон при следующем подключении агента (slaAlertsActiveForUser).
      // Страховка сработала — значит событийный отсчёт по этой заявке не нужен.
      cancelTimer(ticketId);
      slaPendingDelete(db, ticketId);
      publish({ ticketId, userId, title, deadlineTs, ts, src: `${src}/sla=${slaSec}с/деп=${String((body && body.department) || "-")}` });
      return "published";
    } catch (e) {
      // Ретраев нет и быть не может: алярм имеет смысл только ближайшие warnSec секунд,
      // откладывать его некуда. Это осознанная плата за отсутствие фоновых механизмов —
      // и она не платится вовсе, когда правило подставляет owner_id.
      logError(db, "sla", `#${ticketId}: ${e.code ? e.code + ": " : ""}${e.message}`, now());
      say(`pre_sla_dropped #${ticketId} reason=${e.code || "error"}`);
      return "dropped";
    }
  }

  // Стоп-сигнал: любой сотрудник ответил клиенту. Приходит на КАЖДЫЙ ответ сотрудника в
  // отделе (десятки в день), поэтому обязан быть дешёвым: один локальный UPDATE, ноль
  // вызовов HDE, и молчание, когда гасить нечего.
  function onStaffReply(ticketId) {
    const ts = now();
    try {
      // Ожидание снимается ПЕРВЫМ: если сотрудник ответил до момента показа,
      // предупреждения быть не должно вовсе — иначе он получит тост о заявке,
      // на которую только что ответил.
      const hadPending = slaPendingDelete(db, ticketId) > 0;
      cancelTimer(ticketId);
      const targets = slaAlertClear(db, ticketId, ts);
      if (!targets.length) {
        if (hadPending) { say(`pre_sla_cancel #${ticketId}`); return "cleared"; }
        return "noop";
      }
      say(`pre_sla_clear #${ticketId}`);
      for (const t of targets) {
        try {
          notifier.publish({ type: "pre_sla_clear", ticketId: String(ticketId), userId: String(t.user_id), ts });
        } catch (e) {
          logError(db, "sla", `#${ticketId}: доставка pre_sla_clear: ${e.message}`, ts);
        }
      }
      return "cleared";
    } catch (e) {
      logError(db, "sla", `#${ticketId}: стоп: ${e.message}`, ts);
      return "noop";
    }
  }

  return { onPreSla, onClientReply, onStaffReply, recover, pendingCount: () => timers.size };
}
