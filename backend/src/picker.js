// Оба алгоритма — чистые функции над списком онлайн-кандидатов.
// Финальный тай-брейк по id — чтобы выбор был детерминированным в тестах и в проде.

export function pickRoundRobin(candidates, lastMap) {
  if (!candidates.length) return null;
  return [...candidates].sort(
    (a, b) => (lastMap[a.id] || 0) - (lastMap[b.id] || 0) || String(a.id).localeCompare(String(b.id))
  )[0];
}

export function pickLeastLoaded(candidates, counts, lastMap) {
  if (!candidates.length) return null;
  return [...candidates].sort(
    (a, b) =>
      (counts[a.id] || 0) - (counts[b.id] || 0) ||
      (lastMap[a.id] || 0) - (lastMap[b.id] || 0) ||
      String(a.id).localeCompare(String(b.id))
  )[0];
}

// Вариант 3: справедливость по числу назначений за окно (не по «в работе»).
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
  return [...pool].sort(
    (a, b) =>
      (dayCounts[a.id] || 0) - (dayCounts[b.id] || 0) ||
      (lastMap[a.id] || 0) - (lastMap[b.id] || 0) ||
      String(a.id).localeCompare(String(b.id))
  )[0];
}
