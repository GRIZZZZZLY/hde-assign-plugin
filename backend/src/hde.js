// Единственная точка исходящих вызовов HDE API. HDE уже блокировал систему за
// избыточные запросы — бюджеты здесь жёсткие: превышение = вызов НЕ уходит
// (e.code='budget'), вызывающий обязан положить тикет в очередь.
//
// Пути endpoint'ов и parse*-маппинги сверены с docs/spike-results.md (Task 0,
// LIVE-проверка инсталляции) — это единственное место, которое правится по
// факту. Сигнатуры методов не меняются (engine.js зависит от них).

const MAX_PAGES = 10; // страховка от бесконечной пагинации countInWork

// Окно общего лимита HDE — минута (спайк: X-Rate-Limit: 300). Остаток из заголовка
// старше этого окна ничего не говорит о текущей минуте: держать по нему тормоз —
// значит запереть себя навсегда, если вызовов какое-то время не было.
const RATE_FRESH_SEC = 60;

// Сутки суточного бюджета — КАЛЕНДАРНЫЕ по МСК (UTC+3, без DST), а не «86400 сек от
// старта процесса»: иначе момент исчерпания зависит от времени последнего рестарта и
// при дневном старте приходится на вечер и ночь — когда в смене один человек и
// подстраховать раздачу некому. Согласовано с MSK-логикой дневного счётчика в
// engine.js (windowStartTs) и schedule.js.
const MSK_OFFSET_SEC = 3 * 3600;
const mskDayIndex = (ts) => Math.floor((ts + MSK_OFFSET_SEC) / 86400);

