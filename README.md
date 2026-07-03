# HDE Assign Plugin

Автоматическое назначение тикетов на исполнителей в Help Desk Eddy (HDE) по правилу диспетчера.

## Требования

- Node.js ≥ 22.5 (используется встроенный модуль `node:sqlite`; запуск с флагом `--experimental-sqlite`).

## Принцип работы

1. Диспетчер HDE создаёт правило: поле НЕ ОК → вебхук на `https://hde-bot.duckdns.org:8443/assign/webhook?key=<PLUGIN_SECRET>`
2. При срабатывании правила вебхук отправляет тикет на бекенд
3. Бекенд опрашивает HDE API для получения списка сотрудников «В сети» в отделе поддержки
4. Кандидат выбирается одним из двух алгоритмов (переключается в настройках):
   - **Вариант 1 — ротация по кругу:** среди онлайн-кандидатов тикет получает тот, у кого `last_assigned_ts` самый давний (round-robin без учёта нагрузки).
   - **Вариант 2 — справедливость:** тикет получает сотрудник с минимумом тикетов «в работе» (открыт / в ожидании / на удержании); при равенстве — тай-брейк тем же принципом, что и в варианте 1 (самое давнее назначение).
5. Тикет автоматически назначается на выбранного исполнителя

## Endpoints

nginx на порту 8443 проксирует `/assign/` → `http://127.0.0.1:3001/` с срезкой префикса (trailing slash в `proxy_pass`), поэтому внутренние пути в Express идут без `/assign`.

| Внутренний путь | Внешний URL (через nginx) | Метод | Назначение | Авторизация |
|---|---|---|---|---|
| `/webhook` | `https://hde-bot.duckdns.org:8443/assign/webhook` | POST | вебхук эскалации от диспетчера HDE | `?key=` или `key` в теле |
| `/health` | `.../assign/health` | GET | health-check | нет |
| `/stats` | `.../assign/stats` | GET | мониторинг запросов (html; `?format=json`) | `?key=` или `X-Plugin-Secret` |
| `/panel/state` | `.../assign/panel/state` | GET | состояние для мини-панели | `X-Plugin-Secret` |
| `/panel/settings` | `.../assign/panel/settings` | PATCH | смена алгоритма / вкл-выкл | `X-Plugin-Secret` |

## Переменные .env

| Переменная | Обязательна | Описание | Пример |
|------------|-----------|---------|--------|
| `PORT` | Нет | Порт бекенда | `3001` |
| `DB_PATH` | Нет | Путь к SQLite базе (по умолч. `./assign.db`) | `./assign.db` |
| `PLUGIN_SECRET` | Да | Секретный ключ для авторизации вебхуков | `change-me` |
| `HDE_ORIGIN` | Да | Базовый URL инсталляции HDE (для CORS) | `https://acc.helpdeskeddy.com` |
| `HDE_BASE_URL` | Да | URL API HDE v2 | `https://acc.helpdeskeddy.com/api/v2` |
| `HDE_AUTH_USER` | Да | Учётная запись для API (обычно администратор) | `admin@example.com` |
| `HDE_AUTH_TOKEN` | Да | API токен для авторизации | `change-me` |
| `HDE_DEPARTMENT_ID` | Да | ID отдела (где назначаются тикеты) | `1` |
| `HDE_IN_WORK_STATUSES` | Да | CSV статусов, считаемых «в работе» (для подсчёта нагрузки) | `open,6,v-processe` |
| `HDE_STAFF_GROUPS` | Нет | Staff group ID для фильтрации исполнителей | `2` |
| `HDE_EXCLUDE_USERS` | Нет | CSV ID сервисных учёток, исключаемых из назначения (боты, миграция) | `49447,45681,49487,36389` |

## Установка и запуск

### Локальная разработка

```bash
cd backend
cp .env.example .env
# Заполнить .env реальными значениями
npm install
npm start
```

### На VPS

```bash
# 0. Сервисный пользователь (сервис не должен исполняться под root/личным юзером)
sudo useradd -r -s /usr/sbin/nologin hde-assign
# либо замените User= в deploy/hde-assign.service на уже существующего сервисного пользователя

# 1. Подготовка директории (владелец пока $USER — для rsync/npm ниже)
sudo mkdir -p /opt/hde-assign && sudo chown $USER /opt/hde-assign

# 2. Копирование кода
rsync -a --exclude node_modules --exclude .env backend/ <vps>:/opt/hde-assign/backend/

# 3. Установка зависимостей и передача владения сервисному пользователю
ssh <vps> "cd /opt/hde-assign/backend && npm install --omit=dev"
ssh <vps> "sudo chown -R hde-assign /opt/hde-assign"  # после rsync/npm — иначе сервис не создаст assign.db

# 4. Копирование и активация systemd юнита
scp deploy/hde-assign.service <vps>:/tmp/
ssh <vps> "sudo mv /tmp/hde-assign.service /etc/systemd/system/ && sudo systemctl daemon-reload && sudo systemctl enable --now hde-assign"

# 5. Добавление nginx location
# Отредактировать конфиг на VPS и добавить содержимое deploy/nginx-assign.conf в блок server{} на порту 8443
scp deploy/nginx-assign.conf <vps>:/tmp/
ssh <vps> "cat /tmp/nginx-assign.conf"
# Затем вручную добавить в /etc/nginx/sites-available/... или /etc/nginx/conf.d/...

# 6. Проверка конфига и перезагрузка
ssh <vps> "sudo nginx -t && sudo systemctl reload nginx"
```

### Правило в диспетчере HDE

В HDE Admin → Dispatcher Rules:
```
Condition: [Field] [is not OK]
Action: Call webhook
URL: https://hde-bot.duckdns.org:8443/assign/webhook?key=<PLUGIN_SECRET>
Method: POST
```

## Разработка

### Тесты

```bash
cd backend
npm test
```

### Структура

- `backend/src/db.js` — SQLite база данных
- `backend/src/hde.js` — HDE API клиент (rate-limited)
- `backend/src/engine.js` — основная логика обработки очереди
- `backend/src/app.js` — Express приложение и endpoints
- `backend/src/stats.js` — счётчики запросов
- `backend/src/picker.js` — алгоритмы выбора исполнителя
- `backend/src/server.js` — точка входа
