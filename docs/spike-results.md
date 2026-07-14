# Спайк HDE API — результаты (Task 0)

**Дата:** 2026-07-03. Инсталляция: `https://posiflora.helpdeskeddy.com/api/v2`. Все проверки read-only; мутации (назначение) и вебхук диспетчера — на этапе E2E (Task 9).

## Авторизация

- Basic auth: `base64(email:api_key)`. Ключ — UUID (36 симв.), создаётся в карточке пользователя; виден только главному администратору.
- Заголовок `Accept: application/json` обязателен для GET; `Content-Type` на GET не слать.
- **Ловушка:** на несуществующий путь `/api/v2/<нечто>` HDE отвечает `HTTP 200` + HTML-страницей логина (SPA), а не 404. Клиент обязан валидировать, что ответ — JSON.
- **Ловушка (локальная):** git bash (MSYS) конвертирует аргументы вида `"/users/"` в `C:/Program Files/Git/users/` — при отладке curl'ом/скриптами пути ломаются; пути с `?` не конвертируются.

## Rate limit

- 300 запросов/мин, при превышении — блок на 20 минут (дока).
- Заголовки ответа: `X-Rate-Limit: 300`, `X-Rate-Limit-Remaining: N` — доступны, наблюдались значения 279–284.
- Наши бюджеты (30/мин, 1000/сутки) — 10-кратный запас.

## Проверка 1: сотрудники, департамент, онлайн-статус ✅

- `GET /users/` БЕЗ фильтра отдаёт всех (50 773 юзера, 1693 страницы) — клиенты group id 1.
- **Рабочий фильтр: `GET /users/?group_list=2`** → 25 сотрудников одной страницей (total 25).
- Поля пользователя: `id` (число), `name`, `lastname`, `status` (`active|inactive|disabled|fired` — статус учётки), **`user_status`** — онлайн-статус: `online` («В сети»), `on-hold` («В ожидании»), `offline` («Не в сети»); `group: {id, type: "staff"|"user", name:{ru}}`; `department` — МАССИВ id (у большинства staff `[1,2,3,4]`).
- Группы staff: id 2 = «Администратор» (все техподы), есть группа «Сотрудник» (учётка «Сотрудник(Миграция)»). Берём `group_list` из env.
- Состав + статусы — ОДНИМ вызовом → кэш состава не нужен (спека: условие кэша не наступило).
- **Сервисные учётки в staff-группе** (нельзя назначать): Bot Notify=49447, Тех. Поддержка=45681, Отдел оплат=49487, Сотрудник(Миграция)=36389 → exclude-список в env `HDE_EXCLUDE_USERS`.
- Живая сверка: Алексей `on-hold` — совпало со скриншотом («В ожидании»). Отдел поддержки = department id **1** (`GET /departments/`: 1=Отдел поддержки, 2=Вторая линия, 3=Оборудование).

## Проверка 2: тикеты «в работе» для least-loaded ✅

- Статусы заявок инсталляции (`GET /statuses/`): `open`=«Открыто», `6`=«В ожидании», `v-processe`=«На удержании», `closed`=«Выполнено».
- **«В работе» = `open,6,v-processe`** (env `HDE_IN_WORK_STATUSES`).
- Рабочий запрос: `GET /tickets/?department_list=1&status_list=open,6,v-processe` → total 18, одна страница.
- **`data` у /tickets/ — ОБЪЕКТ (ключи = id), не массив** → `Object.values()`.
- Поля тикета: `id`, `status_id` (строка), `department_id` (число), **`owner_id` (число, `0` = исполнителя нет)**, `owner_name`. Плоские, не вложенный `owner.{id}`.
- Живые счётчики страницы 1: `{0:4, 67:4, 37089:5, 48268:5}` — соответствует реальности.
- Пагинация: `pagination: {total, per_page: 30, current_page, total_pages}`, параметр `page=N`.

## Проверка 3: вебхук диспетчера ⏸ (E2E, Task 9)

Требует ручной настройки в админке HDE (правило «поле НЕ ОК = Назначение на исполнителя» → Отправить вебхук). Проверить: тело вебхука (наличие `ticket_id`), срабатывание при изменении поля ботом, ретраи HDE при не-200.

## Проверка 4: назначение исполнителя ⏸ (E2E, Task 9) / подтверждено докой

