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

export function createSlaAlerts({
  db, hde, notifier,
  now = () => Math.floor(Date.now() / 1000),
  // Сколько остаётся до сгорания SLA в момент срабатывания правила. Значение связано с
  // порогом правила в диспетчере (порог = SLA − warnSec): меняется одно — меняется другое.
  warnSec = 180,
  // Окно «живого» алярма по тикету = длина SLA на ответ. Внутри него повторный вебхук по
  // тому же тикету считается тем же срабатыванием и ничего не публикует.
  dedupSec = 600,
  logLine = () => {},
}) {
  function say(msg) {
    try { logLine(msg); } catch { /* лог не важнее алярма */ }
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

      const deadlineTs = ts + warnSec;
      // Persist-first: строка появляется до публикации. Если доставка сорвётся, алярм
      // отдаст догон при следующем подключении агента (slaAlertsActiveForUser).
      slaAlertInsert(db, { ticketId, userId, title, firedTs: ts, deadlineTs });
      say(`pre_sla #${ticketId} → ${userId} дедлайн=${new Date(deadlineTs * 1000).toISOString()} src=${src}`);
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
