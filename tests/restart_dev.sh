#!/bin/sh
# Перезапуск локального сервера с чистой базой.
pkill -f "tests/dev_server.ts" 2>/dev/null; sleep 1
cd "$(dirname "$0")/.." && (POPUTI_TEST=1 deno run -A tests/dev_server.ts > /tmp/dev.log 2>&1 &)
for i in $(seq 1 30); do curl -s localhost:8787/config.js >/dev/null && exit 0; sleep 0.5; done; echo "dev server failed"; exit 1
