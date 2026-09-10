// Генератор panel/notify-demo.html — автономной тестовой страницы уведомлений.
//
// Запуск (из любой директории):  node panel/build-demo.mjs
//
// Править нужно ТОЛЬКО panel/notify-demo.tpl.html (панель кнопок и шим окружения HDE).
// Сам код уведомлений в демку не копируется, а вклеивается из боевого panel/notify.html:
// пока демка несла копию, она расходилась с боевым файлом при каждой правке, а именно
// на ней проверяют глазами и ушами то, чего не видит node:test (вёрстка, звук, анимация).
//
// Результат производный и перезаписывается целиком; правка в нём потеряется. Сверку
// «демка не отстала» держит backend/test/notify-demo.test.js.

import { readFileSync, writeFileSync, mkdtempSync, rmSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";

const MARKER = "<!-- NOTIFY_SCRIPT -->";

// Вырезаем ПОСЛЕДНИЙ <script> боевого файла: это и есть весь плагин (в notify.html он
// один, но жадный поиск последнего устойчив к появлению вспомогательных блоков выше).
export function extractScript(notifySrc) {
  const re = /<script>([\s\S]*?)<\/script>/g;
  let m, last = null;
  while ((m = re.exec(notifySrc))) last = m[1];
  if (last === null) throw new Error("в panel/notify.html не найден <script> — сборка сломана");
  return last;
}

export function buildDemo(tplSrc, notifySrc) {
  if (!tplSrc.includes(MARKER)) throw new Error(`в шаблоне нет маркера ${MARKER}`);
  // Замена ФУНКЦИЕЙ, а не строкой, и это не стилистика: в строке замены $& подставляет
  // само совпадение, $' — хвост, $` — начало, $$ — доллар. Один доллар в боевом коде
  // плагина — и в демку молча уехал бы искажённый скрипт. Функция отдаёт текст дословно.
  const script = `<script>\n${extractScript(notifySrc)}\n</script>`;
  return tplSrc.replace(MARKER, () => script);
}

function checkScripts(html) {
  const dir = mkdtempSync(join(tmpdir(), "hde-demo-"));
  try {
    const re = /<script>([\s\S]*?)<\/script>/g;
    let m, n = 0;
    while ((m = re.exec(html))) {
      const file = join(dir, `blk${++n}.js`);
      writeFileSync(file, m[1]);
      execFileSync(process.execPath, ["--check", file], { stdio: "pipe" });
    }
    if (n < 2) throw new Error("в результате меньше двух <script> — шим или боевой код потерян");
    return n;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

// Прямой запуск, а не импорт из теста: при импорте argv[1] — путь тест-раннера.
// Сравнение по имени файла, а не по URL: на Windows разделители путей расходятся.
if (String(process.argv[1] || "").replace(/\\/g, "/").endsWith("/build-demo.mjs")) {
  const TPL = new URL("notify-demo.tpl.html", import.meta.url);
  const SRC = new URL("notify.html", import.meta.url);
  const OUT = new URL("notify-demo.html", import.meta.url);
  const out = buildDemo(readFileSync(TPL, "utf8"), readFileSync(SRC, "utf8"));
  const blocks = checkScripts(out);
  writeFileSync(OUT, out);
  console.log(`panel/notify-demo.html: ${(out.length / 1024).toFixed(1)} КБ, блоков <script>: ${blocks}`);
}
