#!/bin/sh
# Установка и обновление gigachat-web-bridge на любом Linux-дистрибутиве.
# Поддерживаются apt (Debian/Ubuntu), dnf/yum (Fedora/RHEL/Rocky/Alma),
# pacman (Arch), zypper (openSUSE), apk (Alpine).
#
# Запуск от root:
#   sh deploy/install.sh                      # клонировать с GitHub в /opt
#   sh deploy/install.sh --source /path/к/репо  # установить из локального каталога
#   sh deploy/install.sh --update             # обновить уже установленный мост
#
# Скрипт идемпотентен: повторный запуск обновляет код и перезапускает службу.

set -eu

APP_DIR=/opt/gigachat-web-bridge
DATA_DIR=/var/lib/gigachat-web-bridge
SVC_USER=gigachat
REPO_URL=https://github.com/Gopnik1255/gigachat-web-bridge.git
SOURCE=
START=1
UPDATE=0

usage() {
	cat <<'EOF'
Использование: sh deploy/install.sh [опции]

  --dir PATH       каталог приложения (по умолчанию /opt/gigachat-web-bridge)
  --data-dir PATH  каталог данных (по умолчанию /var/lib/gigachat-web-bridge)
  --user NAME      системный пользователь службы (по умолчанию gigachat)
  --source PATH    установить из локального каталога или git-URL
  --update         обновить существующую установку из git и перезапустить
  --no-start       установить, но не запускать службу
  -h, --help       эта справка
EOF
}

fail() {
	printf 'Ошибка: %s\n' "$*" >&2
	exit 1
}
step() {
	printf '\n==> %s\n' "$*"
}
warn() {
	printf 'Предупреждение: %s\n' "$*" >&2
}

while [ $# -gt 0 ]; do
	case "$1" in
		--dir) APP_DIR=$2; shift 2 ;;
		--data-dir) DATA_DIR=$2; shift 2 ;;
		--user) SVC_USER=$2; shift 2 ;;
		--source) SOURCE=$2; shift 2 ;;
		--update) UPDATE=1; shift ;;
		--no-start) START=0; shift ;;
		-h|--help) usage; exit 0 ;;
		*) fail "неизвестная опция: $1 (см. --help)" ;;
	esac
done

[ "$(id -u)" -eq 0 ] || fail "запусти от root: sudo sh deploy/install.sh"

step "Определяю пакетный менеджер"
if command -v apt-get >/dev/null 2>&1; then
	PKG=apt
elif command -v dnf >/dev/null 2>&1; then
	PKG=dnf
elif command -v yum >/dev/null 2>&1; then
	PKG=yum
elif command -v pacman >/dev/null 2>&1; then
	PKG=pacman
elif command -v zypper >/dev/null 2>&1; then
	PKG=zypper
elif command -v apk >/dev/null 2>&1; then
	PKG=apk
else
	PKG=unknown
fi
printf 'Пакетный менеджер: %s\n' "$PKG"

case "$PKG" in
	apt)
		export DEBIAN_FRONTEND=noninteractive
		;;
esac

if command -v apk >/dev/null 2>&1 && ldd --version 2>&1 | grep -qi musl; then
	LIBC=musl
else
	LIBC=glibc
fi
printf 'libc: %s\n' "$LIBC"

have_node_22() {
	command -v node >/dev/null 2>&1 || return 1
	major=$(node -p 'process.versions.node.split(".")[0]' 2>/dev/null || echo 0)
	[ "$major" -ge 22 ]
}

