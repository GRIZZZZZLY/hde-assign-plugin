import { slaAlertActive, slaAlertInsert, slaAlertClear, logError, logErrorThrottled } from "./db.js";

// Pre-SLA: предупреждение исполнителю за warnSec до сгорания SLA на ответ.
//
// Таймер здесь НЕ живёт. Его отдаёт правило диспетчера HDE («Минут от последнего ответа»
// = SLA − warnSec, при условии «Автор последнего ответа = Клиент»), которое шлёт вебхук
// с event: "pre_sla". Сверку «сотрудник уже ответил» тоже делает HDE — условием правила в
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

  async function onPreSla(ticketId, body = {}) {
    const ts = now();
    try {
      // Дедуп до всего остального: он локальный и снимает вопрос о том, срабатывает ли
      // событие диспетчера повторно каждую минуту, пока условие держится.
      if (slaAlertActive(db, ticketId, ts - dedupSec)) {
        say(`pre_sla_dup #${ticketId}`);
        return "dup";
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
      slaAlertInsert(db, { ticketId, userId, title, firedTs: ts, deadlineTs });
      say(`pre_sla #${ticketId} → ${userId} дедлайн=${new Date(deadlineTs * 1000).toISOString()} src=${src} sla=${slaSec}с деп=${String((body && body.department) || "-")}`);
      try {
        notifier.publish({ type: "pre_sla", ticketId: String(ticketId), userId, title, deadlineTs, ts });
      } catch (e) {
        logError(db, "sla", `#${ticketId}: доставка pre_sla: ${e.message}`, ts);
      }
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
      const targets = slaAlertClear(db, ticketId, ts);
      if (!targets.length) return "noop";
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

  return { onPreSla, onStaffReply };
}
