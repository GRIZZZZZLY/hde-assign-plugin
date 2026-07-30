// Импорт табеля смен из Google-таблицы. Здесь И чистый разбор (CSV, список листов,
// раскладка табеля), И единственная точка исходящих вызовов к docs.google.com —
// по образцу hde.js для HDE. Сеть отделена от разбора: парсер тестируется на
// зафиксированных фрагментах реальных ответов, без моков fetch.

// Минимальный RFC4180: /export отдаёт поля без кавычек, /gviz — все в кавычках,
// парсер обязан есть оба формата (см. docs/superpowers/specs, «Живые факты»).
export function parseCsv(text) {
  const rows = [];
  let row = [], field = "", quoted = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (quoted) {
      if (c === '"') {
        if (text[i + 1] === '"') { field += '"'; i++; } else quoted = false;
      } else field += c;
    } else if (c === '"') quoted = true;
    else if (c === ",") { row.push(field); field = ""; }
    else if (c === "\n") { row.push(field); rows.push(row); row = []; field = ""; }
    else if (c !== "\r") field += c;
  }
  if (field !== "" || row.length) { row.push(field); rows.push(row); }
  return rows;
}

// Строковый литерал из инлайн-скрипта htmlview: \uXXXX и \/ → нормальные символы.
function unescapeJsString(s) {
  return String(s)
    .replace(/\\u([0-9a-fA-F]{4})/g, (_, h) => String.fromCharCode(parseInt(h, 16)))
    .replace(/\\(.)/g, "$1");
}

