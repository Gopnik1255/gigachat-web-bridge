# GigaChat Web Bridge

Мост поднимает **OpenAI-совместимый Chat Completions API** поверх веб-чата ГигаЧата. В клиенте укажи базовый URL с `/v1`, ключ моста и модель `gigachat`.

По умолчанию мост работает **без аккаунта**: открывает giga.chat в headless Chromium, попадает в гостевой чат и отвечает через него. Вход в Сбер ID нужен только если хочешь аккаунт с его лимитами и историей — тогда задай `GIGACHAT_GUEST=0` и один раз войди в профиль.

| Запрос | Назначение |
| --- | --- |
| `GET /health` | Готовность браузера, доступно без ключа |
| `GET /v1/models` | Список моделей |
| `GET /v1/models/gigachat` | Описание модели «Продуманный ответ» |
| `GET /v1/models/gigachat-fast` | Описание модели «Быстрый ответ» |
| `POST /v1/chat/completions` | Диалог, функции (`tools`), JSON или SSE (`stream: true`), изображения и файлы |

Используй `Authorization: Bearer <ключ>`. Без специального заголовка клиент передаёт нужную историю в `messages`. Для продолжения одного веб-чата добавляй `X-GigaChat-Session-Id` со своим постоянным ID диалога (1–128 символов `A–Z`, `a–z`, `0–9`, `_`, `-`). Мост сохраняет связь с веб-чатом на диске и отправляет только изменения. Плагин OpenCode в `opencode-plugin/` устанавливает заголовок сам.

## Режимы ответа

Мост повторяет два режима веб-чата и выбирает их полем `model`:

| Модель | Режим ГигаЧата | Когда использовать |
| --- | --- | --- |
| `gigachat` | «Продуманный ответ» | Задачи, где нужны рассуждение и проверка |
| `gigachat-fast` | «Быстрый ответ» | Короткие вопросы, пересказ, простые правки |

Режим хранится в профиле Chromium. Мост переключает его перед отправкой и возвращает прежнее значение после ответа, поэтому соседние запросы не влияют друг на друга. Изображения гостевой чат принимает только в «Быстром ответе» — для такого запроса мост временно включает его независимо от выбранной модели.

В OpenCode добавь `"X-GigaChat-Client": "opencode"` в `providers.gigachat-web.headers`: мост будет коротко напоминать ГигаЧату про действующие инструкции при каждой отправке. Текст инструкций передаётся в начале чата и по мере обновлений.

В каждом сообщении мост также просит модель не выбирать за пользователя: если для задачи нужно уточнение, ГигаЧат должен вызвать инструмент `question`, который OpenCode выполнит сам. Мост передаёт этот инструмент под именем `ask_user_opencode`: сайт ГигаЧата перехватывает имя `question` и рисует собственную анкету с радиокнопками, которую клиент не видит; в ответе клиенту имя возвращается как `question`. Если инструмент не передан, модель просят выбрать самый безопасный разумный вариант и продолжить. Режим задаёт `GIGACHAT_CLARIFY`: `auto` — только для клиентов с заголовком `X-GigaChat-Client: opencode`, `always` — для всех, `off` — выключить. Если сайт всё же показал анкету, мост превращает её в вызов `question`, а при невозможности — сам выбирает первый вариант и продолжает.

SSE выдаёт готовый ответ после завершения генерации в браузере. Мост поддерживает текст, изображения и файлы; `/v1/responses` недоступен. `temperature` и `max_tokens` передаются ГигаЧату как мягкая инструкция (краткость/подробность и длина ответа), а в ответе есть оценка `usage` (токены считаются примерно по 4 символа).

## Вложения

В `content` сообщения пользователя можно передавать части OpenAI Chat Completions:

```json
{"role":"user","content":[
  {"type":"text","text":"Что на картинке и в документе?"},
  {"type":"image_url","image_url":{"url":"data:image/png;base64,..."}},
  {"type":"file","file":{"filename":"отчёт.pdf","file_data":"data:application/pdf;base64,..."}}
]}
```

- Изображения (`image_url`) и файлы (`file_data`) принимаются только как `data:` URL в base64. `file_id` не поддерживается.
- За одно сообщение — до 12 вложений; общий размер запроса ограничен 4 МБ (base64 увеличивает файл примерно на треть).
- PDF и документы мост прикрепляет к полю ввода веб-чата. Изображения принимает только режим «Быстрый ответ»: мост включает его автоматически, а после ответа возвращает профилю «Продуманный ответ». Минимальный размер картинки — 100×100 пикселей.
- Вложения отправляются только с новой репликой пользователя. В истории они повторно не загружаются, чтобы не дублировать файлы в чате.
- Если ГигаЧат отклонит файл, API вернёт `422` с текстом причины (формат, размер и т. п.).

