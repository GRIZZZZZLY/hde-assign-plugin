// Все алгоритмы — чистые функции над списком онлайн-кандидатов.
// Финальный тай-брейк по id — чтобы выбор был детерминированным в тестах и в проде.
// Вместо копии+сортировки (O(n log n) ради одного минимума) — линейный проход (O(n), 0 доп. памяти).

// Выбирает элемент с минимальным ключом cmp (a,b)<0 ⇔ a раньше b.
function pickMin(candidates, cmp) {
  if (!candidates.length) return null;
  let best = candidates[0];
  for (let i = 1; i < candidates.length; i++) {
    if (cmp(candidates[i], best) < 0) best = candidates[i];
  }
  return best;
}

export function pickLeastLoaded(candidates, counts, lastMap) {
  return pickMin(candidates, (a, b) =>
    (counts[a.id] || 0) - (counts[b.id] || 0) ||
    (lastMap[a.id] || 0) - (lastMap[b.id] || 0) ||
    String(a.id).localeCompare(String(b.id))
  );
}

// Варианты 1 и 3: справедливость по числу назначений за окно (не по «в работе»).
// Отличаются ТОЛЬКО окном счёта, поэтому выбор кандидата здесь один на оба:
// Вариант 3 считает с полуночи МСК, Вариант 1 — с начала смены последнего вышедшего.
// При равных счётчиках тай-брейк по давности и есть прежняя раздача «по кругу».
// Кулдаун — мягкий: недавно получивший уступает, но если в кулдауне все —
// не блокирует поток, берём из полного списка.
export function pickFairDaily(candidates, dayCounts, lastMap, opts = {}) {
  if (!candidates.length) return null;
  const { cooldownSec = 0, now = 0 } = opts;
  let pool = candidates;
  if (cooldownSec > 0) {
    const fresh = candidates.filter((c) => now - (lastMap[c.id] || 0) >= cooldownSec);
    if (fresh.length) pool = fresh;
  }
  return pickMin(pool, (a, b) =>
    (dayCounts[a.id] || 0) - (dayCounts[b.id] || 0) ||
    (lastMap[a.id] || 0) - (lastMap[b.id] || 0) ||
    String(a.id).localeCompare(String(b.id))
  );
}

// Канальный фильтр: сотрудник из channel_tg_only не получает заявки прочих каналов,
// из channel_other_only — не получает Telegram. Кто не в списках — получает всё
// (безопасный выкат: пока админ никого не настроил, поведение не меняется).
// Незнакомый или отсутствующий канал → фильтр не применяем: потерять заявку хуже,
// чем раздать её не тому (см. спеку §4).
export function filterByChannel(candidates, policy, ticketChannel) {
  if (ticketChannel !== "tg" && ticketChannel !== "other") return candidates;
  const tgOnly = (policy && policy.tgOnly) || new Set();
  const otherOnly = (policy && policy.otherOnly) || new Set();
  const banned = ticketChannel === "tg" ? otherOnly : tgOnly;
  return candidates.filter((c) => !banned.has(String(c.id)));
}

// Мягкий кулдаун на звонки: недавно получивший звонок уступает, но если в кулдауне
// оказались все — не блокируем поток (та же механика, что у pickFairDaily).
// Применяется вызывающим только при kind === 'call'.
export function filterCallCooldown(candidates, lastCallMap, opts = {}) {
  const { cooldownSec = 0, now = 0 } = opts;
  if (cooldownSec <= 0 || !candidates.length) return candidates;
  const fresh = candidates.filter((c) => now - (lastCallMap[c.id] || 0) >= cooldownSec);
  return fresh.length ? fresh : candidates;
}
