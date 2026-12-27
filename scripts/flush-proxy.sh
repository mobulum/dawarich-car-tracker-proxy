#!/bin/sh
# Triggers an immediate flush of buffered GPS points from dawarich-car-tracker-proxy
# to your Dawarich instance once Dawarich becomes healthy (e.g. on Unraid array startup).
#
# Required env vars (export or put in .env next to this script):
#   PROXY_URL          e.g. http://192.168.1.10:3011
#   PROXY_ADMIN_TOKEN  matching PROXY_ADMIN_TOKEN on the proxy container
# Optional:
#   LOCAL_HEALTH_URL   default: http://127.0.0.1:3010/api/v1/health
#   WAIT_MAX_SECONDS   default: 180

set -eu

SCRIPT_DIR="$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)"
if [ -f "$SCRIPT_DIR/.env" ]; then
  set -a
  # shellcheck disable=SC1091
  . "$SCRIPT_DIR/.env"
  set +a
fi

: "${PROXY_URL:?PROXY_URL is required}"
: "${PROXY_ADMIN_TOKEN:?PROXY_ADMIN_TOKEN is required}"
LOCAL_HEALTH_URL="${LOCAL_HEALTH_URL:-http://127.0.0.1:3010/api/v1/health}"
WAIT_MAX_SECONDS="${WAIT_MAX_SECONDS:-180}"
PROXY_URL="${PROXY_URL%/}"

echo "Waiting up to ${WAIT_MAX_SECONDS}s for Dawarich at ${LOCAL_HEALTH_URL}..."
elapsed=0
while [ "$elapsed" -lt "$WAIT_MAX_SECONDS" ]; do
  if curl -fsS -H "X-Forwarded-Proto: https" --max-time 5 "$LOCAL_HEALTH_URL" | grep -q '"status"[[:space:]]*:[[:space:]]*"ok"'; then
    echo "Dawarich is healthy after ${elapsed}s."
    break
  fi
  sleep 5
  elapsed=$((elapsed + 5))
done

if [ "$elapsed" -ge "$WAIT_MAX_SECONDS" ]; then
  echo "ERROR: Dawarich did not become healthy within ${WAIT_MAX_SECONDS}s." >&2
  exit 1
fi

echo "Triggering proxy flush at ${PROXY_URL}/_proxy/flush..."
response="$(curl -fsS -X POST \
  -H "Authorization: Bearer ${PROXY_ADMIN_TOKEN}" \
  --max-time 120 \
  "${PROXY_URL}/_proxy/flush")"
echo "Flush result: ${response}"
