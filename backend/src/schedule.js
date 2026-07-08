// Рабочее окно распределения. Чистые функции без состояния (как picker.js).
// Настройка живёт в settings.schedule JSON'ом: {enabled, tz, days, start, end}.
// Здесь — МЯГКИЙ разбор для движка: любые битые данные → null → «окна нет, 24/7»
// (движок не должен останавливаться из-за мусора в настройке).
// Строгая валидация ввода — в app.js (PATCH /panel/settings).

const HHMM = /^([01]\d|2[0-3]):[0-5]\d$/;

export const SCHEDULE_TZ = "Europe/Moscow"; // МСК, UTC+3, без DST — единственная поддерживаемая зона

export function parseSchedule(raw) {
  if (!raw) return null;
  let v;
  try { v = JSON.parse(raw); } catch { return null; }
  if (!v || typeof v !== "object" || v.enabled !== true) return null;
  const days = Array.isArray(v.days) ? v.days.map(Number) : [];
  if (!days.length || days.some((d) => !Number.isInteger(d) || d < 1 || d > 7)) return null;
  const start = String(v.start ?? ""), end = String(v.end ?? "");
  // start < end — окно через полночь не поддерживается (осознанно, см. спеку).
  if (!HHMM.test(start) || !HHMM.test(end) || start >= end) return null;
  return { tz: SCHEDULE_TZ, days, start, end };
}

// День недели и «HH:MM» вычисляются в зоне расписания через Intl — TZ сервера
// ни на что не влияет. hourCycle h23: иначе en-US с hour12:false даёт «24:00».
const ISO_DAY = { Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6, Sun: 7 };

export function withinSchedule(sched, nowTs) {
  if (!sched) return true; // расписание не задано/выключено/битое → 24/7
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: sched.tz, weekday: "short", hour: "2-digit", minute: "2-digit", hourCycle: "h23",
  }).formatToParts(new Date(nowTs * 1000));
  const get = (type) => (parts.find((p) => p.type === type) || {}).value || "";
  const day = ISO_DAY[get("weekday")];
  const hhmm = get("hour") + ":" + get("minute");
  // Сравнение строк «HH:MM» корректно: обе стороны с ведущими нулями.
  return sched.days.includes(day) && sched.start <= hhmm && hhmm < sched.end;
}
