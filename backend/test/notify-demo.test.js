// Демка panel/notify-demo.html — производный артефакт: в неё вклеивается РЕАЛЬНЫЙ скрипт
// боевого panel/notify.html. Тест ловит «правили боевой файл, а демку не пересобрали» —
// тот же класс ошибки, что у panel/plugin.plain.html, только там его ловит глаз ревьюера.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildDemo } from "../../panel/build-demo.mjs";

const tpl = readFileSync(new URL("../../panel/notify-demo.tpl.html", import.meta.url), "utf8");
const notify = readFileSync(new URL("../../panel/notify.html", import.meta.url), "utf8");
const built = readFileSync(new URL("../../panel/notify-demo.html", import.meta.url), "utf8");

// Сверка идёт по содержимому, а не по байтам: у репозитория core.autocrlf=true и нет
// .gitattributes, поэтому после checkout переводы строк в рабочей копии могут отличаться
// от тех, с которыми файл собирали. Байтовое сравнение падало бы при каждом переключении
// веток на Windows и молча приучало бы «просто пересобрать» — а тест заведён ловить
// ДРУГОЕ: правку боевого файла без пересборки демки. Она видна и после нормализации.
function sameContent(a, b) {
  return a.replace(/\r\n/g, "\n") === b.replace(/\r\n/g, "\n");
}

test("panel/notify-demo.html пересобран из текущего notify.html", () => {
  assert.ok(
    sameContent(buildDemo(tpl, notify), built),
    "запустите: node panel/build-demo.mjs — демка отстала от боевого файла"
  );
});

test("в демке лежит боевой код, а не копия", () => {
  const out = buildDemo(tpl, notify);
  assert.ok(out.includes("renderSlaToast"), "функции боевого плагина на месте");
  assert.ok(out.includes("beepSla"));
  assert.ok(!out.includes("<!-- NOTIFY_SCRIPT -->"), "маркер заменён");
});

test("шим окружения HDE на месте — иначе боевой bootstrap не стартует", () => {
  const out = buildDemo(tpl, notify);
  assert.ok(/"currentUser"\s*:\s*\{[^}]*"userId"/.test(out), "id агента, который ищет плагин");
  assert.ok(out.includes("function EventSource"), "фейковый поток, которым кнопки подают события");
  assert.ok(out.includes("API_BASE"), "переменные плагина");
});

// Латентная ловушка String.prototype.replace: в СТРОКЕ замены $& подставляет само
// совпадение, $' — хвост строки, $` — начало. В боевом плагине долларов сейчас нет,
// поэтому дефект не проявлялся, но появился бы молча при первой же правке с ними —
// в демку уехал бы искажённый код, а сверка «демка пересобрана» продолжала бы проходить.
test("доллары в коде плагина вставляются дословно (замена функцией, а не строкой)", () => {
  const src = "<script>var s = \"$&\" + \"$'\" + \"$`\" + \"$$\";</script>";
  const out = buildDemo("<html><!-- NOTIFY_SCRIPT --></html>", src);
  assert.ok(out.includes("var s = \"$&\" + \"$'\" + \"$`\" + \"$$\";"), "код доехал байт-в-байт");
});

test("собранная демка синтаксически валидна", () => {
  const out = buildDemo(tpl, notify);
  const dir = mkdtempSync(join(tmpdir(), "hde-demo-"));
  try {
    const re = /<script>([\s\S]*?)<\/script>/g;
    let m, n = 0;
    while ((m = re.exec(out))) {
      const f = join(dir, `blk${++n}.js`);
      writeFileSync(f, m[1]);
      execFileSync(process.execPath, ["--check", f], { stdio: "pipe" });
    }
    assert.ok(n >= 2, "как минимум шим и боевой скрипт");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
