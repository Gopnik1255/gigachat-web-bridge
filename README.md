# GigaChat Web Bridge

Мост поднимает **OpenAI-совместимый Chat Completions API** поверх веб-чата ГигаЧата. В клиенте укажи базовый URL с `/v1`, ключ моста и модель `gigachat`. Один экземпляр использует один браузерный профиль и аккаунт ГигаЧата.

| Запрос | Назначение |
| --- | --- |
| `GET /health` | Готовность браузера, доступно без ключа |
| `GET /v1/models` | Список моделей |
| `GET /v1/models/gigachat` | Описание модели |
| `POST /v1/chat/completions` | Текстовый диалог, функции (`tools`), JSON или SSE (`stream: true`) |

Используй `Authorization: Bearer <ключ>`. Без специального заголовка клиент передаёт нужную историю в `messages`. Для продолжения одного веб-чата добавляй `X-GigaChat-Session-Id` со своим постоянным ID диалога (1–128 символов `A–Z`, `a–z`, `0–9`, `_`, `-`). Мост сохраняет связь с веб-чатом на диске и отправляет только изменения. Плагин OpenCode в `opencode-plugin/` устанавливает заголовок сам.

В OpenCode добавь `"X-GigaChat-Client": "opencode"` в `providers.gigachat-web.headers`: мост будет коротко напоминать ГигаЧату про действующие инструкции при каждой отправке. Текст инструкций передаётся в начале чата и по мере обновлений.

SSE выдаёт готовый ответ после завершения генерации в браузере. Веб-чат принимает текст, поэтому API не предоставляет изображения, точный контроль `temperature`/`max_tokens` или `/v1/responses`.

## Установка на VPS (Debian/Ubuntu)

Нужен Node.js **22.18+** в `/usr/bin/node` (или укажи его путь в `ExecStart`). Скопируй каталог проекта без `node_modules` в `/opt/gigachat-web-bridge`.

```sh
sudo useradd --system --user-group --create-home \
  --home-dir /var/lib/gigachat-web-bridge --shell /usr/sbin/nologin gigachat
sudo chmod 0700 /var/lib/gigachat-web-bridge
cd /opt/gigachat-web-bridge
sudo npm ci --omit=dev
sudo node node_modules/playwright/cli.js install-deps chromium
sudo -H -u gigachat env PLAYWRIGHT_BROWSERS_PATH=/var/lib/gigachat-web-bridge/browsers \
  node node_modules/playwright/cli.js install --no-shell chromium
sudo install -m 0644 deploy/gigachat-web-bridge.service /etc/systemd/system/
sudo systemctl daemon-reload
```

### Первый вход в ГигаЧат

Войди через отдельную команду `npm run login` с тем же каталогом данных. Если на VPS нет рабочего стола, подключись по SSH с туннелем VNC: `ssh -t -L 5901:127.0.0.1:5901 user@VPS`. В этом SSH-терминале выполни:

```sh
sudo apt-get install -y xvfb x11vnc xauth
sudo systemctl stop gigachat-web-bridge
sudo -H -u gigachat x11vnc -storepasswd
cd /opt/gigachat-web-bridge
sudo -H -u gigachat env GIGACHAT_DATA_DIR=/var/lib/gigachat-web-bridge \
  PLAYWRIGHT_BROWSERS_PATH=/var/lib/gigachat-web-bridge/browsers \
  xvfb-run -a --server-args='-screen 0 1280x900x24' sh -c '
    x11vnc -localhost -rfbport 5901 -display "$DISPLAY" -auth "$XAUTHORITY" \
      -rfbauth "$HOME/.vnc/passwd" -forever &
    viewer=$!
    trap "kill $viewer 2>/dev/null || :" EXIT
    npm run login
  '
```

Открой VNC-клиент на своём компьютере по адресу `127.0.0.1:5901`, войди в веб-ГигаЧат в Chromium, закрой браузер и запусти службу:

```sh
sudo systemctl enable --now gigachat-web-bridge
sudo journalctl -u gigachat-web-bridge -n 30 --no-pager
curl -fsS http://127.0.0.1:8765/health
```

Если вход истёк и API отвечает `403`, повтори вход с этим же профилем. Исходный ключ создаётся в `/var/lib/gigachat-web-bridge/bridge.key`; для остальных клиентов [выпускай отдельные ключи](#управление-ключами-api).

### Подключение клиентов

Служба слушает `127.0.0.1:8765`. Для доступа снаружи направь домен на VPS и используй [пример Caddyfile](deploy/Caddyfile.example) с HTTPS. В приложении укажи `https://api.example.com/v1`, свой ключ и `gigachat`.

Пример запроса из клиента:

```sh
curl -fsS https://api.example.com/v1/chat/completions \
  -H "Authorization: Bearer $GIGACHAT_API_KEY" \
  -H 'Content-Type: application/json' \
  -d '{"model":"gigachat","messages":[{"role":"user","content":"Привет!"}]}'
```

## Управление ключами API

Из каталога проекта:

```sh
npm run keys -- create "Open WebUI"
npm run keys -- list
npm run keys -- rotate "$KEY_ID"
npm run keys -- revoke "$KEY_ID"
```

Для службы systemd запускай команды тем же пользователем и с тем же каталогом данных:

```sh
cd /opt/gigachat-web-bridge
sudo -H -u gigachat env GIGACHAT_DATA_DIR=/var/lib/gigachat-web-bridge \
  npm run keys -- create "Open WebUI"
```

`create` и `rotate` показывают секрет один раз. Для `rotate` и `revoke` подставь в `KEY_ID` идентификатор из `list`. Ключи действуют сразу: после `rotate` или `revoke` старый секрет не проходит авторизацию в новых запросах. В `api-keys.sqlite` хранятся хеши, имена и даты, без текста выданных ключей. Ротация сохраняет ID ключа и связанный с ним контекст. Чаты разных именованных ключей разделены даже при одинаковом `X-GigaChat-Session-Id`.

Существующий `bridge.key` импортируется как `default` и продолжает работать. Если отзовёшь или ротируешь `default`, исходный файл больше не даёт доступ: укажи действующий ключ в клиентах. Если задан `GIGACHAT_API_KEY` или `GIGACHAT_API_KEY_FILE`, он заменяет `default`; этот ключ меняется через настройки службы.

## Настройки сервера

Для systemd их можно добавить в `/etc/gigachat-web-bridge.env`. Для запуска без systemd используй `npm start` с теми же переменными.

| Переменная | Значение по умолчанию |
| --- | --- |
| `GIGACHAT_HOST` | `127.0.0.1`; `0.0.0.0` привяжет сервер ко всем IPv4-интерфейсам |
| `GIGACHAT_PORT` | `8765` |
| `GIGACHAT_HEADLESS` | `1` без графического экрана; в systemd задано `1` |
| `GIGACHAT_DATA_DIR` | `~/.local/share/gigachat-web-bridge` (с учётом `XDG_DATA_HOME`); в systemd `/var/lib/gigachat-web-bridge` |
| `GIGACHAT_API_KEY` или `GIGACHAT_API_KEY_FILE` | Файл `bridge.key` в каталоге данных, создаётся при первом запуске |
| `GIGACHAT_MAX_PENDING` | `2` (один запрос в браузере, остальные ждут); при заполнении очереди API отвечает `429` |
| `GIGACHAT_TIMEOUT_MS` | `300000` на один запрос после выхода из очереди |
