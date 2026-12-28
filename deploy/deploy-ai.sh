#!/bin/sh
set -eu

: "${IMAGE:?IMAGE is required}"
export HOME="${HOME:-/root}"
ENV_FILE="${ENV_FILE:-/etc/warding/ai.env}"
NAME=warding-ai
PORT=4000
MEMORY="${MEMORY:-512m}"
NETWORK=warding
QDRANT=warding-qdrant
QDRANT_IMAGE="${QDRANT_IMAGE:-qdrant/qdrant:latest}"
QDRANT_MEMORY="${QDRANT_MEMORY:-512m}"

registry="${IMAGE%%/*}"
region="$(echo "$registry" | cut -d. -f4)"
aws ecr get-login-password --region "$region" | docker login --username AWS --password-stdin "$registry"

previous="$(docker inspect --format '{{.Config.Image}}' "$NAME" 2>/dev/null || true)"

start() {
  docker rm -f "$NAME" >/dev/null 2>&1 || true
  docker run -d --name "$NAME" --restart unless-stopped \
    --memory "$MEMORY" --memory-swap "$MEMORY" \
    --network "$NETWORK" --env-file "$ENV_FILE" -p "127.0.0.1:${PORT}:4000" "$1" >/dev/null
}

ensure_qdrant() {
  docker network create "$NETWORK" >/dev/null 2>&1 || true
  if [ "$(docker inspect --format '{{.State.Running}}' "$QDRANT" 2>/dev/null || true)" = "true" ]; then
    return 0
  fi
  docker rm -f "$QDRANT" >/dev/null 2>&1 || true
  docker run -d --name "$QDRANT" --restart unless-stopped \
    --memory "$QDRANT_MEMORY" --memory-swap "$QDRANT_MEMORY" \
    --network "$NETWORK" -v warding-qdrant:/qdrant/storage "$QDRANT_IMAGE" >/dev/null
}

index_docs() {
  i=0
  while [ "$i" -lt 10 ]; do
    if docker exec "$NAME" node src/support/cli.ts docs; then
      return 0
    fi
    i=$((i + 1))
    sleep 3
  done
  echo "docs indexing failed; the support bot will answer 'not found' until it succeeds" >&2
  return 1
}

wait_healthy() {
  i=0
  while [ "$i" -lt 20 ]; do
    if curl -fsS -o /dev/null "http://127.0.0.1:${PORT}/health"; then
      return 0
    fi
    i=$((i + 1))
    sleep 2
  done
  return 1
}

[ -r "$ENV_FILE" ] || { echo "env file not found: $ENV_FILE" >&2; exit 1; }
docker pull "$IMAGE"
ensure_qdrant

if start "$IMAGE" && wait_healthy; then
  index_docs || true
  echo "deployed $IMAGE"
  exit 0
fi

docker logs --tail 50 "$NAME" || true
if [ -n "$previous" ]; then
  start "$previous" || true
  echo "deploy failed; restored $previous" >&2
else
  docker rm -f "$NAME" >/dev/null 2>&1 || true
  echo "deploy failed; no previous container" >&2
fi
exit 1
