// Генератор panel/plugin.plain.html — та же панель, но без единого комментария:
// версия для вставки в поле плагина в админке HDE.
//
// Запуск (из любой директории):  node panel/build-plain.mjs
//
// Править нужно ТОЛЬКО panel/plugin.html. plain-файл производный и перезаписывается
// целиком; правка в нём потеряется при следующем прогоне и разойдётся с исходником.
//
// Комментарии режутся сканером, а не регулярками: в коде есть regex-литерал
// (/\s*Скопировать\s*$/) и строки со слэшами — наивная замена «// до конца строки»
// разрушила бы их. Сканеры знают строки, шаблоны и regex-литералы. Результат
// проверяется node --check перед записью.

// HDE теряет 4-байтные UTF-8 символы при сохранении плагина (всё вне BMP становится
// «?»), поэтому генератор обязан поймать их раньше, чем файл уедет в админку.
function assertBmpOnly(text, where) {
  const bad = [...new Set([...text].filter((ch) => ch.codePointAt(0) > 0xFFFF))];
  if (bad.length) {
    console.error("СТОП: " + where + " содержит символы вне BMP: " + bad.join(" ")
      + "\nHDE заменит их на «?». Возьмите значок из BMP: ❗ U+2757, ☎ U+260E, ♪ U+266A, ⏳ U+23F3.");
    process.exit(1);
  }
}

import { readFileSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const SRC = new URL("plugin.html", import.meta.url);
const OUT = new URL("plugin.plain.html", import.meta.url);

// Комментарии заменяются пробелами, переводы строк внутри блочных сохраняются —
// нумерация строк не съезжает, и пустые строки убираются одним общим проходом ниже.
function blank(s) {
  return s.replace(/[^\n]/g, "");
}

function stripHtml(src) {
  let out = "";
  for (let i = 0; i < src.length; ) {
    if (src.startsWith("<!--", i)) {
      const end = src.indexOf("-->", i + 4);
      const stop = end < 0 ? src.length : end + 3;
      out += blank(src.slice(i, stop));
      i = stop;
      continue;
    }
    out += src[i++];
  }
  return out;
}

function stripCss(src) {
  let out = "";
  for (let i = 0; i < src.length; ) {
    const c = src[i];
    if (c === '"' || c === "'") {
      const q = c;
      let j = i + 1;
      while (j < src.length && src[j] !== q) j += src[j] === "\\" ? 2 : 1;
      out += src.slice(i, Math.min(j + 1, src.length));
      i = j + 1;
      continue;
    }
    if (c === "/" && src[i + 1] === "*") {
      const end = src.indexOf("*/", i + 2);
      const stop = end < 0 ? src.length : end + 2;
      out += blank(src.slice(i, stop));
      i = stop;
      continue;
    }
    out += c;
    i++;
  }
  return out;
}

// Перед regex-литералом стоит один из этих символов (или ключевое слово ниже);
// после идентификатора, числа, `)` или `]` тот же слэш — это деление.
const REGEX_PREV = new Set(["(", ",", "=", ":", "[", "!", "&", "|", "?", "{", "}", ";", "+", "-", "*", "%", "~", "^", "<", ">", "\n"]);
const REGEX_WORDS = new Set(["return", "typeof", "instanceof", "in", "of", "new", "delete", "void", "case", "do", "else", "yield", "await"]);

function regexAllowedAt(out) {
  let k = out.length - 1;
  while (k >= 0 && /\s/.test(out[k])) k--;
  if (k < 0) return true;
  const ch = out[k];
  if (REGEX_PREV.has(ch)) return true;
  if (/[A-Za-z0-9_$]/.test(ch)) {
    let s = k;
    while (s >= 0 && /[A-Za-z0-9_$]/.test(out[s])) s--;
    return REGEX_WORDS.has(out.slice(s + 1, k + 1));
  }
  return false;
}

function stripJs(src) {
  let out = "";
  for (let i = 0; i < src.length; ) {
    const c = src[i];
    if (c === '"' || c === "'" || c === "`") {
      const q = c;
      let j = i + 1;
      while (j < src.length && src[j] !== q) j += src[j] === "\\" ? 2 : 1;
      out += src.slice(i, Math.min(j + 1, src.length));
      i = j + 1;
      continue;
    }
    if (c === "/" && src[i + 1] === "/") {
      let j = i;
      while (j < src.length && src[j] !== "\n") j++;
      out += blank(src.slice(i, j));
      i = j;
      continue;
    }
    if (c === "/" && src[i + 1] === "*") {
      const end = src.indexOf("*/", i + 2);
      const stop = end < 0 ? src.length : end + 2;
      out += blank(src.slice(i, stop));
      i = stop;
      continue;
    }
    if (c === "/" && regexAllowedAt(out)) {
      let j = i + 1;
      let inClass = false;
      while (j < src.length) {
        const d = src[j];
        if (d === "\\") { j += 2; continue; }
        if (d === "[") inClass = true;
        else if (d === "]") inClass = false;
        else if (d === "/" && !inClass) break;
        else if (d === "\n") break;
        j++;
      }
      if (src[j] === "/") {
        j++;
        while (j < src.length && /[dgimsuvy]/.test(src[j])) j++;
        out += src.slice(i, j);
        i = j;
        continue;
      }
    }
    out += c;
    i++;
  }
  return out;
}

// Строку, ставшую пустой после вырезания комментария, убираем целиком; пустые строки
// исходника сохраняем — они разделяют смысловые куски и в plain-версии тоже нужны.
function dropCommentLines(before, after) {
  const a = before.split("\n");
  const b = after.split("\n");
  const out = [];
  for (let i = 0; i < b.length; i++) {
    const line = b[i].replace(/\s+$/, "");
    if (line === "" && a[i] !== undefined && a[i].trim() !== "") continue;
    out.push(line);
  }
  return out.join("\n").replace(/\n{3,}/g, "\n\n");
}

function build(src) {
  const parts = [];
  const tagRe = /<(style|script)>([\s\S]*?)<\/\1>/g;
  let last = 0;
  let m;
  while ((m = tagRe.exec(src))) {
    parts.push(stripHtml(src.slice(last, m.index)));
    parts.push(`<${m[1]}>`);
    parts.push(m[1] === "style" ? stripCss(m[2]) : stripJs(m[2]));
    parts.push(`</${m[1]}>`);
    last = m.index + m[0].length;
  }
  parts.push(stripHtml(src.slice(last)));
  return parts.join("");
}

function checkScripts(html, label) {
  const dir = mkdtempSync(join(tmpdir(), "hde-plain-"));
  try {
    const re = /<script>([\s\S]*?)<\/script>/g;
    let m;
    let n = 0;
    while ((m = re.exec(html))) {
      const file = join(dir, `blk${++n}.js`);
      writeFileSync(file, m[1]);
      execFileSync(process.execPath, ["--check", file], { stdio: "pipe" });
    }
    if (!n) throw new Error("в результате нет ни одного <script> — сборка сломана");
    return n;
  } catch (e) {
    throw new Error(`${label}: ${(e && e.message) || e}`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const source = readFileSync(SRC, "utf8");
const stripped = dropCommentLines(source, build(source));

// Символы вне BMP HDE теряет при сохранении плагина (становятся «?»), поэтому ловим их
// здесь: лучше не собрать файл, чем залить в админку тост с «?» вместо значка.
assertBmpOnly(source, "panel/plugin.html");
checkScripts(source, "исходник не проходит проверку");
const blocks = checkScripts(stripped, "результат не проходит проверку");

// Секрет подставляет прокси HDE; потеря плейсхолдера обесточила бы всю панель.
if (source.includes("{{PLUGIN_SECRET}}") && !stripped.includes("{{PLUGIN_SECRET}}")) {
  throw new Error("в результате потерян {{PLUGIN_SECRET}}");
}

assertBmpOnly(stripped, "panel/plugin.plain.html");
writeFileSync(OUT, stripped);
const kb = (n) => (n / 1024).toFixed(1) + " КБ";
console.log(`panel/plugin.plain.html: ${kb(stripped.length)} (было ${kb(source.length)}), блоков <script>: ${blocks}`);
