# MeritRank PostgreSQL connector (pgmer2 SQL + dblink)

SQL functions in the **`public`** schema call the [MeritRank service](../service/README.md) over the **PostgreSQL wire protocol**. Your database stays **stock PostgreSQL** (no custom `.so`): apply plain SQL, enable **`dblink`**, and point a **`dblink_fdw`** foreign server at the service PG listener.

Service **0.13.0** adds that listener when `MERITRANK_PG_PORT` is set. The original **binary** protocol on `MERITRANK_SERVER_PORT` is unchanged for non-Postgres clients.

## Layout

| File | Purpose |
|------|---------|
| [`install.sql`](install.sql) | `CREATE EXTENSION IF NOT EXISTS dblink`; all **26** `mr_*` wrappers (`SECURITY INVOKER`). Idempotent via `CREATE OR REPLACE` where applicable. Does **not** create the foreign server. |
| [`configure.sql`](configure.sql) | Foreign server `meritrank` (`dblink_fdw`) and **`FOR CURRENT_USER`** mapping. Run **per database** after install as owner (creates server + owner mapping); other roles need **`USAGE`** + mapping from owner (see [Role mapping](#role-mapping-and-auth)). psql variables: `mr_host`, `mr_port`, `mr_password` (or env `MERITRANK_PG_PASSWORD`). |
| [`migrate.sql`](migrate.sql) | Upgrade from pgrx `pgmer2` **0.9.1**: `ALTER EXTENSION pgmer2 DROP FUNCTION …` detaches extension-owned `mr_*` without `DROP FUNCTION`, drops the empty extension, then applies `install.sql` so bodies become SQL while **preserving function OIDs** (and dependent views, grants). **`configure.sql` is still separate.** |

Private Docker demo: [`docker-compose.dblink.yml`](../docker-compose.dblink.yml) (no published ports).

## Fresh install

1. Start [MeritRank service](../service/README.md) **0.13.0+** with the PG listener: `MERITRANK_PG_PORT`, `MERITRANK_PG_PASSWORD`, `MERITRANK_SERVER_ADDRESS`.
2. On PostgreSQL **17+** (build with `dblink`):

```bash
psql -d yourdb -f psql-connector/install.sql
psql -d yourdb \
  -v mr_host=127.0.0.1 \
  -v mr_port=10235 \
  -v mr_password='your-scram-secret' \
  -f psql-connector/configure.sql
```

3. As a **privileged owner**, run `configure.sql` once to create the foreign server and a user mapping for **`CURRENT_USER`** (the owner). For each other trusted application role, grant **`USAGE ON FOREIGN SERVER meritrank`** and **`CREATE USER MAPPING`** (or `ALTER USER MAPPING`) **as owner** — see [Role mapping](#role-mapping-and-auth). A role may instead run `configure.sql` while connected as itself after `USAGE` is granted, to refresh only its own mapping.

## Migrating from pgrx `pgmer2`

1. Upgrade the service to a build with the PG listener; align `configure.sql` with its host, port, and password.
2. In a maintenance window:

```bash
psql -d yourdb -f psql-connector/migrate.sql
psql -d yourdb -v mr_host=... -v mr_port=... -v mr_password='...' \
  -f psql-connector/configure.sql
```

3. Re-run owner `configure.sql` or per-role mappings after service endpoint/password changes; re-check **`GRANT USAGE ON FOREIGN SERVER meritrank`** and `EXECUTE` on `mr_*` if needed.

Migration **does not** `DROP FUNCTION` the public `mr_*` API: it detaches them from `pgmer2`, removes the extension shell, and **`CREATE OR REPLACE`** installs SQL bodies in place so OIDs and dependents stay valid.

## Public SQL API (26 functions)

All signatures match pgmer2 **0.9.1** / the former pgrx `lib.rs` (`git show HEAD:psql-connector/src/lib.rs`).

| Category | Functions |
|----------|-----------|
| Reads | `mr_scores`, `mr_graph`, `mr_neighbors`, `mr_node_score`, `mr_mutual_scores`, `mr_nodelist`, `mr_edgelist`, `mr_connected` |
| Writes / admin on graph | `mr_put_edge`, `mr_delete_edge`, `mr_delete_node`, `mr_set_zero_opinion`, `mr_create_context`, `mr_reset`, `mr_sync`, `mr_bulk_load_edges`, `mr_recalculate_clustering` |
| Edge filters | `mr_get_new_edges_filter`, `mr_set_new_edges_filter`, `mr_fetch_new_edges` |
| Local / compat (no MeritRank wire `op`) | `mr_service_url()`, `mr_connector()`, `mr_service()`, `mr_rpc_attempts()`, `mr_log_level(bigint)` |
| Removed operation (signature kept) | `mr_zerorec(boolean, bigint)` — raises **`recalculate_zero has been removed`** (same as the old connector) |

Version helpers **`mr_connector()`** and **`mr_service()`** return **`0.13.0`**. **`mr_service_url()`** reports the configured dblink target (foreign server `meritrank` options). **`mr_rpc_attempts()`** counts wire attempts in the current backend; changes to the counter roll back with the transaction (`ROLLBACK` / failed subtransaction). **`mr_log_level()`** accepts the argument and returns `'Ok'` without changing the remote service.

## Contexts (D14)

Per [service/README.md](../service/README.md#one-node-class-isolated-contexts): contexts are **isolated** — a write only affects the named context; nothing is merged into the null context; new contexts start empty. SQL default context is `''` (empty string), matching the old connector’s `ctx()` behavior.

Example — edges in the default context vs a named context:

```sql
SELECT * FROM mr_put_edge('U1', 'U2', 1.0, '', -1);
SELECT * FROM mr_put_edge('U1', 'U3', 2.0, 'team-a', -1);
SELECT * FROM mr_edgelist('');        -- U1→U2 only
SELECT * FROM mr_edgelist('team-a');  -- U1→U3 only
```

## How a call reaches the service

```mermaid
sequenceDiagram
  participant App as SQL client
  participant PG as PostgreSQL
  participant DB as dblink
  participant MR as MeritRank PG listener

  App->>PG: SELECT mr_scores(...)
  PG->>DB: foreign server meritrank
  DB->>MR: Simple Query JSON
  MR->>DB: typed rows or scalar
  DB->>PG: SQL values
  PG->>App: result set
```

Graph/data functions use a single JSON object in a PostgreSQL **Simple Query**:

```json
{"op":"mr_scores","args":["U1",false,"","",null,null,null,null,0,16],"timeout_ms":10000}
```

- **`op`**: exact SQL function name (`mr_put_edge`, `mr_bulk_load_edges`, …) for functions that hit the service.
- **`args`**: **all** positional SQL parameters in order, including defaults PostgreSQL filled in. SQL `NULL` → JSON `null`. For `mr_scores`, ten arguments: `src`, `hide_personal`, `context`, `kind`, `lt`, `lte`, `gt`, `gte`, `index`, `count`.
- **`timeout_ms`**: per-request deadline on the PG listener.
- **`bytea`** (filters): hex in JSON **without** a `\x` prefix.

Return shapes match pgrx: composite row types for scores/graph/lists, `text` `'Ok'` for void-like ops, `bytea` for `mr_get_new_edges_filter`, and **`mr_put_edge`** returns a **row set** `(src, dst, weight)`, not plain `Ok`.

### `mr_put_edge` signature (positional)

```sql
mr_put_edge(src, dst, weight, context DEFAULT '', index DEFAULT -1)
```

```sql
SELECT * FROM mr_put_edge('U1', 'U2', 1.0, '', -1);
```

## dblink foreign server

`configure.sql` defines:

- Foreign server **`meritrank`** (`dblink_fdw`): host `mr_host`, port `mr_port`, `sslmode=disable`.
- User mapping for **`CURRENT_USER`** → remote user **`meritrank`**, password `mr_password` (must equal service `MERITRANK_PG_PASSWORD`).
- Named dblink connection reused by the SQL wrappers.

After an endpoint change, run `configure.sql` again as the server owner. When rotating the password, update the application mappings as well. Recycle existing sessions so they reconnect.

## Role mapping and auth

- Wrappers are **`SECURITY INVOKER`**: the connecting DB user’s foreign-server privileges and user mapping apply.
- **`GRANT USAGE ON FOREIGN SERVER meritrank TO app_role;`** — required in addition to `EXECUTE` on `mr_*`.
- Run **`configure.sql`** as a privileged owner (creates/updates the foreign server and **`CREATE USER MAPPING … FOR CURRENT_USER`** for that owner). For **other** trusted roles, the owner grants **`USAGE ON FOREIGN SERVER meritrank`**, then **`CREATE USER MAPPING FOR app_role SERVER meritrank OPTIONS (user 'meritrank', password '…');`** (password must match service `MERITRANK_PG_PASSWORD`).
- A user mapping grants **full** MeritRank graph operations available through `mr_*`. Grant mappings only to **trusted** roles; avoid patterns where an untrusted pooled connection can `SET ROLE` into a mapped role and inherit its MeritRank access.
- Remote auth is **SCRAM**; only user **`meritrank`** is accepted on the PG listener.
- **`sslmode=disable`**: no TLS on the dblink→service link. Use a private network, VPC, or Docker internal network — not the public internet without a trusted TLS front end.

Keep `mr_password` / `MERITRANK_PG_PASSWORD` out of tables, views, and application logs.

## Timeouts, cancellation, retries, and writes

| Mechanism | Behavior |
|-----------|----------|
| `timeout_msec` on `mr_sync`, `mr_bulk_load_edges`, `mr_recalculate_clustering`, … | Sent as `timeout_ms` on the wire (server-side processing deadline on the PG listener). |
| Other `mr_*` (service-backed) | Default `timeout_ms` from SQL (`meritrank.timeout_ms`, typically 10000) unless the wrapper passes an explicit value — **service processing only**, not full client wait time. |
| `statement_timeout` / `pg_cancel_backend()` | Bound how long the **PostgreSQL backend** waits on dblink; they do **not** automatically cancel in-flight work inside the MeritRank service. |
| Retries | At most one reconnect on transient read/connect errors within the same deadline — **not** configurable from SQL. |

**No transactional undo of writes:** graph mutations applied on the service stay applied if the SQL transaction **`ROLLBACK`s** or the dblink session errors afterward. PostgreSQL will **not** replay failed writes. Use idempotent application logic or explicit checks (`mr_edgelist`, etc.). For long calls, set **`SET LOCAL statement_timeout`** (and wire `timeout_ms` / `timeout_msec`) to values that fit your SLA.

## Batch loading

Prefer **`mr_bulk_load_edges`** over many `mr_put_edge` calls for cold start / backfill:

```sql
SELECT mr_bulk_load_edges(
  ARRAY['U1', 'U1', 'U2']::text[],
  ARRAY['U2', 'U3', 'U3']::text[],
  ARRAY[1.0, 2.0, 1.5]::float8[],
  ARRAY[0, 0, 0]::bigint[],
  ARRAY['', '', 'my_ctx']::text[],
  120000
);
```

Wire `args`: `[src_arr, dst_arr, weight_arr, magnitude_arr, context_arr, timeout_msec]` — **five** parallel arrays plus `timeout_msec` (default `120000` ms in SQL). Service behavior: [service/README.md](../service/README.md#batch-loading).

## Tests

- **Service / wire protocol:** `cargo test -p meritrank_service pg_rpc` and `pg_server` (JSON dispatch, SCRAM, encodings) — no PostgreSQL required.
- **SQL integration:** after `install.sql` + `configure.sql`, run [`test.sh`](test.sh) / [`test.sql`](test.sql) when present. Legacy `cargo pgrx test` applies only to the old pgrx branch.

## Errors

Failures surface as PostgreSQL errors with **`SQLSTATE`** when the service or connector supplies it; otherwise a generic error message — same spirit as the old extension.