export function createHde({
  fetchImpl = fetch, baseUrl, authUser, authToken, departmentId, inWorkStatuses,
  closedStatuses = "closed",
  staffGroups = "2", excludeUsers = "", pilotUsers = "", getFilters = null,
  now = () => Math.floor(Date.now() / 1000),
  perMin = 30, perDay = 1000, cooldownSec = 300,
  countCacheSec = 0,
  // Таймаут одного запроса. Без него зависший (не отказавший, а молчащий) HDE держит
  // весь последовательный chain движка до дефолта undici (~300 сек): вебхуки копятся,
  // а в панели «ошибок нет». Ошибка таймаута = обычный сбой → тикет уходит в очередь.
  requestTimeoutMs = 15000,
  // Резерв общего лимита HDE. Локальные бюджеты считают только НАШИ вызовы, а лимит
  // общий на инсталляцию (бот, таймер-плагин едят оттуда же). Заголовок остатка мы и
  // так читаем — тормозим сами, не доводя до 429 и cooldown'а на 5 минут. 0 = выкл.
  rateReserve = 0,
  // TTL справочника статусов: меняется раз в год, а тянулся на КАЖДЫЙ подсчёт нагрузки.
  statusCacheSec = 3600,
  // TTL состава сотрудников: при буре вебхуков /users/ тянулся на каждую заявку.
  // 0 = выкл (прежнее поведение). Кэшируется СЫРОЙ состав, фильтры применяются поверх.
  staffCacheSec = 0,
  // Потолок пагинации + канал предупреждений: обрыв на потолке = молчаливый недосчёт
  // нагрузки (три департамента × 30 на странице упираются в 300 тикетов).
  maxPages = MAX_PAGES,
  onWarn = () => {},
}) {
  // excludeUsers приходит csv-строкой (env) — сервисные учётки HDE (боты,
  // миграционные), которых нельзя показывать как кандидатов на назначение.
  const envExcludeSet = new Set(
    String(excludeUsers || "").split(",").map((s) => s.trim()).filter(Boolean)
  );

  // pilotUsers приходит csv-строкой (env) — пилотный режим для тихой обкатки в проде.
  // Когда задан, назначения получают ТОЛЬКО эти сотрудники; остальные не видят плагина.
  const envPilotSet = new Set(
    String(pilotUsers || "").split(",").map((s) => s.trim()).filter(Boolean)
  );

  // Закрытые статусы (env HDE_CLOSED_STATUSES, csv) — НЕ «в работе». Список «в работе»
  // строится динамически: все статусы из GET /statuses/ минус эти. Закрытые меняются
  // на порядок реже рабочих — env здесь допустим (решение спеки 2026-07-06).
  const envClosedSet = new Set(
    String(closedStatuses || "").split(",").map((s) => s.trim()).filter(Boolean)
  );

  // Фильтры резолвятся на КАЖДЫЙ вызов: getFilters (панель, живёт в SQLite)
  // имеет приоритет, env-значения — fallback для тестов и запуска без панели.
  // departmentCsv влияет и на фильтр сотрудников, и на подсчёт нагрузки countInWork.
  function resolveFilters() {
    if (getFilters) {
      const f = getFilters() || {};
      return {
        excludeSet: f.excludeSet || new Set(),
        pilotSet: f.pilotSet || new Set(),
        departmentCsv: f.departmentCsv || departmentId,
      };
    }
    return { excludeSet: envExcludeSet, pilotSet: envPilotSet, departmentCsv: departmentId };
  }

  const minuteCalls = []; // ts вызовов за последние 60 сек
  let dayIndex = mskDayIndex(now()), dayCount = 0, cooldownUntil = 0, lastOkTs = 0, lastError = null;
  let rateRemaining = null; // последний увиденный X-Rate-Limit-Remaining (спайк: 279–284 при лимите 300/мин)
  let rateRemainingTs = 0;  // когда он был увиден: старше RATE_FRESH_SEC — не показатель
  const counters = { ticket: 0, staff: 0, load: 0, assign: 0, denied: 0 };
  // Кэш подсчёта нагрузки: при всплеске вебхуков (инцидент) каждый тикет иначе гонит
  // полную пагинацию /tickets/ и жжёт минутный бюджет. countCacheSec>0 → результат
  // countInWork переиспользуется в окне TTL (0 вызовов HDE). Не фон — только реакция
  // на событие. Ключ — departmentCsv (смена пула в панели инвалидирует). Назначения
  // отражаются оптимистично через bumpInWork, иначе least_loaded сложит все тикеты
  // окна одному «наименее загруженному» (регресс справедливости Варианта 2).
  let countCache = null;  // { key, ts, counts, statusesUsed }
  let statusCache = null; // { ts, list } — справочник статусов, TTL statusCacheSec
  let staffCache = null;  // { ts, list } — СЫРОЙ состав staff (все департаменты, без exclude/pilot)

  // Общий пруннинг скользящего окна: нужен и budgetCheck (перед решением «пускать ли
  // вызов»), и snapshot() (иначе на панели «зависает» 30/30, если вызовов давно не было).
  function pruneMinuteCalls(n) {
    while (minuteCalls.length && minuteCalls[0] <= n - 60) minuteCalls.shift();
  }

  function budgetCheck() {
    const n = now();
    if (n < cooldownUntil) return `cooldown после 429 ещё ${cooldownUntil - n} сек`;
    // Новые календарные сутки МСК — счётчик с нуля (см. mskDayIndex выше).
    const day = mskDayIndex(n);
    if (day !== dayIndex) { dayIndex = day; dayCount = 0; }
    pruneMinuteCalls(n);
    if (minuteCalls.length >= perMin) return `превышен лимит ${perMin}/мин`;
    if (dayCount >= perDay) return `превышен лимит ${perDay}/сутки`;
    // Общий лимит инсталляции: его тратим не только мы. Свежий (в пределах минутного
    // окна) остаток ниже резерва — тормозим сами. 429 стоит cooldown'а на 300 сек,
    // отказ здесь стоит одной постановки тикета в очередь.
    if (rateReserve > 0 && rateRemaining !== null && n - rateRemainingTs < RATE_FRESH_SEC
        && rateRemaining <= rateReserve) {
      return `остаток общего лимита HDE ${rateRemaining} ≤ резерва ${rateReserve}`;
    }
    return null;
  }

  // Ошибка транспорта (сеть/таймаут). Раньше такие улетали наружу сырыми и не попадали
  // в lastError — панель показывала «ошибок нет» ровно тогда, когда HDE недоступен.
  function transportError(kind, e, aborted) {
    const message = aborted ? `таймаут ${requestTimeoutMs} мс` : `сеть: ${(e && e.message) || e}`;
    lastError = { ts: now(), kind, message };
    const err = new Error(message);
    err.code = aborted ? "timeout" : "network";
    return err;
  }

  // Таймаут накрывает и установку соединения, и чтение тела: молчащий HDE может
  // отдать заголовки и замолчать на body, а дефолт undici (~300 сек) всё это время
  // держит весь последовательный chain движка. Таймер снимается в finally и
  // unref'ится — «живых» таймеров в процессе не прибавляется.
  async function call(kind, path, opts = {}, cfg = {}) {
    const denied = budgetCheck();
    if (denied) {
      counters.denied++;
      const e = new Error(denied); e.code = "budget"; throw e;
    }
    minuteCalls.push(now()); dayCount++; counters[kind]++;
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), requestTimeoutMs);
    if (timer && typeof timer.unref === "function") timer.unref();
    try {
      return await send(kind, path, opts, cfg, ac);
    } finally {
      clearTimeout(timer);
    }
  }

  async function send(kind, path, opts, { lenientBody = false }, ac) {
    let res;
    try {
      res = await fetchImpl(baseUrl + path, {
        ...opts,
        signal: ac.signal,
        headers: {
          Authorization: "Basic " + Buffer.from(`${authUser}:${authToken}`).toString("base64"),
          Accept: "application/json", // обязателен для GET по спайку; вреда PUT не наносит
          ...(opts.headers || {}),
        },
      });
    } catch (e) {
      throw transportError(kind, e, ac.signal.aborted);
    }

    const rl = res.headers && res.headers.get ? res.headers.get("X-Rate-Limit-Remaining") : null;
    if (rl != null) { rateRemaining = Number(rl); rateRemainingTs = now(); }

    if (res.status === 429) {
      cooldownUntil = now() + cooldownSec;
      lastError = { ts: now(), kind, message: "429 Too Many Requests" };
      const e = new Error("429: пауза исходящих на cooldown"); e.code = "cooldown"; throw e;
    }
    if (!res.ok) {
      lastError = { ts: now(), kind, message: `HTTP ${res.status}` };
      const e = new Error(`HTTP ${res.status}`); e.code = "http"; e.status = res.status; throw e;
    }

    // Ловушка спайка: на несуществующий путь HDE отвечает HTTP 200 + HTML
    // страницей логина (SPA), а не 404/JSON. Без этой проверки движок принял
    // бы HTML за пустой успешный ответ и молча ничего не назначил бы.
    // Для lenientBody (PUT назначения) это правило не действует: сам PUT живьём
    // не верифицирован, но 2xx уже означает, что мутация ушла — считать это
    // отказом означало бы ретраить успешный PUT и писать в журнал ложный failed.
    const contentType = res.headers && res.headers.get ? res.headers.get("content-type") : null;
    let body; let parseFailed = false;
    try { body = await res.json(); } catch (e) {
      // Обрыв по таймауту на чтении тела — это транспорт, а не «страница логина»:
      // подменять его сообщением про HTML значило бы врать в разборе инцидента.
      if (ac.signal.aborted) throw transportError(kind, e, true);
      parseFailed = true;
    }
    if (parseFailed || (contentType && !String(contentType).toLowerCase().includes("json"))) {
      if (lenientBody) { lastOkTs = now(); return null; }
      lastError = { ts: now(), kind, message: "non-JSON response (страница логина?)" };
      const e = new Error("non-JSON response (страница логина?)"); e.code = "http"; e.status = res.status; throw e;
    }

    lastOkTs = now();
    return body;
  }

  // Справочник статусов: countInWork строит по нему авто-список «в работе»,
  // панель получает его через countInWorkDetailed. kind="load" — это часть подсчёта нагрузки.
  // Кэш (statusCacheSec, дефолт час): состав статусов инсталляции меняется раз в год, а
  // запрос уходил перед КАЖДЫМ подсчётом нагрузки — то есть на каждое назначение с лимитом.
  // force=true — явный клик в панели: там человек ждёт свежий справочник.
  async function fetchStatuses(force = false) {
    if (!force && statusCacheSec > 0 && statusCache && now() - statusCache.ts < statusCacheSec) {
      return statusCache.list;
    }
    const list = parseStatuses(await call("load", `/statuses/`), envClosedSet);
    if (statusCacheSec > 0) statusCache = { ts: now(), list };
    return list;
  }

  // Сырой состав staff: ВСЕ департаменты, без exclude/pilot. Фильтры (они живут в
  // SQLite и правятся в панели) накладываются на чтении — правка списка в панели
  // видна сразу, а не через TTL, и один кэш обслуживает и движок, и панель.
  async function fetchAllStaff() {
    if (staffCacheSec > 0 && staffCache && now() - staffCache.ts < staffCacheSec) {
      return staffCache.list;
    }
    const list = [];
    for (let page = 1; page <= maxPages; page++) {
      const json = await call("staff", `/users/?group_list=${encodeURIComponent(staffGroups)}&page=${page}`);
      list.push(...parseStaff(json, { allDepartments: true, excludeSet: new Set() }));
      const p = json.pagination || {};
      if (!p.total_pages || p.current_page >= p.total_pages) break;
      if (page === maxPages) {
        onWarn(`состав сотрудников оборван на странице ${maxPages} из ${p.total_pages} — часть сотрудников не видна как кандидаты`);
      }
    }
    if (staffCacheSec > 0) staffCache = { ts: now(), list };
    return list;
  }

  // Фильтр по пулу департаментов. Пустой пул = никого (прежняя семантика parseStaff):
  // молча раздавать всем при пустом пуле нельзя — это был бы обратный инцидент к 2026-07-07.
  function byDepartment(list, departmentCsv) {
    const dept = new Set(String(departmentCsv || "").split(",").map((s) => s.trim()).filter(Boolean));
    if (!dept.size) return [];
    return list.filter((u) => u.department.some((d) => dept.has(String(d))));
  }

  // Подсчёт нагрузки. Свежий справочник статусов на КАЖДЫЙ подсчёт (спека 2026-07-06,
  // Подход 1): «в работе» = все статусы минус закрытые — новый статус в HDE не становится
  // невидимой нагрузкой. budget/cooldown пробрасываются (вызывающий кладёт тикет в очередь);
  // прочие ошибки справочника не валят назначение — fallback на env-список
  // HDE_IN_WORK_STATUSES (lastError уже записан внутри call()).
  async function countInWorkDetailed() {
    const { departmentCsv } = resolveFilters();
    if (countCacheSec > 0 && countCache && countCache.key === departmentCsv
        && now() - countCache.ts < countCacheSec) {
      return { counts: countCache.counts, statusesUsed: countCache.statusesUsed, cached: true };
    }
    let statusCsv = inWorkStatuses;
    try {
      const open = (await fetchStatuses()).filter((s) => !s.closed).map((s) => s.id);
      if (open.length) statusCsv = open.join(",");
    } catch (e) {
      if (e.code === "budget" || e.code === "cooldown") throw e;
    }
    const counts = {};
    for (let page = 1; page <= maxPages; page++) {
      const json = await call(
        "load",
        `/tickets/?department_list=${encodeURIComponent(departmentCsv)}&status_list=${encodeURIComponent(statusCsv)}&page=${page}`
      );
      mergeLoad(counts, json);
      const p = json.pagination || {};
      if (!p.total_pages || p.current_page >= p.total_pages) break;
      // Упёрлись в потолок, а страницы ещё есть: нагрузка посчитана НЕ полностью —
      // least_loaded и порог max_in_work тихо врут. Раньше это молчало. Пул из трёх
      // департаментов упирается в maxPages×30 тикетов заметно легче, чем один отдел.
      if (page === maxPages) {
        onWarn(`подсчёт нагрузки оборван на странице ${maxPages} из ${p.total_pages} — цифры «в работе» занижены (departments=${departmentCsv})`);
      }
    }
    const statusesUsed = statusCsv.split(",");
    // Кладём в кэш только при включённом TTL и полностью успешном обходе (budget/429
    // до этой точки бросают исключение — частичный/битый результат в кэш не попадёт).
    if (countCacheSec > 0) countCache = { key: departmentCsv, ts: now(), counts, statusesUsed };
    return { counts, statusesUsed };
  }

  return {
    async getTicket(id) {
      return parseTicket(await call("ticket", `/tickets/${encodeURIComponent(id)}`));
    },
    async listSupportStaff() {
      const { excludeSet, pilotSet, departmentCsv } = resolveFilters();
      let staff = byDepartment(await fetchAllStaff(), departmentCsv)
        .filter((u) => !excludeSet.has(u.id));
      // Пилотный режим: если задан allowlist — назначаем только перечисленным (тихая обкатка в проде).
      if (pilotSet.size) staff = staff.filter(function (u) { return pilotSet.has(u.id); });
      return staff;
    },
    // Полный список сотрудников для выбора в панели: БЕЗ exclude/pilot-фильтра
    // (иначе исключённого нельзя вернуть — его нет в списке). Вызывается только
    // по явному клику в панели; бюджеты и cooldown общего call() действуют.
    async listAllStaff() {
      const { departmentCsv } = resolveFilters();
      return byDepartment(await fetchAllStaff(), departmentCsv);
    },
    // Справочник департаментов для панели (управление пулом). Только по клику.
    async listDepartments() {
      return parseDepartments(await call("staff", `/departments/`));
    },
    // Справочник статусов инсталляции. Бюджеты общего call() действуют.
    // force: клик в панели — человек ждёт свежие данные, а не содержимое часового кэша.
    async listStatuses() {
      return fetchStatuses(true);
    },
    // Закрыт ли статус тикета (список — env HDE_CLOSED_STATUSES). Нужен движку, чтобы
    // не назначать исполнителя на уже закрытую заявку. Неизвестный/пустой статус —
    // НЕ закрыт: ошибиться в сторону «назначить» безопаснее, чем молча потерять заявку.
    isClosedStatus(statusId) {
      return statusId != null && envClosedSet.has(String(statusId));
    },
    async countInWork() {
      return (await countInWorkDetailed()).counts;
    },
    // Для GET /panel/load: counts + какие статусы реально участвовали в подсчёте.
    // Отдельный метод, чтобы не менять сигнатуру countInWork (от неё зависит engine.js).
    countInWorkDetailed,
    // Оптимистичный инкремент нагрузки в кэше после успешного назначения: держит
    // ротацию least_loaded в окне TTL. No-op при холодном/выключенном кэше.
    bumpInWork(userId) {
      if (countCache) {
        const id = String(userId);
        countCache.counts[id] = (countCache.counts[id] || 0) + 1;
      }
    },
    async assignTicket(ticketId, userId) {
      await call("assign", `/tickets/${encodeURIComponent(ticketId)}`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ owner_id: Number(userId) }),
      }, { lenientBody: true });
    },
    snapshot() {
      pruneMinuteCalls(now()); // без этого «зависает» 30/30 на панели, если вызовов давно не было
      return {
        counters: { ...counters },
        minuteWindow: minuteCalls.length, dayCount, cooldownUntil, lastOkTs, lastError,
        budget: { perMin, perDay },
        rateRemaining,
      };
    },
  };
}

