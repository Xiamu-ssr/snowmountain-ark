#!/usr/bin/env sh
set -eu

ROOT=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
COMPOSE_FILE="$ROOT/docker-compose.prod.yml"
ENV_FILE="$ROOT/.env.production"
STOP_TIMEOUT=${DEPLOY_STOP_TIMEOUT_SECONDS:-30}
WAIT_TIMEOUT=${DEPLOY_WAIT_TIMEOUT_SECONDS:-180}

compose() {
  docker compose --env-file "$ENV_FILE" -f "$COMPOSE_FILE" "$@"
}

remove_runtime_containers() {
  # Session workspaces remain on disk. Containers are recreated lazily by the
  # Worker, so no obsolete runtime keeps memory after a release.
  for prefix in snowmountain-session- snowmountain-env-build-; do
    for id in $(docker ps -aq --filter "name=$prefix"); do
      docker rm -f "$id" >/dev/null
    done
  done
}

if [ ! -f "$ENV_FILE" ]; then
  echo "Missing $ENV_FILE" >&2
  exit 1
fi

if [ -f "$ROOT/data/snowmountain.db" ]; then
  "$ROOT/backup.sh" >/dev/null
fi

# Releases are deliberately stop-the-world. Do not run the previous and next
# stacks together on a small host. Bind-mounted data and backups are retained.
compose down --remove-orphans --timeout "$STOP_TIMEOUT"
remove_runtime_containers
compose build
compose up -d --remove-orphans --wait --wait-timeout "$WAIT_TIMEOUT"

# Dangling layers consume disk, not RAM; prune only layers made obsolete by the
# successful build. Named images and persistent data are untouched.
docker image prune -f >/dev/null

compose ps