В OpenCode, чтобы клиент вообще отправлял такие части, у модели должны быть объявлены возможности ввода:

```json
"capabilities": { "tools": true, "input": ["text", "image", "pdf"], "output": ["text"] }
```

Модели-режимы добавляются в том же провайдере:

```json
"models": {
  "gigachat": { "name": "ГигаЧат (Продуманный)", "capabilities": { "tools": true, "input": ["text", "image", "pdf"], "output": ["text"] } },
  "gigachat-fast": { "name": "ГигаЧат (Быстрый)", "capabilities": { "tools": true, "input": ["text", "image", "pdf"], "output": ["text"] } }
}
```

Мост также распознаёт состояния «Думаю над ответом», «Вникаю в суть», «Ищу информацию» и не считает их отсутствием ответа: таймаут срабатывает только если генерация действительно зависла.


## Утилита скриншотов (учи.ру и т.п.)

`tools/uchi-shot.py` — простое окно-скриншотер: нажимаешь «Снять область», выделяешь задание на экране, скриншоты копятся с превью. Когда всё снято, кнопка «Отправить в ГигаЧат» отправляет все картинки разом в локальный мост (`gigachat-fast`, картинки) и показывает ответ в окне. Большие пачки автоматически делятся по 12 штук и по размеру запроса.

Запуск:

```sh
python3 tools/uchi-shot.py
```

Нужны Python-модули `PIL`, `requests`, `tkinter` и `gi` (PyGObject), а также запущенный мост. На KDE Plasma область выбирается через `spectacle -r`, на остальных рабочих столах — через системный портал (`xdg-desktop-portal`).

## Установка на любом Linux

Один скрипт сам определяет дистрибутив и ставит всё нужное: Node.js 22, системные библиотеки Chromium, службу и каталоги данных. Поддерживаются Debian/Ubuntu, Fedora/RHEL/Rocky/Alma, Arch, openSUSE и Alpine.

```sh
sudo sh deploy/install.sh
```

