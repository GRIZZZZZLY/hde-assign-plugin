// Диагностика плагинов HDE. Запускать в консоли браузера (F12) на любой странице
// HDE под сотрудником, у которого «уведомления не приходят». Ничего не меняет.
// Плагины хостятся same-origin (/custom/<uuid>.html), поэтому из top-документа
// видно и их содержимое, и их HDE.vars.
(async () => {
  const frames = [...document.querySelectorAll('iframe')].filter(f => /\/custom\//.test(f.src || ''));
  console.log('%c1) Плагинов /custom/ в DOM: ' + frames.length, 'font-weight:bold');
  const rows = [];
  for (const f of frames) {
    let txt = '';
    try { txt = await (await fetch(f.src)).text(); } catch (e) { txt = 'FETCH FAIL: ' + e.message; }
    let vars = null;
    try { vars = f.contentWindow.HDE && f.contentWindow.HDE.vars; } catch (e) {}
    const r = f.getBoundingClientRect();
    rows.push({
      файл: (f.src.split('/').pop() || '').slice(0, 12),
      байт: txt.length,
      'это уведомитель': /new EventSource/.test(txt),
      'это панель': /panel\/state/.test(txt),
      'секрет НЕ подставлен': /\{\{\s*PLUGIN_SECRET\s*\}\}/.test(txt),
      'vars': vars ? Object.keys(vars).join(',') : 'нет доступа',
      'API_BASE': vars && vars.API_BASE ? String(vars.API_BASE) : '—',
      'NOTIFY_SECRET задан': !!(vars && vars.NOTIFY_SECRET),
      'размер iframe': Math.round(r.width) + 'x' + Math.round(r.height),
    });
  }
  console.table(rows);

  console.log('%c2) id текущего сотрудника (как его ищет notify.html)', 'font-weight:bold');
  let t = ''; for (const s of document.scripts) t += s.textContent || '';
  const m = t.match(/"currentUser"\s*:\s*\{[^}]*?"userId"\s*:\s*(\d+)/) || t.match(/"userId"\s*:\s*(\d+)/);
  console.log(m ? 'найден: ' + m[1] : '%cНЕ НАЙДЕН — notify.html падает здесь и SSE не открывает', 'color:red');

  console.log('%c3) Бейдж ошибки уведомителя на странице', 'font-weight:bold');
  const b = document.getElementById('asgn-error-badge');
  console.log(b ? 'ЕСТЬ: ' + b.textContent : 'нет (плагин либо не запускался, либо стартовал без ошибок)');
  console.log('оверлей тостов:', document.getElementById('asgn-overlay') ? 'есть' : 'нет',
              '| кнопка «Включить уведомления»:', document.getElementById('asgn-bell-btn') ? 'есть' : 'нет/уже нажата');

  console.log('%c4) Прямая проверка: доходит ли браузер до бекенда на порт 8443', 'font-weight:bold');
  const nf = rows.find(r => r['это уведомитель'] && r['NOTIFY_SECRET задан']);
  let api = null, key = null;
  for (const f of frames) {
    try {
      const v = f.contentWindow.HDE && f.contentWindow.HDE.vars;
      if (v && v.API_BASE && v.NOTIFY_SECRET) { api = v.API_BASE; key = v.NOTIFY_SECRET; }
    } catch (e) {}
  }
  if (!api) {
    console.log('%cПеременные API_BASE/NOTIFY_SECRET не найдены ни в одном плагине — проверять нечем.', 'color:red');
    console.log('Ручная проверка порта: открыть в новой вкладке https://hde-bot.duckdns.org:8443/assign/health — должно быть {"ok":true,...}');
    return;
  }
  const uid = m ? m[1] : '0';
  const url = api + '/events?key=' + encodeURIComponent(key) + '&user=' + encodeURIComponent(uid);
  console.log('открываю тестовый SSE на 6 сек:', api + '/events?key=***&user=' + uid);
  const es = new EventSource(url);
  let got = 0;
  es.onopen = () => console.log('%cOPEN — поток подключился, сеть и порт 8443 в порядке', 'color:green');
  es.onmessage = (e) => { got++; console.log('событие:', e.data); };
  es.onerror = () => console.log('%cERROR readyState=' + es.readyState + (es.readyState === 0 ? ' (реконнект)' : ' (закрыт)') + ' — соединение до бекенда не установилось', 'color:red');
  setTimeout(() => { es.close(); console.log('тест закрыт, событий получено:', got); }, 6000);
})();
