-- MeritRank SQL connector (dblink → PG wire JSON). Public mr_* API matches pgmer2.
-- Run configure.sql per database for foreign server "meritrank" (dblink_fdw).
-- Bound each call with remote timeout_ms; use SET LOCAL statement_timeout for multi-call statements.

CREATE EXTENSION IF NOT EXISTS dblink WITH SCHEMA public;

CREATE SCHEMA IF NOT EXISTS meritrank;

CREATE OR REPLACE FUNCTION meritrank.timeout_ms()
RETURNS bigint
LANGUAGE sql
STABLE
AS $$
  SELECT COALESCE(
    NULLIF(current_setting('meritrank.timeout_ms', true), '')::bigint,
    10000::bigint
  );
$$;

CREATE OR REPLACE FUNCTION meritrank._conn_name()
RETURNS text
LANGUAGE sql
STABLE
AS $$
  SELECT 'meritrank_' || (
    SELECT oid
    FROM pg_catalog.pg_roles
    WHERE rolname = current_user
  )::text;
$$;

CREATE OR REPLACE FUNCTION meritrank._disconnect()
RETURNS void
LANGUAGE plpgsql
AS $$
DECLARE
  cname text := meritrank._conn_name();
BEGIN
  IF cname = ANY (public.dblink_get_connections()) THEN
    PERFORM public.dblink_disconnect(cname);
  END IF;
END;
$$;

CREATE OR REPLACE FUNCTION meritrank._ensure_connected()
RETURNS void
LANGUAGE plpgsql
AS $$
DECLARE
  cname text := meritrank._conn_name();
BEGIN
  IF cname = ANY (public.dblink_get_connections()) THEN
    RETURN;
  END IF;
  PERFORM public.dblink_connect(cname, 'meritrank');
END;
$$;

CREATE OR REPLACE FUNCTION meritrank._rpc_inc()
RETURNS void
LANGUAGE plpgsql
VOLATILE
AS $$
DECLARE
  n bigint;
BEGIN
  n := COALESCE(
    NULLIF(current_setting('meritrank.rpc_attempts', true), ''),
    '0'::text
  )::bigint + 1;
  PERFORM set_config('meritrank.rpc_attempts', n::text, false);
END;
$$;

CREATE OR REPLACE FUNCTION meritrank._is_conn_failure(p_sqlstate text)
RETURNS boolean
LANGUAGE sql
IMMUTABLE
AS $$
  SELECT p_sqlstate LIKE '08%' OR p_sqlstate IN ('57P01', '57P02', '57P03', '58000', '58030');
$$;

CREATE OR REPLACE FUNCTION meritrank._is_idempotent_read(p_op text)
RETURNS boolean
LANGUAGE sql
IMMUTABLE
AS $$
  SELECT p_op = ANY (ARRAY[
    'mr_node_score', 'mr_scores', 'mr_graph', 'mr_neighbors',
    'mr_nodelist', 'mr_edgelist', 'mr_connected', 'mr_mutual_scores'
  ]);
$$;

CREATE OR REPLACE FUNCTION meritrank._query_text(p_op text, p_args json, p_timeout_ms bigint)
RETURNS text
LANGUAGE sql
IMMUTABLE
AS $$
  SELECT pg_catalog.json_build_object(
    'op', p_op,
    'args', p_args,
    'timeout_ms', p_timeout_ms
  )::text;
$$;

CREATE OR REPLACE FUNCTION meritrank._service_url()
RETURNS text
LANGUAGE sql
STABLE
AS $$
  SELECT format(
    'tcp://%s:%s',
    max(CASE WHEN o.option_name = 'host' THEN o.option_value END),
    max(CASE WHEN o.option_name = 'port' THEN o.option_value END)
  )
  FROM pg_catalog.pg_foreign_server AS s
  LEFT JOIN LATERAL pg_catalog.pg_options_to_table(s.srvoptions) AS o
    (option_name, option_value) ON true
  WHERE s.srvname = 'meritrank'
  GROUP BY s.oid
  HAVING count(*) > 0;
$$;

-- Single RPC transport: static public.dblink row shapes per op (no dynamic SQL).
CREATE OR REPLACE FUNCTION meritrank._rpc(
  p_op text,
  p_args json,
  p_timeout_ms bigint
)
RETURNS SETOF record
LANGUAGE plpgsql
AS $$
DECLARE
  cname text := meritrank._conn_name();
  payload text;
  eff_timeout bigint;
  retries integer := 0;
  st text;