install_portable_node() {
	case "$(uname -m)" in
		x86_64|amd64) NODE_ARCH=x64 ;;
		aarch64|arm64) NODE_ARCH=arm64 ;;
		*) fail "нет готовой сборки Node.js для $(uname -m)" ;;
	esac
	base=https://nodejs.org/dist/latest-v22.x
	if command -v curl >/dev/null 2>&1; then
		fetch() { curl -fsSL "$1" -o "$2"; }
		sums=$(curl -fsSL "$base/SHASUMS256.txt")
	else
		fetch() { wget -qO "$2" "$1"; }
		sums=$(wget -qO- "$base/SHASUMS256.txt")
	fi
	file=$(printf '%s\n' "$sums" | grep -o "node-v22\.[0-9.]*-linux-$NODE_ARCH\.tar\.xz" | head -1)
	[ -n "$file" ] || fail "не нашёл архив Node.js 22 для linux-$NODE_ARCH"
	step "Ставлю Node.js 22 в /opt/node22"
	tmp=$(mktemp -d)
	fetch "$base/$file" "$tmp/node.tar.xz"
	mkdir -p /opt/node22
	tar -xJf "$tmp/node.tar.xz" --strip-components=1 -C /opt/node22
	rm -rf "$tmp"
	ln -sf /opt/node22/bin/node /usr/local/bin/node
	ln -sf /opt/node22/bin/npm /usr/local/bin/npm
	ln -sf /opt/node22/bin/npx /usr/local/bin/npx
	hash -r 2>/dev/null || true
}

step "Проверяю Node.js (нужен 22 или новее)"
if have_node_22; then
	printf 'Node.js: %s\n' "$(node -v)"
else
	case "$PKG" in
		apt)
			apt-get update -qq
			apt-get install -y -qq curl ca-certificates xz-utils >/dev/null
			install_portable_node
			;;
		dnf|yum)
			$PKG install -y -q curl ca-certificates xz >/dev/null
			install_portable_node
			;;
		pacman)
			pacman -Sy --noconfirm --needed curl xz >/dev/null
			install_portable_node
			;;
		zypper)
			zypper --non-interactive install -y curl xz >/dev/null
			install_portable_node
			;;
		apk)
			apk add --no-cache nodejs npm >/dev/null
			;;
		*)
			fail "не знаю, как поставить Node.js 22 в этой системе; поставь вручную и повтори"
			;;
	esac
	if ! have_node_22; then
		fail "не удалось получить Node.js 22+ (сейчас: $(node -v 2>/dev/null || echo нет))"
	fi
	printf 'Node.js: %s\n' "$(node -v)"
fi

command -v git >/dev/null 2>&1 || {
	step "Ставлю git"
	case "$PKG" in
		apt) apt-get update -qq && apt-get install -y -qq git >/dev/null ;;
		dnf|yum) $PKG install -y -q git >/dev/null ;;
		pacman) pacman -Sy --noconfirm --needed git >/dev/null ;;
		zypper) zypper --non-interactive install -y git >/dev/null ;;
		apk) apk add --no-cache git >/dev/null ;;
		*) fail "git не установлен, а пакетный менеджер не распознан" ;;
	esac
}

step "Ставлю зависимости Chromium"
if [ "$LIBC" = musl ]; then
	# Playwright не выпускает сборку Chromium под musl — берём системный из репозитория.
	apk add --no-cache chromium >/dev/null
	CHROMIUM_PATH=/usr/bin/chromium-browser
	[ -x "$CHROMIUM_PATH" ] || CHROMIUM_PATH=/usr/bin/chromium
	[ -x "$CHROMIUM_PATH" ] || fail "пакет chromium установился, но бинарник не найден"
	printf 'Системный Chromium: %s\n' "$CHROMIUM_PATH"
