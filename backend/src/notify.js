// Доставка событий назначения подписчикам через SSE. Ноль вызовов HDE: это
// локальный реестр открытых сокетов. Не знает про Express — принимает объект
// res с методом write(str). Heartbeat держит соединение живым через прокси
// (idle-таймаут nginx). Кольцевой буфер даёт replay по Last-Event-ID при
// реконнекте EventSource. Cap подписчиков — защита от утечки сокетов.
export function createNotifier({
  now = () => Math.floor(Date.now() / 1000),
  setIntervalImpl = setInterval, clearIntervalImpl = clearInterval,
  bufferSize = 50, maxSubscribers = 100, heartbeatMs = 25000,
} = {}) {
  const subscribers = new Set(); // { res, userId }
  const buffer = [];             // { id, userId, frame }
  let seq = 0;
  let hbTimer = null;

  function startHeartbeat() {
    if (hbTimer !== null) return;
    hbTimer = setIntervalImpl(() => {
      for (const s of subscribers) {
        try { s.res.write(": hb\n\n"); } catch { /* мёртвый сокет уберёт close */ }
      }
    }, heartbeatMs);
    // Реальный таймер не должен держать процесс живым (иначе тесты/shutdown
    // зависают — уводим из event loop; инъектированные фейковые таймеры в
    // тестах не имеют unref, поэтому проверяем перед вызовом).
    if (hbTimer && typeof hbTimer.unref === "function") hbTimer.unref();
  }

  function subscribe(res, userId, lastEventId = 0) {
    if (subscribers.size >= maxSubscribers) return null;
    const uid = String(userId);
    // Replay пропущенного из буфера (реконнект): id > lastEventId и тот же юзер.
    for (const e of buffer) {
      if (e.id > lastEventId && e.userId === uid) {
        try { res.write(e.frame); } catch { /* закроется по close */ }
      }
    }
    const sub = { res, userId: uid };
    subscribers.add(sub);
    startHeartbeat();
    return function unsubscribe() { subscribers.delete(sub); };
  }

  function publish({ ticketId, userId, title = "", ts = now() }) {
    const uid = String(userId);
    const id = ++seq;
    const data = JSON.stringify({ ticketId: String(ticketId), userId: uid, title: String(title), ts });
    const frame = `id: ${id}\ndata: ${data}\n\n`;
    buffer.push({ id, userId: uid, frame });
    if (buffer.length > bufferSize) buffer.shift();
    for (const s of subscribers) {
      if (s.userId === uid) {
        try { s.res.write(frame); } catch { /* закроется по close */ }
      }
    }
    return id;
  }

  function close() {
    if (hbTimer !== null) { clearIntervalImpl(hbTimer); hbTimer = null; }
  }

  return { subscribe, publish, close, size: () => subscribers.size, currentId: () => seq };
}
