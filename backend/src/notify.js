// Доставка событий назначения подписчикам через SSE. Ноль вызовов HDE: это
// локальный реестр открытых сокетов. Не знает про Express — принимает объект
// res с методом write(str). Heartbeat держит соединение живым через прокси
// (idle-таймаут nginx). Кольцевой буфер даёт replay по Last-Event-ID при
// реконнекте EventSource. Cap подписчиков — защита от утечки сокетов.
export function createNotifier({
  now = () => Math.floor(Date.now() / 1000),
  setIntervalImpl = setInterval, clearIntervalImpl = clearInterval,
  // maxPerUser — потолок потоков одного агента, то есть его вкладок. Был 3, и этого
  // мало: живьём 19.09.2026 у двоих агентов по 310 и 294 подключения за пять минут —
  // при четвёртой вкладке вытеснение шло по кругу (см. subscribe), поток каждой жил
  // секунды. Потолок теперь считает вкладки, а не страхует от мусора — мусор убирает
  // вытеснение по tabId, — поэтому 8: столько окон HDE человек держит разве что случайно.
  bufferSize = 50, maxSubscribers = 200, maxPerUser = 8, heartbeatMs = 25000,
} = {}) {
  const subscribers = new Set(); // { res, userId, tabId }
  // Буфер держит РАЗОБРАННОЕ событие, а не готовый фрейм: при replay то же событие
  // уходит с меткой catchup (см. subscribe), то есть сериализуется иначе, чем живьём.
  // type в записи обязателен: replay пересобирает фрейм заново, а имя события решает,
  // кто его получит на клиенте (onmessage — только безымянные).
  const buffer = [];             // { id, userId, ts, type, data }
  let seq = 0;
  let hbTimer = null;

  // Именованное событие (event: <type>) — не косметика, а обратная совместимость:
  // EventSource.onmessage получает ТОЛЬКО безымянные сообщения. Прежняя версия
  // notify.html, всё ещё загруженная у агентов в момент обновления файла в админке HDE,
  // pre_sla не увидит вовсе — вместо того чтобы показать его как «назначен вам».
  // Поэтому назначение остаётся безымянным (формат не меняется ни на байт), а всё новое
  // едет с именем.
  function frameOf(id, type, data) {
    const head = type && type !== "assigned" ? `event: ${type}\n` : "";
    return `id: ${id}\n${head}data: ${JSON.stringify(data)}\n\n`;
  }

  function startHeartbeat() {
    if (hbTimer !== null) return;
    // Heartbeat заодно чистит Set: ошибка write — самый ранний признак мёртвого
    // сокета, и глотать её нельзя. HDE пересоздаёт iframe плагина на каждой навигации
    // SPA, поэтому потоки рвутся десятками в час; если полагаться только на событие
    // close, мёртвые записи копятся до maxSubscribers и живые агенты получают отказ
    // подписки (res.end() сразу после retry → реконнект через 3 сек → шторм).
    // Итерация по копии: удаление во время обхода не должно зависеть от порядка Set.
    hbTimer = setIntervalImpl(() => {
      for (const s of [...subscribers]) {
        try { s.res.write(": hb\n\n"); } catch { subscribers.delete(s); }
      }
    }, heartbeatMs);
    // Реальный таймер не должен держать процесс живым (иначе тесты/shutdown
    // зависают — уводим из event loop; инъектированные фейковые таймеры в
    // тестах не имеют unref, поэтому проверяем перед вызовом).
    if (hbTimer && typeof hbTimer.unref === "function") hbTimer.unref();
  }

  // minTs — нижняя граница возраста replay (обычно то же окно догона, что у журнала).
  // Обязательна: буфер ограничен только размером, поэтому при редком потоке событий
  // он держит их часами, и реконнект после долгого обрыва вываливал агенту события
  // сколь угодно старые (инцидент 2026-09-08 — 45 минут). Догон из журнала такой
  // потолок имел всегда, replay — нет, и это была вторая дверь к тому же симптому.
  function subscribe(res, userId, lastEventId = 0, minTs = 0, tabId = "") {
    const uid = String(userId);
    const tab = String(tabId || "");
    // Вытеснение старых потоков — единственная уборка, которая работает, когда мёртвый
    // сокет выглядит живым. Между браузером и нами стоит nginx: когда вкладка уходит, он
    // не всегда закрывает upstream, поэтому close не приходит, а write в heartbeat не
    // падает — чистить нечего (прод 13.09.2026: 100 слотов заняты записями ≤10 агентов,
    // живым res.end() сразу после retry, 15113 отказов за сутки, реконнект каждые 3 сек).
    //
    // Доказательство смерти прежнего потока — новый поток ТОЙ ЖЕ ВКЛАДКИ, а не того же
    // агента: EventSource одной вкладки второй поток не откроет, не закрыв первый. Пока
    // вытеснение шло по userId, посылка «вкладок у агента единицы» держала всё на себе —
    // и оказалась ложной: 19.09.2026 у двух агентов по 310 и 294 подключения за пять
    // минут. При вкладках сверх maxPerUser выходила карусель — новая подписка выбивала
    // старейшую, та возвращалась через retry 3 сек и выбивала следующую; поток каждой
    // вкладки жил секунды, и в эти секунды терялись pre_sla_clear (заявка 204803).
    // Идентификатор вкладки клиент держит на window.top: он свой у каждой вкладки и
    // переживает пересоздание iframe плагина. В sessionStorage он жить не может — Chrome
    // копирует его в дубликат вкладки, и два живых окна выбивали друг друга (23.09.2026).
    //
    // Пустой tab (старая версия плагина, ещё загруженная у агентов) → прежнее поведение
    // по userId: без идентификатора отличить вкладки нечем, а отказ подписки хуже.
    const mine = [...subscribers].filter((s) => s.userId === uid);
    const victims = tab ? mine.filter((s) => s.tabId === tab) : [];
    // Хард-кап на агента: мёртвый поток закрытой навсегда вкладки своим tabId уже не
    // вернётся, и без этого он занимал бы слот до перезапуска. Set хранит порядок
    // вставки, поэтому первые — старейшие. Стоит до проверки cap: вернувшийся агент
    // обязан подключиться, даже когда лимит выбран целиком.
    const staying = mine.length - victims.length;
    if (staying >= maxPerUser) {
      const rest = mine.filter((s) => !victims.includes(s));
      victims.push(...rest.slice(0, staying - maxPerUser + 1));
    }
    for (const s of victims) {
      subscribers.delete(s);
      try { s.res.end(); } catch { /* уже закрыт — важно, что запись убрана из Set */ }
    }
    if (subscribers.size >= maxSubscribers) return null;
    // Replay пропущенного из буфера (реконнект): id > lastEventId и тот же юзер.
    // catchup: true — это ПРОПУЩЕННОЕ, а не «случилось сейчас»: клиент сворачивает
    // пачку в одну сводку и звенит один раз. Пока фрейм уходил байт-в-байт таким же,
    // как живой, агент видел N отдельных тостов «назначен вам» и читал старые
    // назначения как новые. id сохраняем — по нему клиент двигает Last-Event-ID.
    for (const e of buffer) {
      if (e.id > lastEventId && e.userId === uid && e.ts >= minTs) {
        // Отбора pre_sla по прошедшему дедлайну здесь нет: отсчёт висит, пока в тикете не
        // ответят, и после нуля он так же актуален. Возрастной потолок (minTs) остаётся —
        // он про другое: буфер ограничен только размером, при редком потоке держит события
        // часами, и без потолка реконнект после долгого обрыва вываливал бы агенту
        // что угодно любой давности (инцидент 2026-09-08).
        try { res.write(frameOf(e.id, e.type, { ...e.data, catchup: true })); } catch { /* закроется по close */ }
      }
    }
    const sub = { res, userId: uid, tabId: tab };
    subscribers.add(sub);
    startHeartbeat();
    return function unsubscribe() { subscribers.delete(sub); };
  }

  // Тело события собирается по типу. Поле, не перечисленное здесь, молча исчезает по
  // пути от движка к агенту, поэтому ключи всегда явные. Порядок ключей у assigned
  // совпадает с догоном из журнала в app.js — фрейм должен быть один и тот же.
  function publish({ type = "assigned", ticketId, userId, title = "", kind = "", deadlineTs = 0, ts = now() }) {
    const uid = String(userId);
    const id = ++seq;
    let data;
    if (type === "pre_sla") {
      data = { ticketId: String(ticketId), userId: uid, title: String(title), deadlineTs, ts };
    } else if (type === "pre_sla_clear") {
      data = { ticketId: String(ticketId), userId: uid, ts };
    } else {
      data = { ticketId: String(ticketId), userId: uid, title: String(title), kind: String(kind), ts };
    }
    buffer.push({ id, userId: uid, ts, type, data });
    if (buffer.length > bufferSize) buffer.shift();
    const frame = frameOf(id, type, data);
    for (const s of [...subscribers]) {
      if (s.userId === uid) {
        try { s.res.write(frame); } catch { subscribers.delete(s); }
      }
    }
    return id;
  }

  function close() {
    if (hbTimer !== null) { clearIntervalImpl(hbTimer); hbTimer = null; }
  }

  // oldestId — id самого старого события, ещё лежащего в кольцевом буфере (0 = буфер
  // пуст). По нему вызывающий видит НИЖНЮЮ границу replay: события с id ниже неё
  // вытеснены и по Last-Event-ID уже не восстановимы, значит разрыв надо закрывать
  // из журнала (см. /events в app.js). Без этой границы «Last-Event-ID есть, значит
  // коннект не первый» молча съедал события агента, отключённого дольше жизни буфера.
  return {
    subscribe, publish, close,
    size: () => subscribers.size,
    currentId: () => seq,
    oldestId: () => (buffer.length ? buffer[0].id : 0),
  };
}
