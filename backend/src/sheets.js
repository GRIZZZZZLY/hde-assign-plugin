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
  const want = normName(String(pattern)
    .replace("{month}", RU_MONTHS[mi])
    .replace("{year}", String(month).slice(0, 4)));
  const hits = (tabs || []).filter((t) => normName(t.name) === want);
  if (!hits.length) return { error: `лист «${want}» не найден в таблице` };
  if (hits.length > 1) return { error: `листов «${want}» больше одного (${hits.length})` };
  return { gid: String(hits[0].gid) };
}