else
	case "$PKG" in
		apt)
			apt-get install -y -qq ca-certificates curl xz-utils libnss3 libnspr4 libatk1.0-0 \
				libatk-bridge2.0-0 libcups2 libdrm2 libxkbcommon0 libxcomposite1 libxdamage1 \
				libxfixes3 libxrandr2 libgbm1 libpango-1.0-0 libcairo2 libasound2 >/dev/null 2>&1 || \
				warn "не все системные библиотеки Chromium установились через apt"
			;;
		dnf|yum)
			$PKG install -y -q nss nspr atk at-spi2-atk cups-libs libdrm libxkbcommon \
				libXcomposite libXdamage libXfixes libXrandr mesa-libgbm pango cairo alsa-lib >/dev/null 2>&1 || \
				warn "не все системные библиотеки Chromium установились через $PKG"
			;;
		pacman)
			pacman -S --noconfirm --needed nss nspr atk at-spi2-atk libcups libdrm libxkbcommon \
				libxcomposite libxdamage libxfixes libxrandr mesa pango cairo alsa-lib >/dev/null 2>&1 || \
				warn "не все системные библиотеки Chromium установились через pacman"
			;;
		zypper)
			zypper --non-interactive install -y mozilla-nss mozilla-nspr atk at-spi2-atk cups-libs \
				libdrm libxkbcommon libXcomposite1 libXdamage1 libXfixes3 libXrandr2 libgbm1 \
				pango cairo libasound2 >/dev/null 2>&1 || \
				warn "не все системные библиотеки Chromium установились через zypper"
			;;
		*)
			warn "пакетный менеджер не распознан: системные библиотеки Chromium не проверены"
			;;
	esac
fi

step "Готовлю пользователя $SVC_USER"
if ! id "$SVC_USER" >/dev/null 2>&1; then
	if command -v useradd >/dev/null 2>&1; then
		useradd --system --home-dir "$DATA_DIR" --shell /usr/sbin/nologin "$SVC_USER" 2>/dev/null || \
			useradd -r -d "$DATA_DIR" -s /sbin/nologin "$SVC_USER"
	elif command -v adduser >/dev/null 2>&1; then
		adduser -S -D -H -h "$DATA_DIR" -s /sbin/nologin "$SVC_USER"
	else
		fail "не умею создавать пользователей в этой системе"
	fi
fi
mkdir -p "$DATA_DIR" "$DATA_DIR/sessions"
chown -R "$SVC_USER" "$DATA_DIR"
chmod 700 "$DATA_DIR"

step "Разворачиваю код в $APP_DIR"
if [ -n "$SOURCE" ]; then
	case "$SOURCE" in
		http://*|https://*|git@*|ssh://*)
			if [ -d "$APP_DIR/.git" ]; then
				git -C "$APP_DIR" remote set-url origin "$SOURCE"
				git -C "$APP_DIR" pull --ff-only
			else
				rm -rf "$APP_DIR"
				git clone --depth 1 "$SOURCE" "$APP_DIR"
			fi
			;;
		*)
			[ -d "$SOURCE" ] || fail "каталог $SOURCE не найден"
			mkdir -p "$APP_DIR"
			cp -a "$SOURCE"/. "$APP_DIR"/
			;;
	esac
elif [ -d "$APP_DIR/.git" ] && [ "$UPDATE" -eq 1 ]; then
	git -C "$APP_DIR" fetch --depth 1 origin main
	git -C "$APP_DIR" reset --hard FETCH_HEAD
elif [ ! -d "$APP_DIR/.git" ]; then
	if [ -d "$APP_DIR" ] && [ -n "$(ls -A "$APP_DIR" 2>/dev/null || true)" ]; then
		fail "$APP_DIR не пуст и не является git-копией; используй --source или очисти каталог"
	fi
	git clone --depth 1 "$REPO_URL" "$APP_DIR"
else
	printf 'Код уже на месте: %s\n' "$APP_DIR"
fi

step "Ставлю npm-зависимости"
cd "$APP_DIR"
# Браузер ставим отдельным шагом, чтобы не качать его дважды и не падать на musl.
if [ -f package-lock.json ]; then
	PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1 npm ci --omit=dev --no-audit --no-fund
else
	PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1 npm install --omit=dev --no-audit --no-fund
fi

if [ "$LIBC" = musl ]; then
	printf 'Chromium взяли из системы, Playwright-браузер не нужен.\n'
else
	step "Скачиваю Chromium для Playwright"
	PLAYWRIGHT_BROWSERS_PATH="$DATA_DIR/browsers" npx playwright install chromium
	PLAYWRIGHT_BROWSERS_PATH="$DATA_DIR/browsers" npx playwright install-deps chromium >/dev/null 2>&1 || \
		warn "install-deps не сработал; если Chromium не стартует, доставь библиотеки вручную"
	chown -R "$SVC_USER" "$DATA_DIR/browsers"