BEGIN
  eff_timeout := COALESCE(p_timeout_ms, meritrank.timeout_ms());
  IF eff_timeout <= 0 THEN
    RAISE EXCEPTION 'meritrank timeout_ms must be positive'
      USING ERRCODE = '22023';
  END IF;
  payload := meritrank._query_text(p_op, p_args, eff_timeout);
  LOOP
    PERFORM meritrank._rpc_inc();
    BEGIN
      PERFORM meritrank._ensure_connected();

      CASE p_op
        WHEN 'mr_node_score', 'mr_scores', 'mr_neighbors', 'mr_mutual_scores', 'mr_fetch_new_edges' THEN
          RETURN QUERY
            SELECT *
            FROM public.dblink(cname, payload) AS r(
              src text,
              dst text,
              score_value_of_dst double precision,
              score_value_of_src double precision,
              score_cluster_of_dst integer,
              score_cluster_of_src integer
            );
        WHEN 'mr_graph' THEN
          RETURN QUERY
            SELECT *
            FROM public.dblink(cname, payload) AS r(
              src text,
              dst text,
              weight double precision,
              score_value_of_dst double precision,
              score_value_of_ego double precision,
              score_cluster_of_dst integer,
              score_cluster_of_ego integer
            );
        WHEN 'mr_edgelist', 'mr_put_edge' THEN
          RETURN QUERY
            SELECT *
            FROM public.dblink(cname, payload) AS r(
              src text,
              dst text,
              weight double precision
            );
        WHEN 'mr_nodelist' THEN
          RETURN QUERY
            SELECT *
            FROM public.dblink(cname, payload) AS r(node text);
        WHEN 'mr_connected' THEN
          RETURN QUERY
            SELECT *
            FROM public.dblink(cname, payload) AS r(src text, dst text);
        WHEN 'mr_get_new_edges_filter' THEN
          RETURN QUERY
            SELECT *
            FROM public.dblink(cname, payload) AS r(r bytea);
        WHEN 'mr_sync', 'mr_create_context', 'mr_delete_edge', 'mr_delete_node',
             'mr_set_zero_opinion', 'mr_bulk_load_edges', 'mr_set_new_edges_filter',
             'mr_reset', 'mr_recalculate_clustering' THEN
          RETURN QUERY
            SELECT *
            FROM public.dblink(cname, payload) AS r(r text);
        ELSE
          RAISE EXCEPTION 'internal meritrank op %', p_op USING ERRCODE = '22023';
      END CASE;
      RETURN;
    EXCEPTION
      WHEN query_canceled THEN
        PERFORM meritrank._disconnect();
        RAISE;
      WHEN OTHERS THEN
        GET STACKED DIAGNOSTICS st = RETURNED_SQLSTATE;
        PERFORM meritrank._disconnect();
        IF NOT meritrank._is_idempotent_read(p_op)
           OR retries >= 1
           OR NOT meritrank._is_conn_failure(st) THEN
          RAISE;
        END IF;
        retries := retries + 1;
    END;
  END LOOP;
END;
$$;

GRANT USAGE ON SCHEMA meritrank TO PUBLIC;

-- ---------------------------------------------------------------------------
-- Public API (26 signatures; SECURITY INVOKER default)
-- ---------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION public.mr_service_url()
RETURNS text
LANGUAGE sql
STABLE
AS $$ SELECT meritrank._service_url(); $$;

CREATE OR REPLACE FUNCTION public.mr_connector()
RETURNS text
LANGUAGE sql
IMMUTABLE
AS $$ SELECT '0.13.0'::text; $$;

CREATE OR REPLACE FUNCTION public.mr_rpc_attempts()
RETURNS bigint
LANGUAGE sql
VOLATILE
AS $$
  SELECT COALESCE(
    NULLIF(current_setting('meritrank.rpc_attempts', true), ''),
    '0'::text
  )::bigint;
$$;

CREATE OR REPLACE FUNCTION public.mr_service()
RETURNS text
LANGUAGE sql
IMMUTABLE
AS $$ SELECT '0.13.0'::text; $$;

