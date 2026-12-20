#!/usr/bin/env bash
# Atomic migrate.sql: rollback on failed install.sql, then success; OID/signature/grant preservation.
set -euo pipefail

CONNECTOR_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
IMAGE="${MR_MIGRATION_IMAGE:-vbulavintsev/postgres-tentura:v0.9.1}"
CONTAINER="mr-migrate-test-$$"
NETWORK="mr-migrate-net-$$"
MR_DIR=/tmp/mr-connector
BROKEN_INSTALL="$(mktemp)"
FAIL_LOG="$(mktemp)"

cleanup() {
  rm -f "$BROKEN_INSTALL" "$FAIL_LOG"
  docker rm -f "$CONTAINER" >/dev/null 2>&1 || true
  docker network rm "$NETWORK" >/dev/null 2>&1 || true
}
trap cleanup EXIT

psql() {
  docker exec -i "$CONTAINER" psql -U postgres -d postgres -v ON_ERROR_STOP=on "$@"
}

migrate() {
  psql -f "$MR_DIR/migrate.sql"
}

printf '%s\n' "DO \$\$ BEGIN RAISE EXCEPTION 'deliberate broken install'; END \$\$;" >"$BROKEN_INSTALL"

docker network create "$NETWORK" >/dev/null
docker run --rm -d --name "$CONTAINER" --network "$NETWORK" \
  -e POSTGRES_PASSWORD=postgres "$IMAGE" >/dev/null

echo "Waiting for PostgreSQL..."
for _ in $(seq 1 90); do
  docker exec "$CONTAINER" pg_isready -h 127.0.0.1 -U postgres -q && break
  sleep 1
done
docker exec "$CONTAINER" pg_isready -h 127.0.0.1 -U postgres -q

docker exec "$CONTAINER" mkdir -p "$MR_DIR"
docker cp "$CONNECTOR_DIR/migrate.sql" "$CONTAINER:$MR_DIR/migrate.sql"
docker cp "$CONNECTOR_DIR/install.sql" "$CONTAINER:$MR_DIR/install.sql"

echo "Legacy pgmer2 + fixtures..."
psql <<'SQL'
CREATE EXTENSION IF NOT EXISTS pgmer2 WITH SCHEMA public;

CREATE ROLE mr_reader LOGIN PASSWORD 'reader';
GRANT USAGE ON SCHEMA public TO mr_reader;
GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA public TO mr_reader;

CREATE VIEW public.v_mr_scores AS
  SELECT * FROM mr_scores('U1', false, '', '', NULL, NULL, NULL, NULL, 0, 1);
GRANT SELECT ON public.v_mr_scores TO mr_reader;

DROP TABLE IF EXISTS public.mr_sig_before;
CREATE TABLE public.mr_sig_before AS
SELECT
  p.oid AS func_oid,
  p.proname,
  pg_get_function_arguments(p.oid) AS args,
  pg_get_function_result(p.oid) AS result,
  (p.oid::regprocedure)::text AS func_sig
FROM pg_proc p
JOIN pg_namespace n ON n.oid = p.pronamespace
WHERE n.nspname = 'public' AND p.proname LIKE 'mr\_%'
ORDER BY p.proname, func_sig;

DO $$
BEGIN
  IF (SELECT count(*) FROM public.mr_sig_before) <> 26 THEN
    RAISE EXCEPTION 'expected 26 mr_* baselines, got %',
      (SELECT count(*) FROM public.mr_sig_before);
  END IF;
  IF (SELECT extversion FROM pg_extension WHERE extname = 'pgmer2') IS DISTINCT FROM '0.9.1' THEN
    RAISE EXCEPTION 'pgmer2 0.9.1 required';
  END IF;
END $$;
SQL

echo "Rollback test (broken install.sql)..."
docker cp "$BROKEN_INSTALL" "$CONTAINER:$MR_DIR/install.sql"
set +e
migrate >"$FAIL_LOG" 2>&1
fail_rc=$?
set -e
if [[ "$fail_rc" -eq 0 ]]; then
  echo "migrate.sql should have failed with broken install.sql" >&2
  cat "$FAIL_LOG" >&2
  exit 1
fi

psql <<'SQL'
DO $$
BEGIN
  IF (SELECT extversion FROM pg_extension WHERE extname = 'pgmer2') IS DISTINCT FROM '0.9.1' THEN
    RAISE EXCEPTION 'pgmer2 not restored after failed migration (rollback broken)';
  END IF;
END $$;
SQL

echo "Real migration..."
docker cp "$CONNECTOR_DIR/install.sql" "$CONTAINER:$MR_DIR/install.sql"
migrate

echo "Post-migration assertions..."
psql <<'SQL'
DO $$
DECLARE
  n int;
  bad text;
BEGIN
  IF EXISTS (SELECT 1 FROM pg_extension WHERE extname = 'pgmer2') THEN
    RAISE EXCEPTION 'pgmer2 extension still present after migration';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_extension WHERE extname = 'dblink') THEN
    RAISE EXCEPTION 'dblink extension missing';
  END IF;

  SELECT count(*) INTO n FROM pg_proc p
  JOIN pg_namespace ns ON ns.oid = p.pronamespace
  WHERE ns.nspname = 'public' AND p.proname LIKE 'mr\_%';
  IF n <> 26 THEN
    RAISE EXCEPTION 'expected 26 public mr_* functions, got %', n;
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_class c JOIN pg_namespace ns ON ns.oid = c.relnamespace
    WHERE ns.nspname = 'public' AND c.relname = 'v_mr_scores' AND c.relkind = 'v'
  ) THEN
    RAISE EXCEPTION 'dependent view v_mr_scores missing';
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM information_schema.role_table_grants
    WHERE table_schema = 'public' AND table_name = 'v_mr_scores'
      AND grantee = 'mr_reader' AND privilege_type = 'SELECT'
  ) THEN
    RAISE EXCEPTION 'mr_reader lost SELECT on v_mr_scores';
  END IF;

  SELECT count(*) INTO n
  FROM public.mr_sig_before b
  JOIN information_schema.routine_privileges rp
    ON rp.routine_schema = 'public' AND rp.routine_name = b.proname
   AND rp.grantee = 'mr_reader' AND rp.privilege_type = 'EXECUTE';
  IF n <> 26 THEN
    RAISE EXCEPTION 'mr_reader EXECUTE grants: expected 26, got %', n;
  END IF;

  SELECT string_agg(b.func_sig, ', ' ORDER BY b.func_sig) INTO bad
  FROM public.mr_sig_before b
  LEFT JOIN pg_proc p ON p.oid = b.func_oid
  LEFT JOIN pg_namespace ns ON ns.oid = p.pronamespace
  LEFT JOIN pg_language l ON l.oid = p.prolang
  WHERE p.oid IS NULL
     OR ns.nspname <> 'public'
     OR l.lanname NOT IN ('sql', 'plpgsql')
     OR pg_get_function_result(p.oid) IS DISTINCT FROM b.result
     OR pg_get_function_arguments(p.oid) IS DISTINCT FROM b.args;

  IF bad IS NOT NULL THEN
    RAISE EXCEPTION 'function OID/args/result mismatch: %', bad;
  END IF;
END $$;
SQL

echo "Migration test passed."