fi

step "Пишу конфигурацию /etc/gigachat-web-bridge.env"
if [ -f /etc/gigachat-web-bridge.env ]; then
	printf 'Файл уже существует, не трогаю.\n'
else
	{
		printf 'GIGACHAT_DATA_DIR=%s\n' "$DATA_DIR"
		printf 'GIGACHAT_HEADLESS=1\n'
		printf 'GIGACHAT_GUEST=auto\n'
		printf 'GIGACHAT_CHROMIUM_SANDBOX=0\n'
		[ "$LIBC" = musl ] && printf 'GIGACHAT_CHROMIUM_PATH=%s\n' "$CHROMIUM_PATH"
		[ "$LIBC" = musl ] || printf 'PLAYWRIGHT_BROWSERS_PATH=%s/browsers\n' "$DATA_DIR"
		chmod 600 /etc/gigachat-web-bridge.env
	} > /etc/gigachat-web-bridge.env
fi

step "Устанавливаю службу"
if command -v systemctl >/dev/null 2>&1 && [ -d /run/systemd/system ]; then
	install -m 644 "$APP_DIR/deploy/gigachat-web-bridge.service" /etc/systemd/system/gigachat-web-bridge.service
	# Подставляем пути, если каталоги отличаются от стандартных.
	sed -i "s#/opt/gigachat-web-bridge#$APP_DIR#g; s#/var/lib/gigachat-web-bridge#$DATA_DIR#g; s#^User=.*#User=$SVC_USER#; s#^Group=.*#Group=$SVC_USER#" \
		/etc/systemd/system/gigachat-web-bridge.service
	systemctl daemon-reload
	systemctl enable gigachat-web-bridge >/dev/null 2>&1 || true
	if [ "$START" -eq 1 ]; then
		systemctl restart gigachat-web-bridge
	fi
	INIT=systemd
elif command -v rc-service >/dev/null 2>&1; then
	install -m 755 "$APP_DIR/deploy/gigachat-web-bridge.openrc" /etc/init.d/gigachat-web-bridge
	sed -i "s#/opt/gigachat-web-bridge#$APP_DIR#g; s#/var/lib/gigachat-web-bridge#$DATA_DIR#g; s#^command_user=.*#command_user=\"$SVC_USER\"#" \
		/etc/init.d/gigachat-web-bridge
	rc-update add gigachat-web-bridge default >/dev/null 2>&1 || true
	if [ "$START" -eq 1 ]; then
		rc-service gigachat-web-bridge restart
	fi
	INIT=openrc
else
	warn "systemd/OpenRC не найдены: запусти мост вручную — node $APP_DIR/bridge.mjs"
	INIT=none
fi

if [ "$START" -eq 1 ] && [ "$INIT" != none ]; then
	step "Жду готовности /health"
	i=0
	while [ "$i" -lt 30 ]; do
		if command -v curl >/dev/null 2>&1 && curl -fsS --max-time 2 http://127.0.0.1:8765/health >/tmp/gigachat-health.json 2>/dev/null; then
			cat /tmp/gigachat-health.json
			printf '\n'
			break
		fi
		i=$((i + 1))
		sleep 1
	done
	[ "$i" -lt 30 ] || warn "мост не ответил за 30 секунд; смотри: journalctl -u gigachat-web-bridge -n 50 (или rc-service gigachat-web-bridge status)"
fi

cat <<EOF

Готово.

  Приложение:  $APP_DIR
  Данные:      $DATA_DIR
  Ключ API:    $DATA_DIR/bridge.key (создастся при первом запуске)
  Настройки:   /etc/gigachat-web-bridge.env

API: http://127.0.0.1:8765/v1
Проверка: curl -fsS http://127.0.0.1:8765/health

Ключи клиентов:  cd $APP_DIR && npm run keys -- create "Имя клиента"
Список:          npm run keys -- list
Ротация:         npm run keys -- rotate <id>
Отзыв:           npm run keys -- revoke <id>

Обновление:      sudo sh $APP_DIR/deploy/install.sh --update
EOF