CREATE OR REPLACE FUNCTION public.mr_node_score(
  src text,
  dst text,
  context text DEFAULT ''::text
)
RETURNS TABLE(
  src text,
  dst text,
  score_value_of_dst double precision,
  score_value_of_src double precision,
  score_cluster_of_dst integer,
  score_cluster_of_src integer
)
LANGUAGE sql
STABLE
AS $$
  SELECT s.src, s.dst, s.score_value_of_dst, s.score_value_of_src,
         s.score_cluster_of_dst, s.score_cluster_of_src
  FROM meritrank._rpc(
    'mr_node_score',
    pg_catalog.json_build_array($1, $2, $3),
    meritrank.timeout_ms()
  ) AS s(
    src text,
    dst text,
    score_value_of_dst double precision,
    score_value_of_src double precision,
    score_cluster_of_dst integer,
    score_cluster_of_src integer
  );
$$;

CREATE OR REPLACE FUNCTION public.mr_scores(
  src text,
  hide_personal boolean DEFAULT false,
  context text DEFAULT ''::text,
  kind text DEFAULT ''::text,
  lt double precision DEFAULT NULL::double precision,
  lte double precision DEFAULT NULL::double precision,
  gt double precision DEFAULT NULL::double precision,
  gte double precision DEFAULT NULL::double precision,
  index bigint DEFAULT 0,
  count bigint DEFAULT 16
)
RETURNS TABLE(
  src text,
  dst text,
  score_value_of_dst double precision,
  score_value_of_src double precision,
  score_cluster_of_dst integer,
  score_cluster_of_src integer
)
LANGUAGE sql
STABLE
AS $$
  SELECT s.src, s.dst, s.score_value_of_dst, s.score_value_of_src,
         s.score_cluster_of_dst, s.score_cluster_of_src
  FROM meritrank._rpc(
    'mr_scores',
    pg_catalog.json_build_array($1, $2, $3, $4, $5, $6, $7, $8, $9, $10),
    meritrank.timeout_ms()
  ) AS s(
    src text,
    dst text,
    score_value_of_dst double precision,
    score_value_of_src double precision,
    score_cluster_of_dst integer,
    score_cluster_of_src integer
  );
$$;

CREATE OR REPLACE FUNCTION public.mr_graph(
  ego text,
  focus text,
  context text DEFAULT ''::text,
  positive_only boolean DEFAULT false,
  index bigint DEFAULT 0,
  count bigint DEFAULT 16
)
RETURNS TABLE(
  src text,
  dst text,
  weight double precision,
  score_value_of_dst double precision,
  score_value_of_ego double precision,
  score_cluster_of_dst integer,
  score_cluster_of_ego integer
)
LANGUAGE sql
STABLE
AS $$
  SELECT g.src, g.dst, g.weight, g.score_value_of_dst, g.score_value_of_ego,
         g.score_cluster_of_dst, g.score_cluster_of_ego
  FROM meritrank._rpc(
    'mr_graph',
    pg_catalog.json_build_array($1, $2, $3, $4, $5, $6),
    meritrank.timeout_ms()
  ) AS g(
    src text,
    dst text,
    weight double precision,
    score_value_of_dst double precision,
    score_value_of_ego double precision,
    score_cluster_of_dst integer,
    score_cluster_of_ego integer
  );
$$;

CREATE OR REPLACE FUNCTION public.mr_neighbors(
  ego text,
  focus text,
  direction bigint,
  hide_personal boolean DEFAULT false,
  context text DEFAULT ''::text,
  kind text DEFAULT ''::text,
  lt double precision DEFAULT NULL::double precision,
  lte double precision DEFAULT NULL::double precision,
  gt double precision DEFAULT NULL::double precision,
  gte double precision DEFAULT NULL::double precision,
  index bigint DEFAULT 0,
  count bigint DEFAULT 16
)
RETURNS TABLE(
  src text,
  dst text,
  score_value_of_dst double precision,
  score_value_of_src double precision,
  score_cluster_of_dst integer,
  score_cluster_of_src integer
)
LANGUAGE sql
STABLE
AS $$
  SELECT s.src, s.dst, s.score_value_of_dst, s.score_value_of_src,
         s.score_cluster_of_dst, s.score_cluster_of_src
  FROM meritrank._rpc(
    'mr_neighbors',
    pg_catalog.json_build_array($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12),
    meritrank.timeout_ms()
  ) AS s(
    src text,
    dst text,
    score_value_of_dst double precision,
    score_value_of_src double precision,
    score_cluster_of_dst integer,
    score_cluster_of_src integer
  );