// Карта «имя листа → gid» из /htmlview. Нужна потому, что обращаться к листу по
// имени нельзя: gviz с параметром sheet=<имя> живьём отдал ЧУЖОЙ лист (проверено
// 2026-07-30), а gid нового месяца заранее неизвестен.
const TAB_RE = /items\.push\(\{name:\s*"((?:[^"\\]|\\.)*)",\s*pageUrl:\s*"((?:[^"\\]|\\.)*)"/g;
export function parseTabs(html) {
  const out = [];
  for (const m of String(html).matchAll(TAB_RE)) {
    const name = unescapeJsString(m[1]).trim(); // у живого июльского листа в имени хвостовой пробел
    const gid = (unescapeJsString(m[2]).match(/[?&]gid=(\d+)/) || [])[1];
    if (name && gid) out.push({ name, gid });
  }
  return out;
}

export const RU_MONTHS = [
  "январь", "февраль", "март", "апрель", "май", "июнь",
  "июль", "август", "сентябрь", "октябрь", "ноябрь", "декабрь",
];

function normName(s) { return String(s).toLowerCase().replace(/\s+/g, " ").trim(); }

// Лист месяца по шаблону имени. Ноль совпадений — отказ (это и есть сигнал «график
// на новый месяц не заведён»); больше одного — тоже отказ: угадывать, какой из двух
// листов настоящий, нельзя, иначе импорт затрёт месяц данными черновика.
export function tabForMonth(tabs, month, pattern = "Расписание {month} {year}") {
  const mi = Number(String(month).slice(5, 7)) - 1;
  if (!(mi >= 0 && mi < 12)) return { error: `невалидный месяц: ${month}` };
  // Пустая карта листов неоднозначна: закрытая таблица тоже отдаёт 200 + HTML (та же
  // ловушка «страница логина», что у HDE), просто без items.push — parseTabs вернёт [].
  // Без этой развилки админ читал бы «лист не найден» и чинил бы шаблон имени, хотя
  // проблема в доступе к таблице.
  if (!tabs || !tabs.length) {
    return { error: "таблица недоступна анонимно или в ней нет листов" };
  }
  const want = normName(String(pattern)
    .replace("{month}", RU_MONTHS[mi])
    .replace("{year}", String(month).slice(0, 4)));
  const hits = tabs.filter((t) => normName(t.name) === want);
  if (!hits.length) return { error: `лист «${want}» не найден в таблице` };
  if (hits.length > 1) return { error: `листов «${want}» больше одного (${hits.length})` };
  return { gid: String(hits[0].gid) };
}

const DATE_RE = /^(\d{2})\.(\d{2})\.(\d{4})$/;
// Интервал часов: скобки не обязательны, минуты опциональны («08-20», «09:30-18:30»).
const RANGE_RE = /(\d{1,2})(?::(\d{2}))?\s*[-–]\s*(\d{1,2})(?::(\d{2}))?/;
const RANGE_ALL_RE = /\d{1,2}(?::\d{2})?\s*[-–]\s*\d{1,2}(?::\d{2})?/g;

function hhmm(h, m) {
  const H = Number(h), M = Number(m || 0);
  if (!(H >= 0 && H <= 23 && M >= 0 && M <= 59)) return null;
  return String(H).padStart(2, "0") + ":" + String(M).padStart(2, "0");
}

// Разбор одной ячейки. Мягкий: непонятное не пишется, но и не роняет импорт —
// состав непонятого уезжает в report и виден в предпросмотре.
function parseCell(raw, internship) {
  const v = String(raw ?? "").replace(/\s+/g, " ").trim();
  if (!v) return { kind: "none" };
  const low = v.toLowerCase();
  // Два интервала в одной ячейке («П (09-18) и ( 21-07» — такая в живом листе есть):
  // угадывать, какой из них рабочий, нельзя. Считаем по «свободному» шаблону, потому
  // что у второго интервала в этой ячейке нет закрывающей скобки.
  const found = v.match(RANGE_ALL_RE) || [];
  if (found.length > 1) return { kind: "ambiguous" };
  if (found.length === 1) {
    const m = v.match(RANGE_RE);
    const start = hhmm(m[1], m[2]), end = hhmm(m[3], m[4]);
    return start && end ? { kind: "shift", start, end } : { kind: "unrecognized" };
  }
  // Правило «пн-пт» из легенды листа в коде не дублируется: выходные стажёра в самом
  // листе уже помечены day|time off, и текст ячейки главнее легенды.
  if (low === "стажировка") return { kind: "shift", start: internship.start, end: internship.end };
  if (low === "отпуск" || low === "больничный") return { kind: "vacation" };
  if (low === "day|time off") return { kind: "none" };
  return { kind: "unrecognized" };
}

function parseInternship(spec) {
  const m = String(spec || "").match(RANGE_RE);
  const start = m && hhmm(m[1], m[2]), end = m && hhmm(m[3], m[4]);
  return { start: start || "09:00", end: end || "18:00" };
}

// Раскладка листа: строка данных = дата DD.MM.YYYY в колонке A (итог «Раб.дн. в мес.»
// и строки-легенда под таблицей отваливаются сами), шапка = последняя непустая строка
// выше первой строки данных, сотрудники — её ячейки от колонки C.
export function parseTimesheet(rows, { internshipHours = "09:00-18:00" } = {}) {
  const internship = parseInternship(internshipHours);
  const empty = { month: "", names: [], cells: [], report: { foreignRows: [], ambiguous: [], unrecognized: [] } };
  const isData = (r) => DATE_RE.test(String((r && r[0]) ?? "").trim());
  const firstData = (rows || []).findIndex(isData);
  if (firstData < 0) return { ...empty, report: { ...empty.report, error: "в листе нет строк с датой DD.MM.YYYY" } };

  let header = null;
  for (let i = firstData - 1; i >= 0; i--) {
    if ((rows[i] || []).some((c, idx) => idx >= 2 && String(c ?? "").trim())) { header = rows[i]; break; }
  }
  if (!header) return { ...empty, report: { ...empty.report, error: "не найдена строка-шапка с именами" } };

  const names = [], colName = new Map();
  for (let col = 2; col < header.length; col++) {
    const name = String(header[col] ?? "").replace(/\s+/g, " ").trim();
    if (!name) continue;
    names.push(name);
    colName.set(col, name);
  }

  // Месяц — мода месяцев дат колонки A: подпись в шапке врёт (в живом июльском листе
  // A2 = «Июнь 2026»), имя листа тоже не источник истины.
  const dataRows = rows.filter(isData);
  const tally = new Map();
  for (const r of dataRows) {
    const m = String(r[0]).trim().match(DATE_RE);
    const key = `${m[3]}-${m[2]}`;
    tally.set(key, (tally.get(key) || 0) + 1);
  }
  const month = [...tally.entries()].sort((a, b) => b[1] - a[1])[0][0];

  const cells = [], report = { foreignRows: [], ambiguous: [], unrecognized: [] };
  for (const r of dataRows) {
    const m = String(r[0]).trim().match(DATE_RE);
    const date = `${m[3]}-${m[2]}-${m[1]}`;
    if (!date.startsWith(month + "-")) { report.foreignRows.push(String(r[0]).trim()); continue; }
    for (const [col, name] of colName) {
      const value = String(r[col] ?? "").replace(/\s+/g, " ").trim();
      const c = parseCell(value, internship);
      if (c.kind === "none") continue;
      if (c.kind === "ambiguous") { report.ambiguous.push({ name, date, value }); continue; }
      if (c.kind === "unrecognized") { report.unrecognized.push({ name, date, value }); continue; }
      cells.push(c.kind === "vacation"
        ? { name, date, type: "vacation", start: null, end: null }
        : { name, date, type: "shift", start: c.start, end: c.end });
    }
  }
  return { month, names, cells, report };
}

// Имя из шапки → HDE userId по настройке. Кого нет в маппинге — в unmapped: так лист
// с колонками чужой команды фильтруется без отдельной настройки.
// Два разных источника могут схлопнуться в один (userId, date): дубль фамилии в шапке
// листа ИЛИ два ключа sheet_name_map на один id — оба выглядят одинаково после
// резолва имени в id. Ловим здесь, а не по UNIQUE-ошибке SQLite при записи (PK
// shifts — (user_id, date)): первую ячейку оставляем как есть, дубль уходит в
// duplicates и НЕ роняет разбор — непонятая/кривая ячейка не должна стоить импорта.
export function mapToShifts(cells, nameMap) {
  const byNorm = new Map(Object.entries(nameMap || {}).map(([k, v]) => [normName(k), String(v)]));
  const shifts = [], unmapped = new Set(), seen = new Set(), duplicates = [];
  for (const c of cells || []) {
    const userId = byNorm.get(normName(c.name));
    if (!userId) { unmapped.add(c.name); continue; }
    const key = userId + "|" + c.date;
    if (seen.has(key)) { duplicates.push({ userId, date: c.date, name: c.name }); continue; }
    seen.add(key);
    shifts.push({ userId, date: c.date, type: c.type, start: c.start, end: c.end });
  }
  return { shifts, unmapped: [...unmapped], duplicates };
}

// spreadsheetId, а не URL: снаружи URL не принимается вообще, иначе endpoint панели
// стал бы SSRF-примитивом (бекенд ходит из прод-сети).
export const SHEET_ID_RE = /^[A-Za-z0-9_-]{20,60}$/;
const GID_RE = /^\d{1,20}$/;
const BASE = "https://docs.google.com/spreadsheets/d";

export function createSheets({ fetchImpl = fetch, timeoutMs = 10000, maxBytes = 2000000 } = {}) {
  async function get(url, { expectCsv = false } = {}) {
    const ac = new AbortController();
    // Таймаут локальный: таймер живёт только внутри запроса и снимается в finally —
    // «новых таймеров в процессе» это не создаёт (event loop не держится).
    const timer = setTimeout(() => ac.abort(), timeoutMs);
    try {
      const r = await fetchImpl(url, { redirect: "follow", signal: ac.signal });
      const type = String((r.headers && r.headers.get("content-type")) || "");
      if (!r.ok) throw new Error(`источник ответил HTTP ${r.status}`);
      const body = await r.text();
      if (body.length > maxBytes) throw new Error(`ответ слишком велик (${body.length} байт)`);
      // Ловушка «страница логина», та же, что у HDE: на закрытую таблицу Google отдаёт
      // HTML, а не 403 — без этой проверки в парсер уехал бы HTML и месяц обнулился бы.
      if (expectCsv && !/text\/csv/i.test(type)) {
        throw new Error(`вместо CSV пришёл ${type || "неизвестный тип"} — таблица недоступна анонимно?`);
      }
      return body;
    } finally {
      clearTimeout(timer);
    }
  }
  function checkId(sheetId) {
    if (!SHEET_ID_RE.test(String(sheetId || ""))) throw new Error("невалидный sheet_id");
  }
  return {
    async listTabs(sheetId) {
      checkId(sheetId);
      return parseTabs(await get(`${BASE}/${sheetId}/htmlview`));
    },
    async fetchCsv(sheetId, gid) {
      checkId(sheetId);
      if (!GID_RE.test(String(gid || ""))) throw new Error("невалидный gid");
      return get(`${BASE}/${sheetId}/export?format=csv&gid=${gid}`, { expectCsv: true });
    },
  };
}
