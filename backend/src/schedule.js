// Табель смен: чистые функции «в смене ли сейчас» (onShiftAt) и MSK-календарь.
// Здесь — МЯГКИЙ разбор ячеек для движка (мусор → ячейка игнорируется);
// строгая валидация ввода — normalizeShifts в app.js (PUT /panel/schedule).

const HHMM = /^([01]\d|2[0-3]):[0-5]\d$/;

export const SCHEDULE_TZ = "Europe/Moscow"; // МСК, UTC+3, без DST — единственная поддерживаемая зона

// МСК = UTC+3 без DST: дата/время получаются сдвигом ts, TZ сервера не участвует.
// Согласовано с MSK-логикой дневного счётчика Варианта 3 (engine.js импортирует отсюда).
export const MSK_OFFSET_SEC = 3 * 3600;

export function mskDateStr(ts) {
  return new Date((ts + MSK_OFFSET_SEC) * 1000).toISOString().slice(0, 10);
}
export function mskMonthStr(ts) {
  return mskDateStr(ts).slice(0, 7);
}
export function mskHhmm(ts) {
  return new Date((ts + MSK_OFFSET_SEC) * 1000).toISOString().slice(11, 16);
}
// Первое число прошлого месяца — граница ретенции смен (чистка по месяцам, не по 7 дням:
// иначе стёрлось бы начало текущего месяца и сломался признак «есть график в месяце»).
export function prevMonthStartStr(ts) {
  const d = new Date((ts + MSK_OFFSET_SEC) * 1000);
  const y = d.getUTCFullYear(), m = d.getUTCMonth(); // m: 0..11
  const py = m === 0 ? y - 1 : y, pm = m === 0 ? 12 : m;
  return `${py}-${String(pm).padStart(2, "0")}-01`;
}

// Ячейка пригодна как смена: не отпуск и оба времени валидны. Мягкий разбор — мусор
// в БД (не HH:MM) выключает ячейку, но не роняет движок (строгая проверка — на PUT).
function usableShift(s) {
  return !!(s && s.type !== "vacation" && HHMM.test(String(s.start || "")) && HHMM.test(String(s.end || "")));
}

// Начало смены в секундах от полуночи МСК; -1 — ячейка не смена (отпуск/пусто) или
// время кривое. Разбор мягкий, как в onShiftAt: мусор выключает ячейку, а не роняет движок.
export function shiftStartSec(cell) {
  if (!usableShift(cell)) return -1;
  return (+cell.start.slice(0, 2)) * 3600 + (+cell.start.slice(3, 5)) * 60;
}

// «В смене сейчас»: сегодняшняя ячейка (обычная: start<=t<end; ночная end<=start:
// от start до полуночи) ИЛИ хвост вчерашней ночной (до её end). Ячейки могут быть null.
export function onShiftAt(shiftToday, shiftYesterday, nowTs) {
  const hhmm = mskHhmm(nowTs);
  if (usableShift(shiftToday)) {
    const { start, end } = shiftToday;
    if (end > start ? (start <= hhmm && hhmm < end) : hhmm >= start) return true;
  }
  if (usableShift(shiftYesterday) && shiftYesterday.end <= shiftYesterday.start && hhmm < shiftYesterday.end) return true;
  return false;
}