$$;

CREATE OR REPLACE FUNCTION public.mr_nodelist(context text DEFAULT ''::text)
RETURNS TABLE(node text)
LANGUAGE sql
STABLE
AS $$
  SELECT n.node
  FROM meritrank._rpc(
    'mr_nodelist',
    pg_catalog.json_build_array($1),
    meritrank.timeout_ms()
  ) AS n(node text);
$$;

CREATE OR REPLACE FUNCTION public.mr_edgelist(context text DEFAULT ''::text)
RETURNS TABLE(src text, dst text, weight double precision)
LANGUAGE sql
STABLE
AS $$
  SELECT e.src, e.dst, e.weight
  FROM meritrank._rpc(
    'mr_edgelist',
    pg_catalog.json_build_array($1),
    meritrank.timeout_ms()
  ) AS e(src text, dst text, weight double precision);
$$;

CREATE OR REPLACE FUNCTION public.mr_connected(
  src text,
  context text DEFAULT ''::text
)
RETURNS TABLE(src text, dst text)
LANGUAGE sql
STABLE
AS $$
  SELECT c.src, c.dst
  FROM meritrank._rpc(
    'mr_connected',
    pg_catalog.json_build_array($1, $2),
    meritrank.timeout_ms()
  ) AS c(src text, dst text);
$$;

CREATE OR REPLACE FUNCTION public.mr_mutual_scores(
  src text,
  context text DEFAULT ''::text
)
RETURNS TABLE(
  src text,
  dst text,
  score_value_of_dst double precision,
  score_value_of_src double precision,
  score_cluster_of_dst integer,
  score_cluster_of_src integer
)
LANGUAGE sql
STABLE
AS $$
  SELECT s.src, s.dst, s.score_value_of_dst, s.score_value_of_src,
         s.score_cluster_of_dst, s.score_cluster_of_src
  FROM meritrank._rpc(
    'mr_mutual_scores',
    pg_catalog.json_build_array($1, $2),
    meritrank.timeout_ms()
  ) AS s(
    src text,
    dst text,
    score_value_of_dst double precision,
    score_value_of_src double precision,
    score_cluster_of_dst integer,
    score_cluster_of_src integer
  );
$$;

CREATE OR REPLACE FUNCTION public.mr_get_new_edges_filter(src text)
RETURNS bytea
LANGUAGE sql
VOLATILE
AS $$
  SELECT f.r
  FROM meritrank._rpc(
    'mr_get_new_edges_filter',
    pg_catalog.json_build_array($1),
    meritrank.timeout_ms()
  ) AS f(r bytea);
$$;

CREATE OR REPLACE FUNCTION public.mr_sync(timeout_msec bigint DEFAULT 6000000)
RETURNS text
LANGUAGE sql
VOLATILE
AS $$
  SELECT t.r
  FROM meritrank._rpc(
    'mr_sync',
    pg_catalog.json_build_array($1),
    $1
  ) AS t(r text);
$$;

CREATE OR REPLACE FUNCTION public.mr_log_level(_log_level bigint DEFAULT 1)
RETURNS text
LANGUAGE sql
VOLATILE
AS $$ SELECT 'Ok'::text; $$;

CREATE OR REPLACE FUNCTION public.mr_create_context(context text)
RETURNS text
LANGUAGE sql
VOLATILE
AS $$
  SELECT t.r
  FROM meritrank._rpc(
    'mr_create_context',
    pg_catalog.json_build_array($1),
    meritrank.timeout_ms()
  ) AS t(r text);
$$;

CREATE OR REPLACE FUNCTION public.mr_put_edge(
  src text,
  dst text,
  weight double precision,
  context text DEFAULT ''::text,
  index bigint DEFAULT '-1'::integer
)
RETURNS TABLE(src text, dst text, weight double precision)
LANGUAGE sql
VOLATILE
AS $$
  SELECT e.src, e.dst, e.weight
  FROM meritrank._rpc(
    'mr_put_edge',
    pg_catalog.json_build_array($1, $2, $3, $4, $5),
    meritrank.timeout_ms()
  ) AS e(src text, dst text, weight double precision);
$$;

