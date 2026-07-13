import { test } from "node:test";
import assert from "node:assert/strict";
import { createStats, classifyRequest, renderStatsHtml } from "../src/stats.js";

test("classifyRequest: категории", () => {
  assert.equal(classifyRequest("POST", "/webhook"), "webhook");
  assert.equal(classifyRequest("GET", "/panel/state"), "panel");
  assert.equal(classifyRequest("PATCH", "/panel/settings"), "panel");
  assert.equal(classifyRequest("GET", "/health"), "health");
  assert.equal(classifyRequest("GET", "/nope"), "other");
  // Guard against regression to the old nginx-stripped-prefix path.
  assert.equal(classifyRequest("POST", "/assign/webhook"), "other");
});

test("stats: totals и скользящие окна час/сутки", () => {
  let t = 1000;
  const s = createStats(() => t);
  s.record("webhook");
  t += 3700; // вылетает из часового окна
  s.record("webhook");
  s.record("panel");
  const snap = s.snapshot();
  assert.equal(snap.totals.webhook, 2);
  assert.equal(snap.hour.webhook, 1);
  assert.equal(snap.day.webhook, 2);
  assert.equal(snap.hour.panel, 1);
});

test("stats: массовое устаревание не искажает окна (компакция)", () => {
  let t = 1000;
  const s = createStats(() => t);
  // Бурст в один и тот же ts, затем перемотка за пределы суток.
  for (let i = 0; i < 5000; i++) s.record("webhook");
  t += 90000; // > 86400 — весь бурст должен «протухнуть»
  s.record("panel");
  s.record("webhook");
  const snap = s.snapshot();
  assert.equal(snap.totals.webhook, 5001); // totals копятся всегда
  assert.equal(snap.day.webhook, 1);        // старый бурст выпал из суток
  assert.equal(snap.day.panel, 1);
  assert.equal(snap.hour.webhook, 1);
  assert.equal(snap.hour.panel, 1);
});

test("renderStatsHtml: отдаёт html с бюджетом HDE", () => {
  const s = createStats(() => 1000);
  const html = renderStatsHtml(s.snapshot(), {
    counters: { ticket: 1, staff: 2, load: 0, assign: 1, denied: 0 },
    minuteWindow: 0, dayCount: 4, cooldownUntil: 0, lastOkTs: 999, lastError: null,
    budget: { perMin: 30, perDay: 1000 },
  });
  assert.ok(html.includes("4"));
  assert.ok(html.toLowerCase().includes("<html") || html.includes("<table"));
});

test("renderStatsHtml: экранирует HDE ошибки (XSS defense)", () => {
  const s = createStats(() => 1000);
  const html = renderStatsHtml(s.snapshot(), {
    counters: { ticket: 1, staff: 2, load: 0, assign: 1, denied: 0 },
    minuteWindow: 0, dayCount: 4, cooldownUntil: 0, lastOkTs: 999,
    lastError: { ts: 999, kind: "hde", message: "<script>alert(1)</script> & «ошибка»" },
    budget: { perMin: 30, perDay: 1000 },
  });
  // raw tag should be escaped, not present as-is
  assert.ok(!html.includes("<script>alert(1)</script>"), "raw script tag should not be present");
  // escaped form should be present
  assert.ok(html.includes("&lt;script&gt;"), "escaped tag should be present");
});
