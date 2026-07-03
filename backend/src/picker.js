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
