// Поведение клиентского плагина-уведомителя panel/notify.html.
//
// Зачем тест на HTML-файл в backend/test: notify.html правится руками и заливается в
// админку HDE вручную, тестов у него не было вовсе — а именно в нём случился инцидент
// 2026-09-08 «уведомления приходят через раз» (единый дедуп по localStorage отдавал
// событие одной вкладке, часто фоновой). Здесь исполняется РЕАЛЬНЫЙ код файла в
// фейковом DOM: две «вкладки» = два vm-контекста с общим localStorage, как в одном
// браузере. Тест проверен на способность падать — против прежней версии notify.html
// он валится на сценариях «тост в каждой вкладке» и «звонок висит до клика».
//
// Границы: DOM-стаб покрывает то, что использует плагин (createElement/append/remove,
// обработчики, style). Верстку, звучание и autoplay-политику браузера он не проверяет —
// для глаз и ушей есть panel/notify-demo.html.
import { test } from "node:test";
import assert from "node:assert/strict";
import vm from "node:vm";
import { readFileSync } from "node:fs";

const html = readFileSync(new URL("../../panel/notify.html", import.meta.url), "utf8");
const CODE = html.match(/<script>([\s\S]*?)<\/script>/)[1];
const RealDate = Date; // фейковый ctx.Date оборачивает его, см. openTab

// Фейковые часы: общие на все вкладки браузера, шаг вручную через advance().
// У каждого таймера есть owner — экземпляр плагина, который его поставил. killOwner
// моделирует смерть iframe: HDE пересоздаёт его при навигации SPA, и таймеры гибнут
// вместе с realm'ом, а узлы, вставленные в top.document, остаются.
function makeClock() {
  const q = [];
  let id = 0;
  const clock = {
    now: 1_700_000_000_000,
    setTimeout(fn, ms, owner) { const t = { id: ++id, at: clock.now + (ms || 0), fn, owner }; q.push(t); return t.id; },
    clearTimeout(tid) { const i = q.findIndex((t) => t.id === tid); if (i >= 0) q.splice(i, 1); },
    killOwner(owner) { for (let i = q.length - 1; i >= 0; i--) if (q[i].owner === owner) q.splice(i, 1); },
    advance(ms) {
      const target = clock.now + ms;
      for (;;) {
        q.sort((a, b) => a.at - b.at);
        const next = q.find((t) => t.at <= target);
        if (!next) break;
        q.splice(q.indexOf(next), 1);
        clock.now = Math.max(clock.now, next.at);
        next.fn();
      }
      clock.now = target;
    },
  };
  return clock;
}

function makeStorage() {
  const m = new Map();
  return {
    getItem: (k) => (m.has(k) ? m.get(k) : null),
    setItem: (k, v) => m.set(k, String(v)),
    removeItem: (k) => m.delete(k),
    // Chrome копирует sessionStorage в дубликат вкладки (и в окно window.open без noopener).
    clone: () => { const c = makeStorage(); for (const [k, v] of m) c.setItem(k, v); return c; },
  };
}

function makeEl(tag, doc) {
  return {
    tagName: tag, id: "", type: "", textContent: "", children: [], parentNode: null,
    style: { cssText: "", opacity: "", transform: "", transition: "" },
    attrs: {}, handlers: {},
    setAttribute(k, v) { this.attrs[k] = String(v); },
    getAttribute(k) { return k in this.attrs ? this.attrs[k] : null; },
    addEventListener(ev, fn) { (this.handlers[ev] = this.handlers[ev] || []).push(fn); },
    fire(ev, arg) { (this.handlers[ev] || []).forEach((f) => f(arg || { stopPropagation() {} })); },
    appendChild(c) { c.parentNode = this; this.children.push(c); if (c.id) doc._byId[c.id] = c; return c; },
    insertBefore(c) { c.parentNode = this; this.children.unshift(c); if (c.id) doc._byId[c.id] = c; return c; },
    removeChild(c) {
      const i = this.children.indexOf(c);
      if (i >= 0) this.children.splice(i, 1);
      c.parentNode = null;
      if (c.id) delete doc._byId[c.id];
      return c;
    },
    get firstChild() { return this.children[0]; },
  };
}

// Одна «вкладка» браузера: свой DOM и свой экземпляр плагина, общий localStorage.
// sessionStorage, наоборот, свой у вкладки — но переживает её перезагрузку, поэтому
// его можно передать снаружи, чтобы смоделировать F5 (новый контекст, то же хранилище).
// page передаётся, когда нужен НОВЫЙ экземпляр плагина в ТОМ ЖЕ документе страницы —
// так HDE пересоздаёт iframe при навигации SPA: узлы тостов в top.document остаются
// на месте, а код плагина и его таймеры начинаются заново.
let ownerSeq = 0;
function openTab(storage, clock, { visible = true, notificationPermission = null, audioState = "running", session = null, syncReady = false, page = null } = {}) {
  const owner = ++ownerSeq;
  const doc = page || {
    _byId: {}, visibilityState: visible ? "visible" : "hidden",
    scripts: [{ textContent: '{"currentUser":{"userType":"staff","userId":98}}' }],
  };
  if (!page) {
    doc.createElement = (t) => makeEl(t, doc);
    doc.getElementById = (id) => doc._byId[id] || null;
    doc.body = makeEl("body", doc);
    // window.top — окно страницы, а не iframe: переживает пересоздание плагина при
    // навигации SPA и у каждой вкладки своё. Поэтому живёт вместе с документом.
    doc._top = { document: doc, location: {}, focus() {} };
  }

  const oscillators = []; // каждый тон сигнала создаёт свой OscillatorNode
  // audioState: "suspended" — вкладка, где автозвук ещё не разблокирован жестом.
  // resume() состояние НЕ меняет: браузер отказывает без user activation, и именно
  // такая вкладка раньше забирала звук себе и молчала.
  const audio = {
    state: audioState, currentTime: 0,
    resume() {},
    createOscillator() {
      const node = { type: "", freqs: [], frequency: { setValueAtTime(f) { node.freqs.push(f); } }, connect() {}, start() {}, stop() {} };
      oscillators.push(node);
      return node;
    },
    createGain() {
      return { gain: { setValueAtTime() {}, exponentialRampToValueAtTime() {} }, connect() {} };
    },
  };

  const notifications = [];
  const sessionStore = session || makeStorage();
  let es = null;
  // HDE.on("ready") НЕ вызывает колбэк синхронно на подписке: в браузере событие
  // приходит после разбора всего скрипта плагина. Синхронный вызов запускал main()
  // раньше объявлений `var` во второй половине файла, и внутри main они были undefined
  // (getItem получал ключ undefined) — тест шёл в условиях, которых в браузере нет.
  let readyCb = null;
  const ctx = {
    sessionStorage: sessionStore,
    HDE: {
      vars: { API_BASE: "https://backend.example/assign", NOTIFY_SECRET: "notify-key" },
      // syncReady: мост вправе вызвать колбэк прямо на подписке, если готовность уже
      // наступила. Плагин обязан работать и так — bootstrap для этого стоит в конце файла.
      on: (ev, cb) => { if (ev !== "ready") return; if (syncReady) cb(); else readyCb = cb; },
      request: () => {},
    },
    localStorage: storage,
    document: doc,
    AudioContext: function () { return audio; },
    EventSource: function (url) {
      this.url = url; this.readyState = 1; this._named = {};
      // Именованные события (event: pre_sla) приходят только тем, кто подписался
      // addEventListener — ровно как в браузере. Прежняя версия плагина с одним
      // onmessage их не увидит, и это осознанное свойство обратной совместимости.
      this.addEventListener = function (name, fn) { (this._named[name] = this._named[name] || []).push(fn); };
      this.emit = function (name, data) { (this._named[name] || []).forEach(function (f) { f({ data: JSON.stringify(data) }); }); };
      es = this;
    },
    matchMedia: () => ({ matches: false }),
    requestAnimationFrame: (fn) => clock.setTimeout(fn, 0, owner),
    setTimeout: (fn, ms) => clock.setTimeout(fn, ms, owner),
    clearTimeout: (tid) => clock.clearTimeout(tid),
    // Настоящий конструктор, а не заглушка с одним now(): плагин форматирует время
    // назначения через new Date(ts * 1000). Date.now остаётся фейковым.
    Date: function (v) { return new RealDate(v); },
  };
  ctx.Date.now = () => clock.now;
  if (notificationPermission) {
    ctx.Notification = function (title, opts) { notifications.push({ title, ...opts }); this.close = () => {}; };
    ctx.Notification.permission = notificationPermission;
    ctx.Notification.requestPermission = () => Promise.resolve(notificationPermission);
  }
  ctx.window = ctx;
  ctx.top = doc._top;
  vm.createContext(ctx);
  vm.runInContext(CODE, ctx);
  if (readyCb) readyCb(); // событие ready — после того, как весь скрипт разобран

  return {
    doc, oscillators, notifications, session: sessionStore,
    // Смерть iframe плагина: его таймеры исчезают, DOM страницы остаётся.
    destroy: () => clock.killOwner(owner),
    es: () => es,
    toasts: () => (doc.getElementById("asgn-toasts") || { children: [] }).children,
    badge: () => doc.getElementById("asgn-error-badge"),
    toastHead: (i) => {
      const t = (doc.getElementById("asgn-toasts") || { children: [] }).children[i || 0];
      return t ? t.children[0].textContent : null;
    },
    toastSub: (i) => {
      const t = (doc.getElementById("asgn-toasts") || { children: [] }).children[i || 0];
      return t && t.children[1] ? t.children[1].textContent : null;
    },
  };
}