- `PUT /tickets/{id}` с телом `{"owner_id": N}` — метод из официальной доки.
- Известные ошибки: `owner_id ... does not exist`, `owner_id value is incorrect, user must be with staff permissions` — т.е. HDE сам валидирует staff-права.
- Живой PUT — только на тестовом тикете на этапе E2E (мутация продовых данных).

## Следствия для hde.js (Task 4) — правки к коду плана

1. `listSupportStaff`: `GET /users/?group_list=${HDE_STAFF_GROUPS}` → фильтр: `group.type === "staff"`, `status === "active"`, `department.includes(Number(HDE_DEPARTMENT_ID))`, `!EXCLUDE.has(String(id))` → `{id: String(id), name: (name + " " + lastname).trim(), online: user_status === "online"}`.
2. `countInWork`: `GET /tickets/?department_list=...&status_list=...&page=N`; `Object.values(data)`; счёт по `owner_id`, пропуская `0`/`null`.
3. `getTicket`: `GET /tickets/{id}` → `ownerId = data.owner_id ? String(data.owner_id) : null`.
4. `assignTicket`: `PUT /tickets/{id}`, тело `{owner_id: Number(userId)}`, `Content-Type: application/json`.
5. Все запросы: `Accept: application/json`; ответ с не-JSON телом (HTML логина) → ошибка `e.code = "http"` с пометкой `non-JSON response` (страховка от «тихой» страницы логина).
6. `snapshot()` дополнительно отдаёт `rateRemaining` из последнего `X-Rate-Limit-Remaining`.
7. Новые env: `HDE_STAFF_GROUPS` (default `2`), `HDE_EXCLUDE_USERS` (csv id). `HDE_IN_WORK_STATUSES=open,6,v-processe`.

## Итоговые значения .env

```
HDE_BASE_URL=https://posiflora.helpdeskeddy.com/api/v2
HDE_DEPARTMENT_ID=1
HDE_IN_WORK_STATUSES=open,6,v-processe
HDE_STAFF_GROUPS=2
HDE_EXCLUDE_USERS=49447,45681,49487,36389
```

**Дополнение:** одиночный `GET /tickets/{id}` живьём проверен (оба варианта — со слэшем и без — отдают JSON; owner_id плоский, подтверждено).

## Спайк Identity: контекст плагина (LIVE, 2026-07-06)

- Глобальный `HDE` в плагине типа «Раздел»: `on, broadcast, listenPostMessages, watch, broadcastWatch, getState, setState, emit, request, ajax, webhook, saveVar, loadLibrary, vars (object), pluginId (number), JWT (string)`.
- **`HDE.JWT`** — подписанный токен в контексте плагина; кандидат на источник личности текущего пользователя (payload — спайк v2).
- **Ловушка `HDE.request`:** это axios POST на `/ru/plugin/request/{pluginId}` с телом form-urlencoded (`data[ключ]=значение`) — все значения становятся СТРОКАМИ по пути в HDE. Прокси HDE затем пересобирает JSON к нашему бекенду (content-type уважается), но типы уже потеряны: `{enabled: false}` доезжает как `{"enabled":"false"}`. Причина бага «галочка не выключается»; бекенд обязан нормализовать строковые booleans.
- Прокси HDE НЕ добавляет заголовков о пользователе: до бекенда доходят только наши собственные заголовки + x-real-ip/x-forwarded-* от nginx.
- У прокси плагинов свой rate limit: `x-plugin-rate-limit: 500`, `x-plugin-rate-limit-remaining` в ответах.
- Плагин «Раздел» живёт НЕ в iframe: DOM админки доступен (same-origin). `HDE.getState()` в «Разделе» — `{}` (данные заявки только в контексте заявки).
- `{{SERVER_VAR}}` подставляются на сервере HDE (в браузер уезжает литерал `%7B%7BPLUGIN_SECRET%7D%7D`, подстановка происходит в прокси).
- Cookie в контексте плагина: `document.cookie` пуст.

## GET /departments/ (LIVE, 2026-07-06)

- `GET /api/v2/departments/` работает под тем же Basic-auth; `data` — МАССИВ
  объектов `{id: число, name: строка}` (name плоская строка, не `{ru}`).
  На проде: 1=Отдел поддержки, 2=Вторая линия, 3=Оборудование.