// --- parse*: маппинги ответов HDE, правятся по спайку в одном месте ---

// GET /tickets/{id} → {data: {id, owner_id, ...}}; owner_id плоский, 0 = нет исполнителя.
export function parseTicket(json) {
  const d = json.data || json;
  return {
    id: String(d.id),
    ownerId: d.owner_id ? String(d.owner_id) : null,
    title: String(d.title ?? d.subject ?? ""),
    // status_id — строка по спайку («open», «6», «v-processe», «closed»). Нужен, чтобы
    // не назначать исполнителя на закрытую заявку. Нет поля → null = «статус неизвестен».
    statusId: d.status_id != null ? String(d.status_id) : null,
    // department_id приходит ЧИСЛОМ (живьём 2026-09-11: `department_id: 3`,
    // `department_name: "Оборудование"`), приводим к строке, как statusId. Нужен
    // предупреждению pre-SLA: заявку могли перевести в другой отдел за время отсчёта.
    // Нет поля → null = «департамент неизвестен», и это не повод молчать.
    departmentId: d.department_id != null ? String(d.department_id) : null,
  };
}

// GET /users/?group_list=N → {data: [...]}; фильтр по спайку: только активные
// сотрудники (group.type=staff, status=active) из перечисленных департаментов
// (departmentId — csv, у сотрудника department — массив id), не из exclude-списка.
// allDepartments: true — не фильтровать по департаменту вовсе (для кэша сырого состава;
// пул применяется поверх на чтении). Это НЕ то же, что пустой departmentId: тот
// по-прежнему означает «никого», иначе пустой пул молча раздавал бы заявки всем.
export function parseStaff(json, { departmentId, excludeSet, allDepartments = false }) {
  const list = Array.isArray(json.data) ? json.data : [];
  const deptSet = new Set(
    String(departmentId || "").split(",").map((s) => s.trim()).filter(Boolean).map(Number).filter(Number.isFinite)
  );
  const exclude = excludeSet || new Set();
  return list
    .filter((u) => u.group && u.group.type === "staff")
    .filter((u) => u.status === "active")
    .filter((u) => allDepartments || (Array.isArray(u.department) && u.department.some((d) => deptSet.has(Number(d)))))
    .filter((u) => !exclude.has(String(u.id)))
    .map((u) => ({
      id: String(u.id),
      name: `${u.name || ""} ${u.lastname || ""}`.trim(),
      online: u.user_status === "online",
      // Сырой user_status для панели: online | on-hold («В ожидании») | offline.
      // Движок продолжает смотреть только на online — «в ожидании» не кандидат.
      status: u.user_status || "offline",
      department: (Array.isArray(u.department) ? u.department : []).map(String),
    }));
}