function makeBrowser(opts) {
  const clock = makeClock();
  const storage = makeStorage();
  return {
    clock, storage,
    open: (o) => openTab(storage, clock, { ...opts, ...o }),
    // F5 в той же вкладке: DOM и экземпляр плагина новые, sessionStorage тот же.
    reload: (tab, o) => openTab(storage, clock, { ...opts, ...o, session: tab.session }),
    // Навигация SPA внутри той же страницы: HDE пересоздал iframe плагина, но сам
    // документ (и висящие в нём тосты) остался. Отличие от reload — тот же doc.
    recreate: (tab, o) => openTab(storage, clock, { ...opts, ...o, session: tab.session, page: tab.doc }),
    // «Дублировать вкладку»: новая страница, но sessionStorage — КОПИЯ исходной вкладки.
    duplicate: (tab, o) => openTab(storage, clock, { ...opts, ...o, session: tab.session.clone() }),
  };
}

function event({ ticketId = "777", kind = "", ts = 1788, title = "Тема", catchup = false } = {}) {
  const payload = { ticketId, userId: "98", title, kind, ts };
  if (catchup) payload.catchup = true;
  return { data: JSON.stringify(payload) };
}

// Событие pre-SLA: дедлайн задаётся в секундах ОТ ТЕКУЩЕГО фейкового времени, чтобы
// тесты не считали абсолютные метки руками.
function slaEvent(clock, { ticketId = "777", inSec = 180, title = "Тема", catchup = false } = {}) {
  const ts = Math.floor(clock.now / 1000);
  const payload = { ticketId, userId: "98", title, deadlineTs: ts + inSec, ts };
  if (catchup) payload.catchup = true;
  return payload;
}

// Смерть realm'а iframe: в браузере вместе с ним умирают не только таймеры, но и
// слушатели, навешанные прошлым экземпляром плагина, — их замыкания принадлежали
// мёртвому контексту. Harness этого не моделирует (функции продолжают жить в его
// памяти), поэтому гасим их руками. Без этого тест «уборщик вернул обработчики»
// зеленел бы на чужих, ещё живых слушателях и не поймал бы ничего.
function killListeners(node) {
  if (!node) return;
  node.handlers = {};
  (node.children || []).forEach(killListeners);
}

function chip(tab, ticketId) { return tab.doc.getElementById("asgn-sla-" + ticketId + "-chip"); }
// Правый клик по узлу. Браузер шлёт contextmenu и ждёт preventDefault — иначе поверх
// уведомления откроется системное меню.
function rightClick(node) {
  let prevented = false;
  node.fire("contextmenu", { preventDefault() { prevented = true; }, stopPropagation() {} });
  return prevented;
}
function closeToast(tab, ticketId) {
  const t = tab.doc.getElementById("asgn-sla-" + ticketId);
  // createElement в harness кладёт tagName как есть — "button", не "BUTTON".
  const btn = t.children.filter((c) => c.tagName === "button")[0];
  btn.fire("click");
}


// HDE хранит содержимое плагина так, что 4-байтные UTF-8 символы (всё вне BMP) теряются:
// в залитой версии они превращаются в «?». Живьём 2026-09-11: тост показывал «? SLA по
// тикету #202750 истёк» вместо «❗», и по той же причине давно ломались 📞 у звонков и 🔔
// на кнопке звука — этого никто не замечал, потому что в репозитории файл выглядит верно.
// Поэтому символы вне BMP в файлах панели запрещены; нужен значок — берите из BMP
// (❗ U+2757, ☎ U+260E, ♪ U+266A, ⏳ U+23F3, ⌛ U+231B).
test("в файлах панели нет символов вне BMP — HDE их срезает при заливке", () => {
  for (const rel of ["notify.html", "plugin.html", "notify-demo.html"]) {
    const src = readFileSync(new URL("../../panel/" + rel, import.meta.url), "utf8");
    const bad = [...new Set([...src].filter((ch) => ch.codePointAt(0) > 0xFFFF))];
    assert.deepEqual(bad, [], rel + ": символы вне BMP превратятся в «?» после заливки в HDE");
  }
});

test("уведомитель подписывается на /events с id агента из страницы HDE", () => {
  const b = makeBrowser();
  const tab = b.open();
  b.clock.advance(400); // bootstrap
  assert.match(tab.es().url, /\/events\?key=notify-key&user=98(&|$)/);
});

// Идентификатор вкладки — то, по чему сервер вытесняет ПРЕЖНИЙ поток этой же вкладки.
// Пока вытеснение шло по агенту, четвёртая вкладка запускала карусель: каждая подписка
// выбивала чужую, выбитая возвращалась через retry и выбивала следующую (19.09.2026).
test("вкладка представляется своим идентификатором, и он переживает пересоздание iframe", () => {
  const b = makeBrowser();
  const a = b.open();
  b.clock.advance(400);
  const first = /[?&]tab=([^&]+)/.exec(a.es().url);
  assert.ok(first, "идентификатор вкладки есть в адресе потока");

  const again = b.recreate(a); // HDE пересоздал iframe плагина
  b.clock.advance(400);
  assert.equal(/[?&]tab=([^&]+)/.exec(again.es().url)[1], first[1], "та же вкладка — тот же идентификатор");
});

// Живьём 23.09.2026: у двух агентов один tabId переподключался весь день каждые 2 сек
// (1450–2100 потоков в час) — два живых окна с одной меткой выбивали друг друга. Метка
// жила в sessionStorage, а Chrome копирует его в дубликат вкладки.
test("дубликат вкладки представляется своим идентификатором, а не копией исходного", () => {
  const b = makeBrowser();
  const a = b.open();
  b.clock.advance(400);
  const dup = b.duplicate(a);
  b.clock.advance(400);
  assert.notEqual(/[?&]tab=([^&]+)/.exec(dup.es().url)[1], /[?&]tab=([^&]+)/.exec(a.es().url)[1],
    "одна метка на два живых окна — сервер выбивал бы их друг другом по кругу");
});

test("две вкладки представляются разными идентификаторами", () => {
  const b = makeBrowser();
  const one = b.open();
  const two = b.open();
  b.clock.advance(400);
  const a = /[?&]tab=([^&]+)/.exec(one.es().url)[1];
  const c = /[?&]tab=([^&]+)/.exec(two.es().url)[1];
  assert.notEqual(a, c, "иначе вкладки выбивали бы друг друга");
});