CREATE OR REPLACE FUNCTION public.mr_delete_edge(
  src text,
  dst text,
  context text DEFAULT ''::text,
  index bigint DEFAULT '-1'::integer
)
RETURNS text
LANGUAGE sql
VOLATILE
AS $$
  SELECT t.r
  FROM meritrank._rpc(
    'mr_delete_edge',
    pg_catalog.json_build_array($1, $2, $3, $4),
    meritrank.timeout_ms()
  ) AS t(r text);
$$;

CREATE OR REPLACE FUNCTION public.mr_delete_node(
  src text,
  context text DEFAULT ''::text,
  index bigint DEFAULT '-1'::integer
)
RETURNS text
LANGUAGE sql
VOLATILE
AS $$
  SELECT t.r
  FROM meritrank._rpc(
    'mr_delete_node',
    pg_catalog.json_build_array($1, $2, $3),
    meritrank.timeout_ms()
  ) AS t(r text);
$$;

CREATE OR REPLACE FUNCTION public.mr_set_zero_opinion(
  node text,
  score double precision,
  context text DEFAULT ''::text
)
RETURNS text
LANGUAGE sql
VOLATILE
AS $$
  SELECT t.r
  FROM meritrank._rpc(
    'mr_set_zero_opinion',
    pg_catalog.json_build_array($1, $2, $3),
    meritrank.timeout_ms()
  ) AS t(r text);
$$;

CREATE OR REPLACE FUNCTION public.mr_bulk_load_edges(
  src_arr text[],
  dst_arr text[],
  weight_arr double precision[],
  magnitude_arr bigint[],
  context_arr text[],
  timeout_msec bigint DEFAULT 120000
)
RETURNS text
LANGUAGE sql
VOLATILE
AS $$
  SELECT t.r
  FROM meritrank._rpc(
    'mr_bulk_load_edges',
    pg_catalog.json_build_array($1, $2, $3, $4, $5, $6),
    $6
  ) AS t(r text);
$$;

CREATE OR REPLACE FUNCTION public.mr_set_new_edges_filter(src text, filter bytea)
RETURNS text
LANGUAGE sql
VOLATILE
AS $$
  SELECT t.r
  FROM meritrank._rpc(
    'mr_set_new_edges_filter',
    pg_catalog.json_build_array($1, pg_catalog.encode($2, 'hex')),
    meritrank.timeout_ms()
  ) AS t(r text);
$$;

CREATE OR REPLACE FUNCTION public.mr_fetch_new_edges(
  src text,
  prefix text DEFAULT ''::text
)
RETURNS TABLE(
  src text,
  dst text,
  score_value_of_dst double precision,
  score_value_of_src double precision,
  score_cluster_of_dst integer,
  score_cluster_of_src integer
)
LANGUAGE sql
VOLATILE
AS $$
  SELECT s.src, s.dst, s.score_value_of_dst, s.score_value_of_src,
         s.score_cluster_of_dst, s.score_cluster_of_src
  FROM meritrank._rpc(
    'mr_fetch_new_edges',
    pg_catalog.json_build_array($1, $2),
    meritrank.timeout_ms()
  ) AS s(
    src text,
    dst text,
    score_value_of_dst double precision,
    score_value_of_src double precision,
    score_cluster_of_dst integer,
    score_cluster_of_src integer
  );
$$;

CREATE OR REPLACE FUNCTION public.mr_reset()
RETURNS text
LANGUAGE sql
VOLATILE
AS $$
  SELECT t.r
  FROM meritrank._rpc(
    'mr_reset',
    pg_catalog.json_build_array(),
    meritrank.timeout_ms()
  ) AS t(r text);
$$;

CREATE OR REPLACE FUNCTION public.mr_zerorec(
  _blocking boolean DEFAULT true,
  timeout_msec bigint DEFAULT 6000000
)
RETURNS text
LANGUAGE plpgsql
VOLATILE
AS $$
BEGIN
  RAISE EXCEPTION 'recalculate_zero has been removed'
    USING ERRCODE = '0A000';
END;
$$;

CREATE OR REPLACE FUNCTION public.mr_recalculate_clustering(
  _blocking boolean DEFAULT true,
  timeout_msec bigint DEFAULT 6000000
)
RETURNS text
LANGUAGE sql
VOLATILE
AS $$
  SELECT t.r
  FROM meritrank._rpc(
    'mr_recalculate_clustering',
    pg_catalog.json_build_array($1, $2),
    $2
  ) AS t(r text);
$$;