Скрипт клонирует [репозиторий](https://github.com/Gopnik1255/gigachat-web-bridge) в `/opt/gigachat-web-bridge`, выпускает ключ, ставит службу (systemd или OpenRC) и проверяет `/health`. Полезные варианты:

```sh
sudo sh deploy/install.sh --source /путь/к/репозиторию   # установка из локальной копии
sudo sh deploy/install.sh --update                      # обновление из git и перезапуск
sudo sh deploy/install.sh --dir /srv/bridge --data-dir /srv/bridge-data
sudo sh deploy/install.sh --no-start                    # только установка
```

Повторный запуск безопасен: код обновится, служба перезапустится, ключи и профиль останутся на месте.

### Вручную, без скрипта

```sh
git clone https://github.com/Gopnik1255/gigachat-web-bridge.git /opt/gigachat-web-bridge
cd /opt/gigachat-web-bridge
npm ci --omit=dev
npx playwright install chromium     # на Alpine: apk add chromium
sudo install -m 0644 deploy/gigachat-web-bridge.service /etc/systemd/system/
sudo systemctl daemon-reload && sudo systemctl enable --now gigachat-web-bridge
```

Служба запускает `node bridge.mjs` через `/usr/bin/env node`, поэтому Node.js может лежать в `/usr/local/bin` или `/opt/node22`. Если Chromium лежит не там, где ждёт Playwright, укажи `GIGACHAT_CHROMIUM_PATH=/usr/bin/chromium-browser`.

### Headless-запуск без root

Для запуска от обычного пользователя есть скрипт `deploy/start-headless.sh`: он выставляет `GIGACHAT_HEADLESS=1`, читает при необходимости `.env` из корня репозитория и запускает `bridge.mjs`. Вручную:

```sh
npm run start:headless
```

Пользовательская systemd-служба (без `sudo`) ставится из каталога репозитория:

```sh
sh deploy/install-user-service.sh
systemctl --user status gigachat-web-bridge
journalctl --user -u gigachat-web-bridge -f
```

Скрипт создаёт `~/.config/systemd/user/gigachat-web-bridge.service`, включает автозапуск и перезапускает мост. Настройки можно класть в `~/.config/gigachat-web-bridge.env` — служба подхватит их через `EnvironmentFile`.

## Гостевой режим (по умолчанию)

`GIGACHAT_GUEST=auto` — мост открывает giga.chat и пользуется гостевым чатом без входа. Ограничения гостя задаёт сам ГигаЧат: меньшее число сообщений и функций, история может очищаться. Когда лимит закончится, API вернёт `403` с подсказкой.

Проверить, что гость отвечает:

```sh
curl -fsS http://127.0.0.1:8765/v1/chat/completions \
  -H "Authorization: Bearer $(sudo cat /var/lib/gigachat-web-bridge/bridge.key)" \
  -H 'Content-Type: application/json' \
  -d '{"model":"gigachat","messages":[{"role":"user","content":"Привет!"}]}'
```

## Режим аккаунта (необязательно)

1. В `/etc/gigachat-web-bridge.env` поставь `GIGACHAT_GUEST=0`.
2. Один раз войди в профиль Chromium.

Если на сервере нет экрана, проще перенести готовый профиль с компьютера: выполни `npm run login` в локальной копии проекта, войди в ГигаЧат, закрой браузер и скопируй `~/.local/share/gigachat-web-bridge/chromium/` на сервер в `/var/lib/gigachat-web-bridge/chromium/` (мост при этом должен быть остановлен). Альтернатива — VNC:

```sh
ssh -t -L 5901:127.0.0.1:5901 user@VPS
sudo apt-get install -y xvfb x11vnc xauth        # или аналог в своём дистрибутиве
sudo systemctl stop gigachat-web-bridge
cd /opt/gigachat-web-bridge
sudo -H -u gigachat env GIGACHAT_DATA_DIR=/var/lib/gigachat-web-bridge \
  GIGACHAT_GUEST=0 PLAYWRIGHT_BROWSERS_PATH=/var/lib/gigachat-web-bridge/browsers \
  xvfb-run -a --server-args='-screen 0 1280x900x24' sh -c '
    x11vnc -localhost -rfbport 5901 -display "$DISPLAY" -auth "$XAUTHORITY" \
      -rfbauth "$HOME/.vnc/passwd" -forever &
    viewer=$!
    trap "kill $viewer 2>/dev/null || :" EXIT
    npm run login
  '
```

Открой VNC-клиент по адресу `127.0.0.1:5901`, войди в ГигаЧат, закрой браузер и запусти службу:

```sh
sudo systemctl start gigachat-web-bridge
curl -fsS http://127.0.0.1:8765/health
```

Когда сессия истечёт, API начнёт отвечать `403` — повтори вход тем же профилем.

### Подключение клиентов

Служба слушает `127.0.0.1:8765`. Для доступа снаружи направь домен на VPS и используй [пример Caddyfile](deploy/Caddyfile.example) с HTTPS. В приложении укажи `https://api.example.com/v1`, свой ключ и `gigachat`.

```sh
curl -fsS https://api.example.com/v1/chat/completions \
  -H "Authorization: Bearer $GIGACHAT_API_KEY" \
  -H 'Content-Type: application/json' \
  -d '{"model":"gigachat","messages":[{"role":"user","content":"Привет!"}]}'
```

## Управление ключами API

```sh
cd /opt/gigachat-web-bridge
npm run keys -- create "Open WebUI"
npm run keys -- create "Бот" --daily 200 --expires 30d
npm run keys -- list
npm run keys -- rotate "$KEY_ID"
npm run keys -- revoke "$KEY_ID"
```

`create` и `rotate` показывают секрет один раз. Для `rotate` и `revoke` подставь `KEY_ID` из `list`. Ключи действуют сразу: после `rotate` или `revoke` старый секрет не проходит авторизацию в новых запросах. В `api-keys.sqlite` хранятся хеши, имена и даты, без текста выданных ключей. Чаты разных именованных ключей разделены даже при одинаковом `X-GigaChat-Session-Id`.

`--daily N` задаёт дневной лимит запросов (0 — без ограничения), `--expires 30d` или `--expires 2026-12-31` — срок действия. Счётчик сбрасывается в полночь UTC. Когда лимит исчерпан, API отвечает `429` с `Retry-After` до полуночи UTC; после истечения срока — `403`. `list` показывает статус (`active`, `limited`, `expired`, `revoked`), запросы за сегодня и последний запрос.

Исходный ключ из `bridge.key` импортируется как `default` и продолжает работать. Если отзовёшь или ротируешь `default`, сам файл больше не даёт доступ. Если задан `GIGACHAT_API_KEY` или `GIGACHAT_API_KEY_FILE`, он заменяет `default`.

## Настройки сервера

Для systemd их можно добавить в `/etc/gigachat-web-bridge.env`. Для запуска без systemd используй `npm start` с теми же переменными.

| Переменная | Значение по умолчанию |
| --- | --- |
| `GIGACHAT_HOST` | `127.0.0.1`; `0.0.0.0` привяжет сервер ко всем IPv4-интерфейсам |
| `GIGACHAT_PORT` | `8765` |
| `GIGACHAT_HEADLESS` | `1` без графического экрана; в systemd задано `1` |
| `GIGACHAT_GUEST` | `auto` — гостевой чат без входа; `0` — только аккаунт из профиля |
| `GIGACHAT_CLARIFY` | `auto` — просить модель уточнять через `question` только клиентам OpenCode; `always` — всем; `off` — не просить |
| `GIGACHAT_CHROMIUM_SANDBOX` | `0` — Chromium запускается вне песочницы (нужно на VPS без user namespaces); `1` — включить песочницу |
| `GIGACHAT_CHROMIUM_PATH` | Не задан — Playwright использует свой Chromium; укажи путь к системному браузеру |
| `GIGACHAT_DATA_DIR` | `~/.local/share/gigachat-web-bridge` (с учётом `XDG_DATA_HOME`); в systemd `/var/lib/gigachat-web-bridge` |
| `GIGACHAT_API_KEY` или `GIGACHAT_API_KEY_FILE` | Файл `bridge.key` в каталоге данных, создаётся при первом запуске |
| `GIGACHAT_MAX_PENDING` | `16` — сколько запросов принимается одновременно, остальные ждут; при переполнении API отвечает `429` |
| `GIGACHAT_MAX_CONCURRENT` | `4` — сколько запросов реально работают в браузере параллельно; запросы одной сессии выполняются по очереди |
| `GIGACHAT_TIMEOUT_MS` | `300000` на один запрос после выхода из очереди |
| `GIGACHAT_WARM_PAGE` | `1` — держать заранее открытую страницу giga.chat для быстрого первого ответа; `0` — открывать при запросе |
| `GIGACHAT_WATCHDOG_SECONDS` | `600` — как часто проверять, что на странице видно поле ввода, и перезапускать Chromium при зависании; `0` — выключить |
| `GIGACHAT_CANARY_SECONDS` | `0` — выключена; например `900` раз в 15 минут отправляет тестовый вопрос «Ответь одним словом: 42» и перезапускает Chromium при сбое (расходует лимит гостя) |
| `GIGACHAT_DEBUG` | Не задан; `1` — печатать в stderr этапы, статусы сайта («Думаю», «Ищу»), анкеты, сырой ответ и вызов инструмента |
| `GIGACHAT_LOG_PROMPTS` | Не задан; `1` — печатать полный текст запроса, который уходит в ГигаЧат |
| `GIGACHAT_LOG_TOOLS` | Не задан; `1` — печатать имена инструментов, переданных OpenCode в запросе |
| `GIGACHAT_TRACE` | `1` — сохранять запросы, промпты, ответы ГигаЧата и результаты в `requests.jsonl` для TUI; `0` — выключить |

Каждый ответ моста содержит заголовок `X-GigaChat-Mode: pro` или `fast` — какой режим веб-чата реально использовался. Если для изображения пришлось временно включить «Быстрый ответ», добавляется `X-GigaChat-Image-Mode: fast`. Мост обслуживает несколько клиентов одновременно: разные сессии идут параллельно (до `GIGACHAT_MAX_CONCURRENT`), а запросы одной сессии выполняются по очереди, чтобы не перепутать сообщения в общем чате. Одинаковые запросы без `X-GigaChat-Session-Id` кэшируются на 60 секунд, а совпавшие одновременные запросы выполняются один раз.

Chromium запускается с `--no-sandbox`: это позволяет работать в контейнерах и на VPS, где user namespaces запрещены. Браузер открывает только giga.chat в отдельном профиле, но не держи на этой машине чужие чувствительные данные.

## Панель управления

`npm run tui` открывает TUI: слева сессии OpenCode, справа запросы выбранной сессии и полный разбор запроса — исходные сообщения, точный промпт в ГигаЧат, сырой ответ, анкеты, исправляющие повторы и итоговый вызов инструмента. Данные пишутся в `requests.jsonl` в каталоге `GIGACHAT_DATA_DIR` (ротация на 32 МБ). Файл содержит полные запросы и ответы, поэтому создаётся с правами `0600`.

```bash
npm run tui
# другой файл:
node tui.mjs --file /var/lib/gigachat-web-bridge/requests.jsonl
# один статичный снимок без интерактивного режима:
node tui.mjs --once
```

Клавиши: `Tab` — панель, `↑↓`/`jk` — выбор и прокрутка, `PgUp/PgDn`, `g`/`G` — начало и конец, `f` — полный экран, `r` — перечитать файл, `q` — выход. Шапка показывает состояние моста по `/health`; адрес можно переопределить через `GIGACHAT_HEALTH_URL`.

## Поддерживаемые системы

| Дистрибутив | Node.js | Chromium |
| --- | --- | --- |
| Debian, Ubuntu | Портативный Node 22 из nodejs.org | Playwright |
| Fedora, RHEL, Rocky, Alma | Портативный Node 22 | Playwright |
| Arch, openSUSE | Портативный Node 22 | Playwright |
| Alpine (musl) | `apk add nodejs` (нужен 22+) | Системный `chromium` через `GIGACHAT_CHROMIUM_PATH` |
| Прочие | Своими силами, нужен Node 22.18+ | `npx playwright install chromium` |
