#!/bin/sh
# Устанавливает пользовательскую systemd-службу (без root) для текущего
# каталога репозитория и запускает мост в headless-режиме.
set -eu

DIR=$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)
DATA_DIR=${GIGACHAT_DATA_DIR:-${XDG_DATA_HOME:-$HOME/.local/share}/gigachat-web-bridge}
UNIT_DIR=${XDG_CONFIG_HOME:-$HOME/.config}/systemd/user
UNIT="$UNIT_DIR/gigachat-web-bridge.service"

if ! command -v systemctl >/dev/null 2>&1 || ! systemctl --user show-environment >/dev/null 2>&1; then
	echo "Ошибка: пользовательская сессия systemd недоступна." >&2
	exit 1
fi

mkdir -p "$UNIT_DIR"
sed \
	-e "s|%h/gigachat-web-bridge|$DIR|g" \
	-e "s|%h/.local/share/gigachat-web-bridge|$DATA_DIR|g" \
	-e "s|%h|$HOME|g" \
	"$DIR/deploy/gigachat-web-bridge.user.service" > "$UNIT"

systemctl --user daemon-reload
systemctl --user enable gigachat-web-bridge.service >/dev/null
systemctl --user restart gigachat-web-bridge.service
echo "Служба установлена: $UNIT"
echo "Проверить: systemctl --user status gigachat-web-bridge"