// Ядро инцидента: событие показывалось только в одной вкладке — той, что первой его
// обработала. Часто это фоновая вкладка, где тост не видно.
test("две вкладки: тост в каждой, звук ровно один на браузер", () => {
  const b = makeBrowser();
  const a = b.open({ visible: true });
  const c = b.open({ visible: false });
  b.clock.advance(400);

  a.es().onmessage(event());
  c.es().onmessage(event());
  b.clock.advance(600); // rAF + фора видимой вкладки на звук

  assert.equal(a.toasts().length, 1, "видимая вкладка показала тост");
  assert.equal(c.toasts().length, 1, "вторая вкладка тоже показала — событие больше не «съедается»");
  assert.equal(a.oscillators.length + c.oscillators.length, 2, "сигнал из двух тонов прозвучал один раз, не дважды");
});

// Порядок «сначала проверить, что можем сыграть, потом брать claim». Обратный порядок
// и давал тишину: видимая вкладка с заблокированным автозвуком забирала событие себе.
test("вкладка с заблокированным автозвуком не забирает звук у той, что может сыграть", () => {
  const b = makeBrowser();
  const mute = b.open({ visible: true, audioState: "suspended" });
  const loud = b.open({ visible: false, audioState: "running" });
  b.clock.advance(400);
  mute.es().onmessage(event());
  loud.es().onmessage(event());
  b.clock.advance(600);
  assert.equal(mute.oscillators.length, 0, "сыграть не может — и не пытается");
  assert.equal(loud.oscillators.length, 2, "звук ушёл вкладке, где он реально слышен");
  assert.equal(mute.toasts().length, 1, "тост при этом виден в обеих вкладках");
  assert.equal(loud.toasts().length, 1);
});

test("повторное событие внутри вкладки не задваивает тост (реконнект и догон)", () => {
  const b = makeBrowser();
  const a = b.open();
  b.clock.advance(400);
  a.es().onmessage(event());
  b.clock.advance(600);
  a.es().onmessage(event()); // тот же ticketId+ts
  b.clock.advance(600);
  assert.equal(a.toasts().length, 1);
});

test("обычный тост гаснет сам через 11 секунд", () => {
  const b = makeBrowser();
  const a = b.open();
  b.clock.advance(400);
  a.es().onmessage(event());
  b.clock.advance(600);
  assert.equal(a.toasts().length, 1);
  b.clock.advance(9000);
  assert.equal(a.toasts().length, 1, "через 9 сек ещё виден — прежние 4,7 сек агент не успевал прочитать");
  b.clock.advance(2000 + 300);
  assert.equal(a.toasts().length, 0);
});

test("тост звонка не гаснет по таймеру и закрывается крестиком", () => {
  const b = makeBrowser();
  const a = b.open();
  b.clock.advance(400);
  a.es().onmessage(event({ ticketId: "888", kind: "call" }));
  b.clock.advance(600);
  b.clock.advance(120000);
  assert.equal(a.toasts().length, 1, "звонок ждёт человека, а не таймер");
  const close = a.toasts()[0].children.find((c) => c.attrs["aria-label"] === "Закрыть уведомление");
  assert.ok(close, "крестик есть и подписан для скринридера");
  close.fire("click");
  b.clock.advance(300);
  assert.equal(a.toasts().length, 0);
});

test("наведение курсора ставит отсчёт на паузу, уход — догорает остаток", () => {
  const b = makeBrowser();
  const a = b.open();
  b.clock.advance(400);
  a.es().onmessage(event());
  b.clock.advance(600);
  const t = a.toasts()[0];
  b.clock.advance(3000);
  t.fire("mouseenter");
  b.clock.advance(120000);
  assert.equal(a.toasts().length, 1, "под курсором время не идёт");
  t.fire("mouseleave");
  b.clock.advance(8000 + 300);
  assert.equal(a.toasts().length, 0, "после ухода курсора догорел остаток, а не полные 11 сек заново");
});

test("одновременно висит не больше четырёх тостов", () => {
  const b = makeBrowser();
  const a = b.open();
  b.clock.advance(400);
  for (let i = 0; i < 6; i++) a.es().onmessage(event({ ticketId: "b" + i, kind: "call", ts: 2000 + i }));
  b.clock.advance(600);
  assert.equal(a.toasts().length, 4);
});

test("закрытый поток (readyState CLOSED) сразу даёт бейдж, onopen его снимает", () => {
  const b = makeBrowser();
  const a = b.open();
  b.clock.advance(400);
  const es = a.es();
  es.readyState = 2;
  es.onerror();
  assert.match(a.badge().textContent, /поток закрыт/);
  es.readyState = 1;
  es.onopen();
  assert.equal(a.badge(), null, "связь восстановилась — сообщение об обрыве не должно врать");
});

test("короткий реконнект молчит, обрыв дольше 30 секунд даёт бейдж", () => {
  const b = makeBrowser();
  const a = b.open();
  b.clock.advance(400);
  const es = a.es();
  es.readyState = 0; // CONNECTING — штатный реконнект EventSource
  es.onerror();
  b.clock.advance(5000);
  assert.equal(a.badge(), null, "дребезг сети не повод пугать агента");
  b.clock.advance(26000);
  assert.match(a.badge().textContent, /нет связи/);
});

