# Table Of Contents
- [MeritRank](#meritrank)
  * [Batch loading (cold start)](#batch-loading-cold-start)
  * [Stats collection (optional)](#stats-collection-optional)
- [Docker (dblink connector demo)](#docker-dblink-connector-demo)
- [Manual setup](#manual-setup)
  * [MeritRank service](#meritrank-service)
  * [PostgreSQL connector (SQL + dblink)](#postgresql-connector-sql--dblink)

# MeritRank
- [Core](core/README.md)
- [Service](service/README.md) — release **0.13.0** adds an optional PostgreSQL wire listener for the SQL connector
- [PSQL Connector](psql-connector/README.md) — stock PostgreSQL + `dblink` (replaces the old **pgrx** `pgmer2` extension)

## Batch loading (cold start)

After a service restart, loading many edges one-by-one with `mr_put_edge` can be slow. Use **batch loading** in one request:

- **SQL:** `mr_bulk_load_edges(src_arr, dst_arr, weight_arr, magnitude_arr, context_arr, timeout_msec)` — see [PSQL Connector](psql-connector/README.md#batch-loading).
- The service resets graph state, loads edges without computing walks, and blocks other requests until the load finishes. Walks are created lazily on the first score/graph/neighbor read per ego.

## Stats collection (optional)

Ops queue and processing-time stats are **off by default**. To enable them (e.g. for load testing or tuning), set `MERITRANK_COLLECT_STATS=true`. Then use **ResetStats** and **GetStats** on the binary protocol; see [Service](service/README.md) env vars.

# Docker (dblink connector demo)

A **private** two-container stack (no published ports) lives in [`docker-compose.dblink.yml`](docker-compose.dblink.yml). Export `MERITRANK_PG_PASSWORD` and `POSTGRES_PASSWORD`, bring the stack up, then run `configure.sql` from inside the Postgres container (see file header comments).

For production-shaped installs, use your own PostgreSQL host, [`psql-connector/install.sql`](psql-connector/install.sql), and per-database [`psql-connector/configure.sql`](psql-connector/configure.sql).

The old `mr-psql-connector` image (PostgreSQL + embedded pgrx `.so`) is **obsolete**; do not use it for new deployments.

# Manual setup

## MeritRank service

From the repo root:

```bash
cargo build --release -p meritrank_service
```

Run with env vars documented in [service/README.md](service/README.md). For the SQL connector you need at least:

- `MERITRANK_SERVER_ADDRESS` — bind address for **both** the binary protocol and (if enabled) the PG listener
- `MERITRANK_SERVER_PORT` — binary MeritRank protocol (Rust default `8080`; Docker image sets `10234`)
- `MERITRANK_PG_PORT` — optional PG listener (e.g. `10235`); **omit** to disable the listener
- `MERITRANK_PG_PASSWORD` — required when `MERITRANK_PG_PORT` is set (SCRAM for user `meritrank`)

Non-Postgres clients continue to use the **binary** protocol on `MERITRANK_SERVER_PORT`.

## PostgreSQL connector (SQL + dblink)

On PostgreSQL **17+** with the `dblink` extension available:

```bash
psql -d yourdb -f psql-connector/install.sql
psql -d yourdb \
  -v mr_host=127.0.0.1 \
  -v mr_port=10235 \
  -v mr_password='your-scram-secret' \
  -f psql-connector/configure.sql
```

Run `configure.sql` once as a privileged owner (foreign server + mapping for `CURRENT_USER`). For each other trusted role: owner grants `USAGE ON FOREIGN SERVER meritrank` and `CREATE USER MAPPING` with the SCRAM password — see [psql-connector/README.md](psql-connector/README.md#role-mapping-and-auth).

Migrating from `CREATE EXTENSION pgmer2` **0.9.1**: run [`psql-connector/migrate.sql`](psql-connector/migrate.sql) (detaches `mr_*` from the extension and replaces C bodies with SQL **in place**, preserving function OIDs and dependents); then owner `configure.sql` and per-role mappings as above. All **26** `mr_*` names/signatures remain, including compat helpers. Details: [psql-connector/README.md](psql-connector/README.md).

Smoke test (argument order matches the former pgrx signatures):

```sql
SELECT mr_create_context('my-context');
SELECT * FROM mr_put_edge('U1', 'U2', 1.0, '', -1);
SELECT * FROM mr_scores('U1');
```

Compat SQL helpers (`mr_service_url`, `mr_connector`, `mr_service`, `mr_rpc_attempts`, `mr_log_level`) are still present; version functions report **0.13.0**. `mr_zerorec` keeps its signature and errors as before. Data functions (scores, graph, edges, filters, sync, bulk load, etc.) match the former pgrx connector; see [psql-connector/README.md](psql-connector/README.md).