## LIVE-формат GET /statuses/ (2026-07-06)

- **Структура:** `{ data: <массив> }` — массив объектов, не объект.
- **Элемент статуса:** `{ id: строка, name: {ru, en, ua} }` (name — мультиязычный объект).
- **Поле идентификатора:** `id` (строка: `"open"`, `"6"`, `"v-processe"`, `"closed"`).
- **Признак «закрытый»:** **отсутствует**; закрытые статусы определяются env `HDE_CLOSED_STATUSES` (текущий baseline верен).
- **Фактический ответ (сокращено):**
  ```json
  {
    "data": [
      {"id":"open","name":{"ru":"Открыто","en":"","ua":""}},
      {"id":"6","name":{"ru":"В ожидании","en":"","ua":""}},
      {"id":"v-processe","name":{"ru":"На удержании","en":"","ua":""}},
      {"id":"closed","name":{"ru":"Выполнено","en":"","ua":""}}
    ]
  }
  ```
- **Вывод:** формат совпадает с базовым предположением (Task 1). Правки кода не требуются.

## Спайк уведомлений (SSE) — 2026-07-14 ✅

Живая проверка в проде (консоль браузера под сотрудником id 98). Закрывает Task 1 плана `2026-07-14-assign-notifications`.

- **Плагины HDE хостятся same-origin:** HDE забирает наш HTML и отдаёт его с СВОЕГО домена — `https://posiflora.helpdeskeddy.com/custom/<uuid>.html`. Значит iframe плагина same-origin с HDE-страницей и МОЖЕТ читать `window.top` (DOM, скрипты, localStorage). Прежнее опасение про cross-origin снято.
- **Мост `HDE`** (внутри iframe) даёт методы: `on, broadcast, listenPostMessages, watch, broadcastWatch, getState, setState, emit, request, ajax, webhook, saveVar, loadLibrary, vars, pluginId`. `HDE.vars` содержит ТОЛЬКО заданные админом переменные плагина (напр. `{API_BASE}`) — id текущего юзера мост НЕ отдаёт.
- **id текущего сотрудника — из top-документа.** В инлайн-скрипте родителя есть блок гидратации `..."currentUser":{"userType":"staff","userId":98}...`. Плагин читает `window.top.document.scripts`, регуляркой достаёт `currentUser.userId`. На странице ровно один хит `"userId":98` — однозначно. Рекомендуемый парс: `"currentUser"\s*:\s*\{[^}]*?"userId"\s*:\s*(\d+)` (ключ `currentUser`, не случайный userId); fallback — общий `"userId":\s*(\d+)`. `userType:"staff"` можно использовать как гейт (уведомления только сотрудникам).
- **API v2 не годится для «кто я»:** `GET /api/v2/user` из браузера → `401 e-401 "Username or api key is incorrect"` (API v2 авторизуется username+api-key, не сессионной cookie; `HDE.request`/`ajax` ходят под сервисной учёткой AUTH_ID, а не под агентом). Поэтому id берём из top-документа, а не запросом.
- **iframe плагина 0×0** (`getBoundingClientRect` → w:0,h:0, `display:inline`). Тост ВНУТРИ iframe невидим. Решение: рендерить тост в `window.top.document.body` (same-origin разрешает) — оверлей поверх всей страницы, `position:fixed`. Звук играем из iframe (`new Audio`).
- **Глобальные плагины рендерятся на каждой странице:** на списке тикетов уже висят 2 плагина `/custom/*.html` (один — сторонний таймер `htw`, `API_BASE .../timer`). Подтверждает: наш уведомитель типа «Глобально» будет активен всегда.
- **Побочно:** сторонний тюнинг-скрипт «htw» (ключи `htw-*` в localStorage, в т.ч. `htw-list-98` — суффикс = id юзера) сам берёт id тем же способом (из top-документа).

### Остаётся проверить на деплое (не блокирует реализацию Task 8)
- Autoplay звука из iframe после клика по кнопке активации (низкий риск; гейтим кнопкой «Включить уведомления»).
- SSE-буферизация прод-nginx: проходит ли `X-Accel-Buffering: no` для `/assign/events` или нужен `proxy_buffering off;` в локейшене.
