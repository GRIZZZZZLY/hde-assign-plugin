// Счётчики входящих запросов к нашему бекенду + html-страница /stats.
// Тот же формат «за час/за сутки», каким доказывали HDE безопасность таймера.

export function createStats(now = () => Math.floor(Date.now() / 1000)) {
  const startedTs = now();
  const events = []; // {ts, cat}, храним сутки
  let head = 0;      // индекс первого «живого» события; протухшие слева не удаляем поштучно
  const totals = {};
  return {
    record(cat) {
      const ts = now();
      events.push({ ts, cat });
      totals[cat] = (totals[cat] || 0) + 1;
      // Протухшие события отсекаем сдвигом head (амортизированно O(1)), а не events.shift()
      // (O(n) на вызов — бурст вебхуков при инциденте иначе блокирует событийный цикл на секунды).
      while (head < events.length && events[head].ts <= ts - 86400) head++;
      // Периодическая компакция: один slice, когда мёртвый префикс перевесил живой хвост.
      if (head > 4096 && head * 2 > events.length) {
        events.splice(0, head);
        head = 0;
      }
    },
    snapshot() {
      const ts = now();
      const hour = {}, day = {};
      for (let i = head; i < events.length; i++) {
        const e = events[i];
        if (e.ts > ts - 86400) day[e.cat] = (day[e.cat] || 0) + 1;
        if (e.ts > ts - 3600) hour[e.cat] = (hour[e.cat] || 0) + 1;
      }
      return { totals: { ...totals }, hour, day, startedTs };
    },
  };
}

// Категория по методу и пути. Путь /webhook сюда не попадает: категорию вебхука пишет
// сам обработчик в app.js, потому что она зависит от поля event в теле («webhook» —
// раздача, «webhook_sla» — pre-SLA), а тело на уровне middleware ещё не разобрано.
// Отображение /webhook → webhook оставлено верным на случай прямого вызова функции.
export function classifyRequest(method, path) {
  if (path.startsWith("/webhook")) return "webhook";
  if (path.startsWith("/panel")) return "panel";
  if (path === "/health") return "health";
  return "other";
}

// Экранируем только свободный текст (ошибки HDE) — категории и числа безопасны по построению.
function escHtml(s) {
  return String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

export function renderStatsHtml(snap, hdeSnap) {
  // webhook_sla в списке «всегда показываем» вместе с остальными: строка с нулём — это
  // ответ на вопрос «правила pre-SLA вообще включили?», а появляющаяся только после
  // первого события строка такого ответа не даёт.
  const cats = [...new Set([...Object.keys(snap.totals), "webhook", "webhook_sla", "panel", "health"])].sort();
  const row = (c) => `<tr><td>${c}</td><td>${snap.hour[c] || 0}</td><td>${snap.day[c] || 0}</td><td>${snap.totals[c] || 0}</td></tr>`;
  const h = hdeSnap || {};
  const hc = h.counters || {};
  const err = h.lastError ? `${new Date(h.lastError.ts * 1000).toISOString()} [${escHtml(h.lastError.kind)}] ${escHtml(h.lastError.message)}` : "—";
  return `<!doctype html><html><head><meta charset="utf-8"><title>hde-assign stats</title>
<style>body{font:14px/1.5 system-ui;margin:2em}table{border-collapse:collapse}td,th{border:1px solid #ccc;padding:4px 10px}</style></head><body>
<h2>Входящие (наш бекенд)</h2>
<table><tr><th>категория</th><th>час</th><th>сутки</th><th>всего</th></tr>${cats.map(row).join("")}</table>
<h2>Исходящие в HDE API</h2>
<table>
<tr><th>ticket</th><th>staff</th><th>load</th><th>assign</th><th>отказано (бюджет)</th></tr>
<tr><td>${hc.ticket || 0}</td><td>${hc.staff || 0}</td><td>${hc.load || 0}</td><td>${hc.assign || 0}</td><td>${hc.denied || 0}</td></tr>
</table>
<p>за минуту: ${h.minuteWindow || 0} / ${h.budget ? h.budget.perMin : "?"} · за сутки: ${h.dayCount || 0} / ${h.budget ? h.budget.perDay : "?"}</p>
<p>cooldown до: ${h.cooldownUntil ? new Date(h.cooldownUntil * 1000).toISOString() : "нет"} · последний успешный вызов: ${h.lastOkTs ? new Date(h.lastOkTs * 1000).toISOString() : "не было"}</p>
<p>последняя ошибка HDE: ${err}</p>
<p>аптайм с: ${new Date(snap.startedTs * 1000).toISOString()}</p>
</body></html>`;
}