// Жалоба 2026-09-08: «после включения плагина всё насыпало пачку уведомлений».
test("пачка догона показывается одним сводным тостом и одним сигналом", () => {
  const b = makeBrowser();
  const a = b.open();
  b.clock.advance(400);
  a.es().onmessage(event({ ticketId: "101", ts: 1700, catchup: true }));
  a.es().onmessage(event({ ticketId: "102", ts: 1750, catchup: true }));
  a.es().onmessage(event({ ticketId: "103", ts: 1780, kind: "call", catchup: true }));
  b.clock.advance(1200); // пауза сбора пачки + rAF + звук

  assert.equal(a.toasts().length, 1, "три пропущенных — один тост, а не три подряд");
  assert.equal(a.toastHead(), "Пока вас не было: 3 назначения");
  assert.match(a.toastSub(), /#101, #102, #103/);
  assert.match(a.toastSub(), /звонков: 1/);
  assert.equal(a.oscillators.length, 2, "один сигнал из двух тонов, а не сигнал на каждое событие");
});

test("один пропущенный тикет показывается обычным тостом, не сводкой", () => {
  const b = makeBrowser();
  const a = b.open();
  b.clock.advance(400);
  a.es().onmessage(event({ ticketId: "555", ts: 1700, catchup: true }));
  b.clock.advance(1200);
  assert.equal(a.toastHead(), "Тикет #555 назначен вам");
});

// Ядро жалобы «после обновления страницы уведомления снова появляются»: дедуп жил в
// памяти top-документа и обнулялся при F5, а бекенд на каждом новом потоке отдавал
// весь догон заново.
test("после перезагрузки страницы догон не показывается повторно", () => {
  const b = makeBrowser();
  const a = b.open();
  b.clock.advance(400);
  a.es().onmessage(event({ ticketId: "201", ts: 1700, catchup: true }));
  a.es().onmessage(event({ ticketId: "202", ts: 1750, catchup: true }));
  b.clock.advance(1200);
  assert.equal(a.toasts().length, 1, "сводка показана до перезагрузки");

  const reloaded = b.reload(a);
  b.clock.advance(400);
  assert.match(reloaded.es().url, /since=1750/, "после F5 просим догон только новее увиденного");
  // Сервер по этой метке ничего не пришлёт, но даже если пришлёт (устаревший бекенд) —
  // дедуп вкладки в sessionStorage переживает перезагрузку и второй раз не покажет.
  reloaded.es().onmessage(event({ ticketId: "201", ts: 1700, catchup: true }));
  reloaded.es().onmessage(event({ ticketId: "202", ts: 1750, catchup: true }));
  b.clock.advance(1200);
  assert.equal(reloaded.toasts().length, 0, "то же самое второй раз не показываем");
});

// Мост HDE вправе вызвать ready синхронно на подписке. Пока bootstrap стоял в начале
// файла, main() в этом случае бежал раньше объявлений var ниже: ключи localStorage
// становились «undefined», since не читался, и агент получал догон заново.
test("ready, вызванный синхронно на подписке, не ломает чтение метки since", () => {
  const b = makeBrowser();
  const a = b.open({ syncReady: true });
  b.clock.advance(400);
  a.es().onmessage(event({ ticketId: "601", ts: 1950 }));
  b.clock.advance(600);
  const again = b.open({ syncReady: true });
  b.clock.advance(400);
  assert.match(again.es().url, /since=1950/, "метка читается по своему ключу, а не по undefined");
});

test("живое событие после увиденного двигает метку since", () => {
  const b = makeBrowser();
  const a = b.open();
  b.clock.advance(400);
  a.es().onmessage(event({ ticketId: "301", ts: 1900 }));
  b.clock.advance(600);
  const reloaded = b.reload(a);
  b.clock.advance(400);
  assert.match(reloaded.es().url, /since=1900/);
});

test("новая вкладка не показывает то, что человек уже видел в другой", () => {
  const b = makeBrowser();
  const a = b.open();
  b.clock.advance(400);
  a.es().onmessage(event({ ticketId: "401", ts: 1800 }));
  b.clock.advance(600);
  const second = b.open(); // отдельная вкладка: свой sessionStorage, общий localStorage
  b.clock.advance(400);
  assert.match(second.es().url, /since=1800/, "вторая вкладка просит догон с той же метки");
});

// Инцидент 2026-09-08 (второй за день): у агента ВИСЕЛО четыре тоста назначений,
// сделанных за 45 минут до этого, и он прочитал их как «пришли только что, а тикеты
// не мои» — три из четырёх заявок к тому времени уже переназначили другим людям.
// Причина: узел тоста создаётся в top.document, а таймер его снятия — в iframe
// плагина, который HDE пересоздаёт при каждой навигации SPA (живьём 3730 переподключений
// одного агента за 3,7 часа). Таймер умирает вместе с iframe, снимать узел некому.
test("осиротевший тост снимает следующий экземпляр плагина", () => {
  const b = makeBrowser();
  const a = b.open();
  b.clock.advance(400);
  a.es().onmessage(event({ ticketId: "901", ts: 1900 }));
  b.clock.advance(600);
  assert.equal(a.toasts().length, 1);

  a.destroy();            // HDE пересоздал iframe: таймеры экземпляра умерли
  b.clock.advance(60000); // время показа вышло с большим запасом
  assert.equal(a.toasts().length, 1, "узел действительно осиротел — это и есть корень инцидента");

  const next = b.recreate(a); // новый экземпляр плагина в том же документе страницы
  b.clock.advance(400);
  assert.equal(next.toasts().length, 0, "новый экземпляр обязан подмести просроченное");
});

test("новый экземпляр перевзводит таймер у ещё не просроченного тоста", () => {
  const b = makeBrowser();
  const a = b.open();
  b.clock.advance(400);
  a.es().onmessage(event({ ticketId: "902", ts: 1900 }));
  b.clock.advance(600);
  a.destroy();
  b.clock.advance(2000); // до дедлайна ещё далеко

  const next = b.recreate(a);
  b.clock.advance(400);
  assert.equal(next.toasts().length, 1, "живой тост досрочно не снимаем — агент его ещё читает");
  b.clock.advance(9000 + 300);
  assert.equal(next.toasts().length, 0, "но и висеть вечно он не должен: таймер перевзведён");
});

test("тост звонка уборщик не трогает — он ждёт человека, а не таймер", () => {
  const b = makeBrowser();
  const a = b.open();
  b.clock.advance(400);
  a.es().onmessage(event({ ticketId: "903", kind: "call", ts: 1900 }));
  b.clock.advance(600);
  a.destroy();
  b.clock.advance(600000);

  const next = b.recreate(a);
  b.clock.advance(400);
  assert.equal(next.toasts().length, 1, "звонок нельзя снять по времени: цена пропуска — брошенный клиент");
});

// Тосты прежней версии плагина дедлайна на узле не несут. После обновления файла в
// админке HDE они уже висят на страницах агентов, и снять их некому — значит новый
// уборщик обязан считать узел без дедлайна просроченным.
test("тост от прежней версии плагина (без дедлайна на узле) тоже снимается", () => {
  const b = makeBrowser();
  const a = b.open();
  b.clock.advance(400);
  a.es().onmessage(event({ ticketId: "904", ts: 1900 }));
  b.clock.advance(600);
  const legacy = makeEl("div", a.doc);
  legacy.appendChild(makeEl("div", a.doc));
  a.doc.getElementById("asgn-toasts").appendChild(legacy);
  a.destroy();

  const next = b.recreate(a);
  b.clock.advance(400);
  const left = next.toasts();
  assert.equal(left.length, 1, "узел без дедлайна снят — иначе он висит на странице вечно");
  assert.ok(left[0].getAttribute("data-asgn-expire"), "а свой, ещё не просроченный, остался на месте");
});

// Тост уже начал уходить (крестик или таймер), но iframe умер за 200 мс анимации —
// узел остаётся с opacity:0: невидимый, а место в потолке TOAST_MAX занимает, то есть
// вытесняет живые тосты. Уборщику одного признака «просрочен» тут мало: снятие уже
// помечено, и повторный dismiss ничего не сделает — такой узел надо удалять сразу.
test("узел, не доживший анимацию ухода, удаляется, а не остаётся невидимым", () => {
  const b = makeBrowser();
  const a = b.open();
  b.clock.advance(400);
  a.es().onmessage(event({ ticketId: "906", ts: 1900 }));
  b.clock.advance(600);
  const close = a.toasts()[0].children.find((c) => c.attrs["aria-label"] === "Закрыть уведомление");
  close.fire("click");        // ушёл в анимацию выхода
  a.destroy();                // ...и iframe умер, не дождавшись её конца
  b.clock.advance(60000);
  assert.equal(a.toasts().length, 1, "узел завис на полпути — сам он уже не уйдёт");

  const next = b.recreate(a);
  b.clock.advance(400);
  assert.equal(next.toasts().length, 0, "новый экземпляр обязан его добрать");
});

// Страховка на случай, если старое событие всё же доедет до показа: время в тосте
// отвечает на вопрос «это сейчас или давно», из-за которого и возникла жалоба.
test("в тосте видно время назначения", () => {
  const b = makeBrowser();
  const a = b.open();
  b.clock.advance(400);
  a.es().onmessage(event({ ticketId: "905", ts: 1788000000 }));
  b.clock.advance(600);
  assert.match(a.toastSub(), /^\d{2}:\d{2} · Тема$/);
});

test("системное уведомление — только при скрытой вкладке и только одно на браузер", () => {
  const b = makeBrowser();
  const hidden1 = b.open({ visible: false, notificationPermission: "granted" });
  const hidden2 = b.open({ visible: false, notificationPermission: "granted" });
  b.clock.advance(400);
  hidden1.es().onmessage(event());
  hidden2.es().onmessage(event());
  b.clock.advance(600);
  assert.equal(hidden1.notifications.length + hidden2.notifications.length, 1);
});

test("при видимой вкладке системное уведомление не показывается", () => {
  const b = makeBrowser();
  const a = b.open({ visible: true, notificationPermission: "granted" });
  b.clock.advance(400);
  a.es().onmessage(event());
  b.clock.advance(600);
  assert.equal(a.notifications.length, 0, "человек смотрит на страницу — тоста достаточно");
  assert.equal(a.toasts().length, 1);
});

test("pre-SLA: тост показывает остаток и обновляет его каждую секунду", () => {
  const b = makeBrowser();
  const a = b.open();
  b.clock.advance(400);
  a.es().emit("pre_sla", slaEvent(b.clock, { ticketId: "500", inSec: 180 }));
  b.clock.advance(600);
  assert.equal(a.toasts().length, 1);
  assert.match(a.toastHead(), /SLA по тикету #500 через 2:5\d/);
  b.clock.advance(60000);
  assert.match(a.toastHead(), /через 1:5\d/, "счётчик идёт");
});

test("pre-SLA: на последней минуте тост краснеет, на нуле — «истёк»", () => {
  const b = makeBrowser();
  const a = b.open();
  b.clock.advance(400);
  a.es().emit("pre_sla", slaEvent(b.clock, { ticketId: "501", inSec: 90 }));
  b.clock.advance(600);
  const node = a.doc.getElementById("asgn-sla-501");
  assert.equal(node.style.borderLeftColor, "#e6a23c", "пока полторы минуты — жёлтый");
  b.clock.advance(40000);
  assert.equal(node.style.borderLeftColor, "#e74c3c", "меньше минуты — красный");
  b.clock.advance(60000);
  assert.match(a.toastHead(), /истёк/);
});

// Требование заказчика: отсчёт висит, пока его не закроют или пока в тикете не ответят.
// По времени он не гаснет НИКОГДА — ни через минуту после нуля, ни через час.
test("pre-SLA: истёкший тост висит и через час — по времени он не снимается", () => {
  const b = makeBrowser();
  const a = b.open();
  b.clock.advance(400);
  a.es().emit("pre_sla", slaEvent(b.clock, { ticketId: "502", inSec: 20 }));
  b.clock.advance(600);
  b.clock.advance(20000);
  assert.equal(a.toasts().length, 1, "на нуле ещё виден");
  b.clock.advance(3600000);
  assert.equal(a.toasts().length, 1, "и через час тоже");
  assert.match(a.toastHead(), /истёк/);
});

// Вторая половина «висит постоянно»: снять узел по таймеру больше некому НИ в одном из
// трёх мест, где это раньше делалось. Секундный тик проверен тестом выше, здесь —
// уборщик следующего экземпляра плагина. Без метки «не гаснет по таймеру» на узле
// отсчёт доживал бы ровно до первой навигации агента по админке HDE.
test("pre-SLA: истёкший отсчёт переживает пересоздание iframe — уборщик его не снимает", () => {
  const b = makeBrowser();
  const a = b.open();
  b.clock.advance(400);
  a.es().emit("pre_sla", slaEvent(b.clock, { ticketId: "507", inSec: 20 }));
  b.clock.advance(600);
  b.clock.advance(120000);            // две минуты после нуля
  assert.match(a.toastHead(), /истёк/);
  a.destroy();                        // HDE пересоздал iframe при навигации SPA
  const next = b.recreate(a);
  b.clock.advance(1400);              // sweepStaleToasts нового экземпляра отработал
  assert.ok(next.doc.getElementById("asgn-sla-507"), "узел на месте");
  assert.match(next.toastHead(), /истёк/);
});

test("чип: истёкший свёрнутый отсчёт тоже переживает пересоздание iframe", () => {
  const b = makeBrowser();
  const a = b.open();
  b.clock.advance(400);
  a.es().emit("pre_sla", slaEvent(b.clock, { ticketId: "509", inSec: 20 }));
  b.clock.advance(600);
  closeToast(a, "509");
  b.clock.advance(120000);
  a.destroy();
  const next = b.recreate(a);
  b.clock.advance(1400);
  assert.ok(chip(next, "509"), "чип на месте");
  assert.match(chip(next, "509").textContent, /истёк/);
});

// Снять отсчёт могут только два события, и оба обязаны работать после нуля: до этой
// правки истёкший узел успевал исчезнуть сам, и «ответ гасит счётчик» проверялось
// только на живом отсчёте.
test("pre-SLA: стоп-сигнал снимает отсчёт и после нуля", () => {
  const b = makeBrowser();
  const a = b.open();
  b.clock.advance(400);
  a.es().emit("pre_sla", slaEvent(b.clock, { ticketId: "508", inSec: 20 }));
  b.clock.advance(600);
  b.clock.advance(300000);            // пять минут после нуля
  assert.equal(a.toasts().length, 1, "висит");
  a.es().emit("pre_sla_clear", { ticketId: "508", userId: "98", ts: 1 });
  b.clock.advance(300);
  assert.equal(a.toasts().length, 0);
});

// ——— Правый клик: снять ЛЮБОЕ уведомление. Для отсчёта это единственный способ убрать
// его руками — крестик только сворачивает в чип, а у чипа крестика нет вовсе.
test("правый клик снимает обычный тост и подавляет меню браузера", () => {
  const b = makeBrowser();
  const a = b.open();
  b.clock.advance(400);
  a.es().onmessage(event({ ticketId: "600" }));
  b.clock.advance(600);
  assert.equal(a.toasts().length, 1);
  assert.ok(rightClick(a.toasts()[0]), "preventDefault обязателен: иначе поверх тоста откроется меню");
  b.clock.advance(600);
  assert.equal(a.toasts().length, 0);
});

test("правый клик снимает отсчёт pre-SLA целиком, а не сворачивает его в чип", () => {
  const b = makeBrowser();
  const a = b.open();
  b.clock.advance(400);
  a.es().emit("pre_sla", slaEvent(b.clock, { ticketId: "601", inSec: 180 }));
  b.clock.advance(600);
  rightClick(a.doc.getElementById("asgn-sla-601"));
  b.clock.advance(600);
  assert.equal(a.toasts().length, 0, "тост снят");
  assert.equal(chip(a, "601"), null, "и чипа не осталось — это не сворачивание");
});

// Без отметки убранный отсчёт вернулся бы секундами позже: непогашенные алярмы сервер
// отдаёт при КАЖДОМ подключении, а HDE пересоздаёт iframe на каждой навигации по админке.
test("убранный правым кликом отсчёт не воскресает догоном и не звенит", () => {
  const b = makeBrowser();
  const a = b.open();
  b.clock.advance(400);
  const ev = slaEvent(b.clock, { ticketId: "602", inSec: 180 });
  a.es().emit("pre_sla", ev);
  b.clock.advance(600);
  rightClick(a.doc.getElementById("asgn-sla-602"));
  b.clock.advance(600);
  const before = a.oscillators.length;
  a.es().emit("pre_sla", { ...ev, catchup: true });   // то же самое приехало при реконнекте
  b.clock.advance(600);
  assert.equal(a.toasts().length, 0, "повторно не рисуется");
  assert.equal(a.oscillators.length, before, "и не звенит: звуком управляет тот же признак");
});

// Отметка привязана к дедлайну, а не к тикету: клиент написал снова — это новое
// состояние заявки, и молчать о нём нельзя.
test("отсчёт с более поздним дедлайном показывается, несмотря на прежнее снятие", () => {
  const b = makeBrowser();
  const a = b.open();
  b.clock.advance(400);
  a.es().emit("pre_sla", slaEvent(b.clock, { ticketId: "603", inSec: 60 }));
  b.clock.advance(600);
  rightClick(a.doc.getElementById("asgn-sla-603"));
  b.clock.advance(600);
  assert.equal(a.toasts().length, 0);
  a.es().emit("pre_sla", slaEvent(b.clock, { ticketId: "603", inSec: 600 }));
  b.clock.advance(600);
  assert.equal(a.toasts().length, 1, "новый дедлайн — новое предупреждение");
});

test("правый клик снимает свёрнутый чип", () => {
  const b = makeBrowser();
  const a = b.open();
  b.clock.advance(400);
  a.es().emit("pre_sla", slaEvent(b.clock, { ticketId: "604", inSec: 180 }));
  b.clock.advance(600);
  closeToast(a, "604");
  b.clock.advance(600);
  assert.ok(chip(a, "604"), "сначала свернулся в чип");
  rightClick(chip(a, "604"));
  b.clock.advance(600);
  assert.equal(chip(a, "604"), null);
});

// Слушатели прошлого экземпляра плагина умирают вместе с iframe, а узел живёт дальше:
// без перепривязки правый клик работал бы только до первой навигации агента по HDE.
test("правый клик работает у узла, пережившего пересоздание iframe", () => {
  const b = makeBrowser();
  const a = b.open();
  b.clock.advance(400);
  a.es().emit("pre_sla", slaEvent(b.clock, { ticketId: "605", inSec: 180 }));
  b.clock.advance(600);
  a.destroy();
  killListeners(a.doc.getElementById("asgn-sla-605"));
  const next = b.recreate(a);
  b.clock.advance(1400);
  rightClick(next.doc.getElementById("asgn-sla-605"));
  b.clock.advance(600);
  assert.equal(next.doc.getElementById("asgn-sla-605"), null);
});

test("pre-SLA: повторное событие по тикету не задваивает узел, а двигает дедлайн", () => {
  const b = makeBrowser();
  const a = b.open();
  b.clock.advance(400);
  a.es().emit("pre_sla", slaEvent(b.clock, { ticketId: "503", inSec: 60 }));
  b.clock.advance(600);
  a.es().emit("pre_sla", slaEvent(b.clock, { ticketId: "503", inSec: 180 }));
  b.clock.advance(600);
  assert.equal(a.toasts().length, 1);
  assert.match(a.toastHead(), /через 2:5\d/);
});

test("pre-SLA: ответ сотрудника снимает отсчёт во вкладке", () => {
  const b = makeBrowser();
  const a = b.open();
  b.clock.advance(400);
  a.es().emit("pre_sla", slaEvent(b.clock, { ticketId: "504", inSec: 180 }));
  b.clock.advance(600);
  assert.equal(a.toasts().length, 1);
  a.es().emit("pre_sla_clear", { ticketId: "504", userId: "98", ts: 1 });
  b.clock.advance(300);
  assert.equal(a.toasts().length, 0);
});

test("pre-SLA: догон показывается счётчиком сразу, а не сводкой «пока вас не было»", () => {
  const b = makeBrowser();
  const a = b.open();
  b.clock.advance(400);
  a.es().emit("pre_sla", slaEvent(b.clock, { ticketId: "505", inSec: 120, catchup: true }));
  b.clock.advance(600);
  assert.match(a.toastHead(), /SLA по тикету #505/);
});

// Восстановление после перезагрузки теперь достаёт непогашенные алярмы за сутки, и среди
// них бывают давно истёкшие: алярм выстрелил в 02:00, браузер был закрыт, в 09:00 агент
// открыл HDE. Тост нарисовать надо — SLA горит, и это единственный носитель номера
// тикета, — но звук и всплывашка ОС читаются как «случилось прямо сейчас». Это тот же
// класс дефекта, что осиротевшие тосты в инциденте 2026-09-08.
test("pre-SLA: догнанный истёкший отсчёт рисует тост, но не звенит и не шлёт уведомление", () => {
  const b = makeBrowser();
  const a = b.open({ visible: false, notificationPermission: "granted" });
  b.clock.advance(400);
  const nowSec = Math.floor(b.clock.now / 1000);
  a.es().emit("pre_sla", {
    ticketId: "620", userId: "98", title: "Тема",
    ts: nowSec - 25200, deadlineTs: nowSec - 25020, catchup: true,   // семь часов назад
  });
  b.clock.advance(600);
  assert.equal(a.toasts().length, 1, "тост нужен: SLA по этому тикету всё ещё горит");
  assert.match(a.toastHead(), /истёк/);
  assert.equal(a.oscillators.length, 0, "звука нет — событие семичасовой давности");
  assert.equal(a.notifications.length, 0, "и системного уведомления тоже");
});

// Обратная сторона: догнанный, но ещё живой отсчёт человек действительно не видел —
// он звенит и уведомляет, как до правки. Заодно проверяется заголовок всплывашки: он
// берётся из того же slaTexts, что и первая строка тоста, и «через 0:00» показать не может.
test("pre-SLA: догнанный живой отсчёт звенит и уведомляет", () => {
  const b = makeBrowser();
  const a = b.open({ visible: false, notificationPermission: "granted" });
  b.clock.advance(400);
  a.es().emit("pre_sla", slaEvent(b.clock, { ticketId: "621", inSec: 120, catchup: true }));
  b.clock.advance(600);
  assert.ok(a.oscillators.length > 0, "сигнал pre-SLA прозвучал");
  assert.equal(a.notifications.length, 1);
  assert.match(a.notifications[0].title, /SLA по тикету #621 через \d+:\d\d/);
  assert.doesNotMatch(a.notifications[0].title, /через 0:00|истёк/);
});

// Живое (не догнанное) событие с уже прошедшим дедлайном — рассинхрон часов или неверный
// порог правила диспетчера. Звенеть тут надо, а вот заголовок всплывашки собирался своей
// строкой «через » + mmss(): mmss зажимает отрицательный остаток в ноль, и агент читал
// «через 0:00» — то есть «время ещё есть» вместо «уже сгорело». Теперь заголовок берётся
// из slaTexts, того же источника, что и первая строка тоста.
test("pre-SLA: уведомление об истёкшем отсчёте говорит «истёк», а не «через 0:00»", () => {
  const b = makeBrowser();
  const a = b.open({ visible: false, notificationPermission: "granted" });
  b.clock.advance(400);
  const nowSec = Math.floor(b.clock.now / 1000);
  a.es().emit("pre_sla", { ticketId: "622", userId: "98", title: "Тема", ts: nowSec, deadlineTs: nowSec - 30 });
  b.clock.advance(600);
  assert.equal(a.notifications.length, 1, "событие живое — уведомить надо");
  assert.match(a.notifications[0].title, /SLA по тикету #622 истёк/);
  assert.doesNotMatch(a.notifications[0].title, /через/);
});

test("pre-SLA: отсчёт переживает смерть iframe — новый экземпляр его продолжает", () => {
  const b = makeBrowser();
  const a = b.open();
  b.clock.advance(400);
  a.es().emit("pre_sla", slaEvent(b.clock, { ticketId: "506", inSec: 180 }));
  b.clock.advance(600);
  a.destroy();                 // HDE пересоздал iframe при навигации SPA
  b.clock.advance(60000);
  const next = b.recreate(a);
  b.clock.advance(1400);
  assert.equal(next.toasts().length, 1, "узел жив");
  assert.match(next.toastHead(), /через 1:5\d/, "и отсчёт идёт дальше, а не замер");
});

test("pre-SLA: узел не вытесняется потолком обычных тостов", () => {
  const b = makeBrowser();
  const a = b.open();
  b.clock.advance(400);
  a.es().emit("pre_sla", slaEvent(b.clock, { ticketId: "507", inSec: 180 }));
  b.clock.advance(600);
  for (let i = 0; i < 5; i++) {
    a.es().onmessage(event({ ticketId: "60" + i, ts: 2000 + i }));
    b.clock.advance(100);
  }
  b.clock.advance(600);
  assert.ok(a.doc.getElementById("asgn-sla-507"), "цена вытеснения — пропущенное сгорание");
});

// Обратная сторона того же потолка: пока жертва искалась как «первый узел без отсчёта»,
// при четырёх живых отсчётах единственным таким узлом оказывался только что добавленный
// тост назначения — он и удалялся. Агент слышал звук, тоста не видел, а отметка «уже
// показывали» была проставлена: уведомление терялось молча.
test("потолок тостов: новое назначение не съедает само себя при четырёх живых отсчётах", () => {
  const b = makeBrowser();
  const a = b.open();
  b.clock.advance(400);
  for (let i = 0; i < 4; i++) {
    a.es().emit("pre_sla", slaEvent(b.clock, { ticketId: "80" + i, inSec: 180 }));
    b.clock.advance(100);
  }
  b.clock.advance(600);
  assert.equal(a.toasts().length, 4, "колонка забита отсчётами");

  a.es().onmessage(event({ ticketId: "900", ts: 4000 }));
  b.clock.advance(600);
  const heads = a.toasts().map((t) => t.children[0].textContent);
  assert.ok(heads.some((h) => /#900/.test(h)), "тост назначения на экране, а не удалён при рождении");
  assert.equal(a.toasts().length, 4, "потолок соблюдён");
  assert.equal(a.doc.getElementById("asgn-sla-800"), null, "место уступил старейший отсчёт");
  assert.ok(a.doc.getElementById("asgn-sla-803"), "свежие отсчёты на месте");
});

test("чип: крестик сворачивает тост, отсчёт продолжается", () => {
  const b = makeBrowser();
  const a = b.open();
  b.clock.advance(400);
  a.es().emit("pre_sla", slaEvent(b.clock, { ticketId: "600", inSec: 180 }));
  b.clock.advance(600);
  closeToast(a, "600");
  b.clock.advance(300);
  assert.equal(a.doc.getElementById("asgn-sla-600"), null, "тоста больше нет");
  assert.ok(chip(a, "600"), "но отсчёт остался чипом");
  b.clock.advance(60000);
  assert.match(chip(a, "600").textContent, /#600 через 1:5\d/);
});

test("чип: догон при живом чипе не разворачивает его обратно в тост", () => {
  const b = makeBrowser();
  const a = b.open();
  b.clock.advance(400);
  a.es().emit("pre_sla", slaEvent(b.clock, { ticketId: "601", inSec: 180 }));
  b.clock.advance(600);
  closeToast(a, "601");
  b.clock.advance(300);
  a.es().emit("pre_sla", slaEvent(b.clock, { ticketId: "601", inSec: 170, catchup: true }));
  b.clock.advance(600);
  assert.equal(a.doc.getElementById("asgn-sla-601"), null, "иначе тост возвращался бы на каждой навигации");
  assert.ok(chip(a, "601"));
});

test("чип: клик разворачивает обратно в тост, звук не повторяется", () => {
  const b = makeBrowser();
  const a = b.open();
  b.clock.advance(400);
  a.es().emit("pre_sla", slaEvent(b.clock, { ticketId: "602", inSec: 180 }));
  b.clock.advance(600);
  const before = a.oscillators.length;
  closeToast(a, "602");
  b.clock.advance(300);
  chip(a, "602").fire("click");
  b.clock.advance(600);
  assert.ok(a.doc.getElementById("asgn-sla-602"), "тост вернулся");
  assert.equal(chip(a, "602"), null, "чипа больше нет");
  assert.equal(a.oscillators.length, before, "звук — один на цикл");
});

test("чип: стоп-сигнал снимает и его", () => {
  const b = makeBrowser();
  const a = b.open();
  b.clock.advance(400);
  a.es().emit("pre_sla", slaEvent(b.clock, { ticketId: "603", inSec: 180 }));
  b.clock.advance(600);
  closeToast(a, "603");
  b.clock.advance(300);
  a.es().emit("pre_sla_clear", { ticketId: "603", userId: "98", ts: 1 });
  b.clock.advance(300);
  assert.equal(chip(a, "603"), null);
});

// Инцидент 19.09.2026, заявка 204803: сотрудник ответил через 19 секунд после показа,
// бекенд опубликовал pre_sla_clear, а тост на экране доработал до «SLA истёк» и остался
// висеть. Снятие висело на доставке ОДНОГО фрейма, а поток агента рвётся каждые ~20 сек,
// и событие выпадает из окна догона, из буфера и из рестарта бекенда. Сверка при
// подключении — единственный способ свести экран с сервером.
test("сверка: отсчёт, которого нет в списке горящих, снимается", () => {
  const b = makeBrowser();
  let a = b.open();
  b.clock.advance(400);
  const ev = slaEvent(b.clock, { ticketId: "204803", inSec: 180 });
  a.es().emit("pre_sla", ev);
  b.clock.advance(600);
  assert.ok(a.doc.getElementById("asgn-sla-204803"), "тост показан");

  // Стоп-сигнал потерян: следующий поток реплеит только pre_sla и называет горящие.
  a.destroy();
  a = b.recreate(a);
  b.clock.advance(50);
  a.es().emit("pre_sla", { ...ev, catchup: true });
  a.es().emit("pre_sla_sync", { ticketIds: [] });
  b.clock.advance(600);
  assert.equal(a.doc.getElementById("asgn-sla-204803"), null, "сверка сняла осиротевший отсчёт");
});

test("сверка: горящий отсчёт из списка остаётся на месте", () => {
  const b = makeBrowser();
  const a = b.open();
  b.clock.advance(400);
  a.es().emit("pre_sla", slaEvent(b.clock, { ticketId: "700", inSec: 180 }));
  a.es().emit("pre_sla", slaEvent(b.clock, { ticketId: "701", inSec: 180 }));
  b.clock.advance(600);
  a.es().emit("pre_sla_sync", { ticketIds: ["701"] });
  b.clock.advance(600);
  assert.equal(a.doc.getElementById("asgn-sla-700"), null, "снят тот, кого нет в списке");
  assert.ok(a.doc.getElementById("asgn-sla-701"), "горящий остался");
});

// Свёрнутый отсчёт — тот же узел тикета, только в другом контейнере: сверка обязана
// доставать и его, иначе чип переживал бы ответ сотрудника.
test("сверка: снимает и свёрнутый в чип отсчёт", () => {
  const b = makeBrowser();
  const a = b.open();
  b.clock.advance(400);
  a.es().emit("pre_sla", slaEvent(b.clock, { ticketId: "702", inSec: 180 }));
  b.clock.advance(600);
  closeToast(a, "702");
  b.clock.advance(300);
  assert.ok(chip(a, "702"), "чип есть");
  a.es().emit("pre_sla_sync", { ticketIds: [] });
  b.clock.advance(600);
  assert.equal(chip(a, "702"), null);
});

// Сверка про отсчёты, и только про них: тост назначения живёт свои 11 секунд и не
// обязан исчезать оттого, что у агента нет горящих SLA.
test("сверка: тост назначения не трогает", () => {
  const b = makeBrowser();
  const a = b.open();
  b.clock.advance(400);
  a.es().onmessage(event({ ticketId: "703" }));
  b.clock.advance(600);
  a.es().emit("pre_sla_sync", { ticketIds: [] });
  b.clock.advance(600);
  assert.equal(a.toasts().length, 1, "назначение на месте");
});

test("чип: переживает смерть iframe и продолжает отсчёт", () => {
  const b = makeBrowser();
  const a = b.open();
  b.clock.advance(400);
  a.es().emit("pre_sla", slaEvent(b.clock, { ticketId: "604", inSec: 180 }));
  b.clock.advance(600);
  closeToast(a, "604");
  b.clock.advance(300);
  a.destroy();
  b.clock.advance(30000);
  const next = b.recreate(a);
  b.clock.advance(1400);
  assert.ok(chip(next, "604"), "чип жив");
  assert.match(chip(next, "604").textContent, /через 2:2\d/);
});

// Свёрнутый отсчёт живёт по тем же правилам, что развёрнутый: по времени не гаснет.
// Снять его может только стоп-сигнал (крестика у чипа нет, он и есть «свёрнутое»).
test("чип: на нуле показывает «истёк» и остаётся висеть", () => {
  const b = makeBrowser();
  const a = b.open();
  b.clock.advance(400);
  a.es().emit("pre_sla", slaEvent(b.clock, { ticketId: "605", inSec: 20 }));
  b.clock.advance(600);
  closeToast(a, "605");
  b.clock.advance(20000);
  assert.match(chip(a, "605").textContent, /истёк/);
  b.clock.advance(3600000);
  assert.ok(chip(a, "605"), "через час всё ещё на месте");
  assert.match(chip(a, "605").textContent, /истёк/);
});

test("свёрнутость — состояние вкладки: во второй тост остаётся развёрнутым", () => {
  const b = makeBrowser();
  const a = b.open();
  const c = b.open();
  b.clock.advance(400);
  const ev = slaEvent(b.clock, { ticketId: "606", inSec: 180 });
  a.es().emit("pre_sla", ev);
  c.es().emit("pre_sla", ev);
  b.clock.advance(600);
  closeToast(a, "606");
  b.clock.advance(300);
  assert.ok(chip(a, "606"), "в первой свёрнут");
  assert.ok(c.doc.getElementById("asgn-sla-606"), "во второй по-прежнему развёрнут");
});

// HDE пересоздаёт iframe плагина на каждой навигации SPA (живьём — тысячи раз за смену).
// Узел отсчёта в top.document это переживает, а слушатели прошлого экземпляра — нет.
// Для обычного тоста цена была 11 секунд его жизни; для отсчёта — все три-четыре минуты:
// крестик не сворачивал, чип не разворачивался ни мышью, ни с клавиатуры.
test("уборщик возвращает обработчики тосту отсчёта: крестик снова сворачивает в чип", () => {
  const b = makeBrowser();
  const a = b.open();
  b.clock.advance(400);
  a.es().emit("pre_sla", slaEvent(b.clock, { ticketId: "610", inSec: 180, title: "Кассовый разрыв" }));
  b.clock.advance(600);
  const subBefore = a.toastSub();
  a.destroy();
  killListeners(a.doc.getElementById("asgn-sla-610")); // realm умер вместе со слушателями
  const next = b.recreate(a);
  b.clock.advance(1400);

  closeToast(next, "610");
  b.clock.advance(300);
  assert.equal(next.doc.getElementById("asgn-sla-610"), null, "крестик ожил — тост свернулся");
  assert.ok(chip(next, "610"), "и стал чипом");
  chip(next, "610").fire("click");
  b.clock.advance(600);
  assert.equal(next.toastSub(), subBefore, "тема и время события пережили и смерть iframe, и сворачивание");
});

test("уборщик возвращает обработчики чипу: клик и Enter снова разворачивают", () => {
  const b = makeBrowser();
  const a = b.open();
  b.clock.advance(400);
  a.es().emit("pre_sla", slaEvent(b.clock, { ticketId: "611", inSec: 180 }));
  b.clock.advance(600);
  closeToast(a, "611");
  b.clock.advance(300);
  a.destroy();
  killListeners(chip(a, "611"));
  const next = b.recreate(a);
  b.clock.advance(1400);
  chip(next, "611").fire("click");
  b.clock.advance(600);
  assert.ok(next.doc.getElementById("asgn-sla-611"), "клик по осиротевшему чипу разворачивает тост");

  const c = b.open();
  b.clock.advance(400);
  c.es().emit("pre_sla", slaEvent(b.clock, { ticketId: "612", inSec: 180 }));
  b.clock.advance(600);
  closeToast(c, "612");
  b.clock.advance(300);
  c.destroy();
  killListeners(chip(c, "612"));
  const next2 = b.recreate(c);
  b.clock.advance(1400);
  chip(next2, "612").fire("keydown", { key: "Enter", preventDefault() {}, stopPropagation() {} });
  b.clock.advance(600);
  assert.ok(next2.doc.getElementById("asgn-sla-612"), "и с клавиатуры тоже");
});

// Вторая строка тоста несёт ВРЕМЯ СОБЫТИЯ — инвариант проекта: страховка, чтобы старое
// уведомление нельзя было принять за новое. Разворот чипа собирал её заново из
// Date.now() и терял тему: тикет выглядел свежим, а тема — единственное, по чему его
// узнают, — пропадала.
test("чип: разворот возвращает тему и ВРЕМЯ СОБЫТИЯ, а не текущее время", () => {
  const b = makeBrowser();
  const a = b.open();
  b.clock.advance(400);
  a.es().emit("pre_sla", slaEvent(b.clock, { ticketId: "608", inSec: 180, title: "Не приходит письмо" }));
  b.clock.advance(600);
  const subBefore = a.toastSub();
  assert.match(subBefore, /Не приходит письмо/, "тема в тосте была");
  closeToast(a, "608");
  b.clock.advance(300);
  b.clock.advance(120000); // две минуты спустя «сейчас» — уже другая минута
  chip(a, "608").fire("click");
  b.clock.advance(600);
  assert.equal(a.toastSub(), subBefore, "та же строка: время события и тема");
});

// Ревью Task 8: div с role="button" не получает активацию по Enter/пробелу от браузера
// бесплатно (в отличие от настоящего <button>, каким сделан крестик тоста) — без
// обработчика keydown чип объявлен кнопкой для скринридера, а разворачивается только мышью.
test("чип: Enter с клавиатуры разворачивает его так же, как клик", () => {
  const b = makeBrowser();
  const a = b.open();
  b.clock.advance(400);
  a.es().emit("pre_sla", slaEvent(b.clock, { ticketId: "607", inSec: 180 }));
  b.clock.advance(600);
  closeToast(a, "607");
  b.clock.advance(300);
  chip(a, "607").fire("keydown", { key: "Enter", preventDefault() {}, stopPropagation() {} });
  b.clock.advance(600);
  assert.ok(a.doc.getElementById("asgn-sla-607"), "тост вернулся");
  assert.equal(chip(a, "607"), null, "чипа больше нет");
});

// Звук назначения и звук pre-SLA должны различаться на слух без взгляда на экран:
// ритм (2 ноты против 3), высота (восходящая пара против одной высокой) и тембр.
test("звук pre-SLA отличается от звука назначения ритмом, высотой и тембром", () => {
  const b = makeBrowser();
  const a = b.open();
  b.clock.advance(400);
  a.es().onmessage(event({ ticketId: "700", ts: 3000 }));
  b.clock.advance(600);
  const assigned = a.oscillators.slice();
  assert.equal(assigned.length, 2, "назначение — две ноты");
  assert.deepEqual(assigned.map((o) => o.freqs[0]), [880, 1175], "восходящая пара");
  assert.deepEqual(assigned.map((o) => o.type), ["sine", "sine"]);

  a.es().emit("pre_sla", slaEvent(b.clock, { ticketId: "701", inSec: 180 }));
  b.clock.advance(600);
  const sla = a.oscillators.slice(assigned.length);
  assert.equal(sla.length, 3, "pre-SLA — три ноты");
  assert.deepEqual(sla.map((o) => o.freqs[0]), [1480, 1480, 1480], "одна высота, без подъёма");
  assert.deepEqual(sla.map((o) => o.type), ["triangle", "triangle", "triangle"]);
});

test("звук pre-SLA звучит один раз на браузер при двух вкладках", () => {
  const b = makeBrowser();
  const a = b.open({ visible: true });
  const c = b.open({ visible: false });
  b.clock.advance(400);
  const ev = slaEvent(b.clock, { ticketId: "702", inSec: 180 });
  a.es().emit("pre_sla", ev);
  c.es().emit("pre_sla", ev);
  b.clock.advance(600);
  assert.equal(a.oscillators.length + c.oscillators.length, 3, "три ноты, а не шесть");
  assert.ok(a.doc.getElementById("asgn-sla-702"), "тост при этом в обеих вкладках");
  assert.ok(c.doc.getElementById("asgn-sla-702"));
});

test("на нуле отсчёта звука нет — сигнал один на цикл", () => {
  const b = makeBrowser();
  const a = b.open();
  b.clock.advance(400);
  a.es().emit("pre_sla", slaEvent(b.clock, { ticketId: "703", inSec: 20 }));
  b.clock.advance(600);
  const after = a.oscillators.length;
  b.clock.advance(21000);
  assert.match(a.toastHead(), /истёк/);
  assert.equal(a.oscillators.length, after, "сгорание видно цветом и текстом, звонить второй раз незачем");
});

test("системное уведомление pre-SLA — только при скрытой вкладке", () => {
  const b = makeBrowser();
  const hidden = b.open({ visible: false, notificationPermission: "granted" });
  b.clock.advance(400);
  hidden.es().emit("pre_sla", slaEvent(b.clock, { ticketId: "704", inSec: 180 }));
  b.clock.advance(600);
  assert.equal(hidden.notifications.length, 1);
  assert.match(hidden.notifications[0].title, /SLA по тикету #704/);

  const seen = b.open({ visible: true, notificationPermission: "granted" });
  b.clock.advance(400);
  seen.es().emit("pre_sla", slaEvent(b.clock, { ticketId: "705", inSec: 180 }));
  b.clock.advance(600);
  assert.equal(seen.notifications.length, 0);
});