// GET /departments/ живьём не проверен: терпим data-массив И data-объект
// (ловушка /tickets/), name строкой и объектом {ru} (как group.name у юзеров).
export function parseDepartments(json) {
  const raw = json && json.data ? json.data : [];
  const list = Array.isArray(raw) ? raw : Object.values(raw);
  return list.map((d) => ({
    id: String(d.id),
    name: typeof d.name === "string" ? d.name : ((d.name && (d.name.ru || Object.values(d.name)[0])) || ""),
  }));
}

// GET /statuses/ — исходный спайк: open=«Открыто», 6=«В ожидании», v-processe=«На удержании»,
// closed=«Выполнено». Формат элементов терпим, как parseDepartments: data-массив И
// data-объект, name строкой и объектом {ru}. Закрытость — по closedSet (env HDE_CLOSED_STATUSES);
// если LIVE-спайк (docs/spike-results.md) нашёл флаг закрытости — добавить его сюда по Task 0 Step 3.
export function parseStatuses(json, closedSet) {
  const raw = json && json.data ? json.data : [];
  const list = Array.isArray(raw) ? raw : Object.values(raw);
  const closed = closedSet || new Set();
  return list.map((s) => ({
    id: String(s.id),
    name: typeof s.name === "string" ? s.name : ((s.name && (s.name.ru || Object.values(s.name)[0])) || ""),
    closed: closed.has(String(s.id)),
  }));
}

// GET /tickets/?department_list=...&status_list=...&page=N → {data: {<id>: {...}}}
// data — ОБЪЕКТ (ключи — id тикетов), не массив (спайк). Считаем по owner_id, пропуская 0/null/undefined.
function mergeLoad(counts, json) {
  const list = Object.values(json.data || {});
  for (const t of list) {
    const ownerId = t.owner_id;
    if (ownerId) {
      const id = String(ownerId);
      counts[id] = (counts[id] || 0) + 1;
    }
  }
}
