#!/usr/bin/env bash
# Integration tests for SQL/dblink MeritRank connector.
# Run from repo root: bash psql-connector/test.sh
set -euo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
CONNECTOR_DIR="$REPO_ROOT/psql-connector"
PG_IMAGE="${PG_IMAGE:-postgres:17-alpine}"
CONTAINER_NAME="meritrank-pg-connector-test-$$"
# Test-only password; never read MERITRANK_PG_PASSWORD from the caller environment.
MR_PG_PASSWORD="mr_pg_connector_test_pw_$(openssl rand -hex 8)"
PGDATA_IN_CONTAINER="/tmp/mr_pgdata-$$"
PGSOCKET="/tmp"
TEST_DB="meritrank_connector_test"
SERVICE_PID=""
SERVICE_LOG=""

pick_port() {
  python3 -c 'import socket; s=socket.socket(); s.bind(("127.0.0.1", 0)); print(s.getsockname()[1]); s.close()'
}

wait_tcp() {
  local host=$1 port=$2 tries=${3:-45} i
  for ((i = 0; i < tries; i++)); do
    if (echo >/dev/tcp/"$host"/"$port") 2>/dev/null; then
      return 0
    fi
    sleep 1
  done
  return 1
}

docker_psql() {
  docker exec -u postgres "$CONTAINER_NAME" \
    psql -h "$PGSOCKET" -v ON_ERROR_STOP=1 "$@"
}

wait_pg() {
  local i
  for ((i = 0; i < 30; i++)); do
    if docker exec -u postgres "$CONTAINER_NAME" pg_isready -h "$PGSOCKET" -q; then
      return 0
    fi
    sleep 1
  done
  return 1
}

cleanup() {
  local st=$?
  if [[ -n $SERVICE_PID ]] && kill -0 "$SERVICE_PID" 2>/dev/null; then
    kill "$SERVICE_PID" 2>/dev/null || true
    wait "$SERVICE_PID" 2>/dev/null || true
  fi
  docker rm -f "$CONTAINER_NAME" >/dev/null 2>&1 || true
  if [[ -n $SERVICE_LOG && -f $SERVICE_LOG ]]; then
    echo "--- meritrank_service log ($SERVICE_LOG) ---"
    tail -n 200 "$SERVICE_LOG" 2>/dev/null || true
  fi
  exit "$st"
}
trap cleanup EXIT INT TERM

MR_SERVICE_PORT="$(pick_port)"
MR_PG_PORT="$(pick_port)"
SERVICE_LOG="$(mktemp /tmp/mr_service_log.XXXXXX)"

echo "== build meritrank_service (debug, --locked)"
(cd "$REPO_ROOT" && cargo build --locked -p meritrank_service --bin meritrank_service)

SERVICE_BIN="$REPO_ROOT/target/debug/meritrank_service"
export MERITRANK_SERVER_ADDRESS=127.0.0.1
export MERITRANK_SERVER_PORT="$MR_SERVICE_PORT"
export MERITRANK_PG_PORT="$MR_PG_PORT"
export MERITRANK_PG_PASSWORD="$MR_PG_PASSWORD"
export MERITRANK_SEED=42
export MERITRANK_NUM_WALKS=500

echo "== start meritrank_service (legacy :$MR_SERVICE_PORT pgwire :$MR_PG_PORT)"
"$SERVICE_BIN" >>"$SERVICE_LOG" 2>&1 &
SERVICE_PID=$!

if ! kill -0 "$SERVICE_PID" 2>/dev/null; then
  echo "meritrank_service exited before PG listener check" >&2
  exit 1
fi
if ! wait_tcp 127.0.0.1 "$MR_PG_PORT" 60; then
  echo "meritrank PG listener did not open on 127.0.0.1:$MR_PG_PORT (pg_server may not be wired yet)" >&2
  exit 1
fi
if ! kill -0 "$SERVICE_PID" 2>/dev/null; then
  echo "meritrank_service exited during PG listener wait" >&2
  exit 1
fi

for f in "$CONNECTOR_DIR/install.sql" "$CONNECTOR_DIR/configure.sql" "$CONNECTOR_DIR/test.sql"; do
  if [[ ! -f $f ]]; then
    echo "missing required file: $f" >&2
    exit 1
  fi
done

echo "== postgres container ($PG_IMAGE, --network host, socket-only)"
docker run -d --name "$CONTAINER_NAME" --network host \
  -e PGDATA="$PGDATA_IN_CONTAINER" \
  "$PG_IMAGE" sleep infinity >/dev/null

docker exec -u postgres "$CONTAINER_NAME" sh -ec "
  set -e
  mkdir -p '$PGDATA_IN_CONTAINER'
  initdb -D '$PGDATA_IN_CONTAINER' -A trust -U postgres >/dev/null
  {
    echo \"listen_addresses = ''\"
    echo \"unix_socket_directories = '$PGSOCKET'\"
  } >>'$PGDATA_IN_CONTAINER/postgresql.conf'
  pg_ctl -D '$PGDATA_IN_CONTAINER' -w start -l '$PGDATA_IN_CONTAINER/postgresql.log' \
    -o \"-c listen_addresses='' -c unix_socket_directories=$PGSOCKET\"
"

if ! wait_pg; then
  echo "postgres failed to start in container" >&2
  docker exec -u postgres "$CONTAINER_NAME" \
    tail -n 40 "$PGDATA_IN_CONTAINER/postgresql.log" 2>/dev/null >&2 || true
  exit 1
fi

docker_psql -d postgres -c "CREATE DATABASE $TEST_DB"

echo "== install.sql"
docker exec -i -u postgres "$CONTAINER_NAME" \
  psql -h "$PGSOCKET" -v ON_ERROR_STOP=1 -d "$TEST_DB" \
  <"$CONNECTOR_DIR/install.sql"

echo "== configure.sql (superuser postgres)"
docker exec -i -u postgres "$CONTAINER_NAME" \
  psql -h "$PGSOCKET" -v ON_ERROR_STOP=1 -d "$TEST_DB" \
  -v mr_host=127.0.0.1 \
  -v mr_port="$MR_PG_PORT" \
  -v mr_password="$MR_PG_PASSWORD" \
  <"$CONNECTOR_DIR/configure.sql"

echo "== test.sql (superuser)"
docker exec -i -u postgres "$CONTAINER_NAME" \
  psql -h "$PGSOCKET" -v ON_ERROR_STOP=1 -d "$TEST_DB" \
  -v mr_password="$MR_PG_PASSWORD" \
  <"$CONNECTOR_DIR/test.sql"

echo "== test.sql (non-superuser app role)"
docker exec -i -u postgres "$CONTAINER_NAME" \
  psql -h "$PGSOCKET" -v ON_ERROR_STOP=1 -d "$TEST_DB" \
  -v test_as_appuser=1 \
  -v mr_password="$MR_PG_PASSWORD" \
  <"$CONNECTOR_DIR/test.sql"

echo "== all connector SQL tests passed"
