#!/bin/sh
# Запуск gigachat-web-bridge в headless-режиме (Chromium без окна).
# Подходит для systemd-службы и ручного запуска:
#   deploy/start-headless.sh
# Дополнительные аргументы передаются в bridge.mjs.
set -eu

DIR=$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)
ENV_FILE=${GIGACHAT_ENV_FILE:-$DIR/.env}
if [ -f "$ENV_FILE" ]; then
	set -a
	. "$ENV_FILE"
	set +a
fi

export GIGACHAT_HEADLESS=1
: "${GIGACHAT_GUEST:=auto}"
: "${GIGACHAT_CHROMIUM_SANDBOX:=0}"
export GIGACHAT_GUEST GIGACHAT_CHROMIUM_SANDBOX

NODE_BIN=${NODE:-node}
if ! command -v "$NODE_BIN" >/dev/null 2>&1; then
	for candidate in /opt/node22/bin/node /usr/local/bin/node /usr/bin/node; do
		if [ -x "$candidate" ]; then
			NODE_BIN=$candidate
			break
		fi
	done
fi

cd "$DIR"
exec "$NODE_BIN" bridge.mjs "$@"
