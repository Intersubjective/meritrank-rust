-- MeritRank dblink connector integration tests. Run via psql-connector/test.sh
-- Superuser pass: helpers + full suite. Second pass: -v test_as_appuser=1

\set ON_ERROR_STOP on
\set QUIET 1

\if :{?test_as_appuser}

\if :{?mr_password}
\else
\set mr_password ''
\endif

DO $app$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'mr_test_app') THEN
    CREATE ROLE mr_test_app LOGIN PASSWORD 'mr_test_app_pw' NOSUPERUSER;
  END IF;
END;
$app$;

DO $grant$
BEGIN
  EXECUTE format('GRANT CONNECT ON DATABASE %I TO mr_test_app', current_database());
END;
$grant$;
GRANT USAGE ON SCHEMA public TO mr_test_app;
GRANT USAGE ON SCHEMA meritrank TO mr_test_app;
GRANT USAGE ON SCHEMA mr_test TO mr_test_app;
GRANT USAGE ON FOREIGN SERVER meritrank TO mr_test_app;
GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA meritrank TO mr_test_app;
GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA mr_test TO mr_test_app;
GRANT EXECUTE ON FUNCTION public.dblink_connect_u(text, text) TO mr_test_app;
GRANT EXECUTE ON FUNCTION public.dblink(text, text) TO mr_test_app;
GRANT EXECUTE ON FUNCTION public.dblink_disconnect(text) TO mr_test_app;
GRANT EXECUTE ON FUNCTION public.dblink_get_connections() TO mr_test_app;
GRANT EXECUTE ON FUNCTION public.mr_reset() TO mr_test_app;
GRANT EXECUTE ON FUNCTION public.mr_sync(bigint) TO mr_test_app;
GRANT EXECUTE ON FUNCTION public.mr_put_edge(text, text, double precision, text, bigint) TO mr_test_app;
GRANT EXECUTE ON FUNCTION public.mr_nodelist(text) TO mr_test_app;

CREATE USER MAPPING IF NOT EXISTS FOR mr_test_app SERVER meritrank
  OPTIONS (user 'meritrank', password :'mr_password');
ALTER USER MAPPING FOR mr_test_app SERVER meritrank
  OPTIONS (SET user 'meritrank', SET password :'mr_password');

ALTER USER MAPPING FOR mr_test_app SERVER meritrank
  OPTIONS (SET password 'mr_wrong_app_pw');
SET ROLE mr_test_app;
SELECT mr_test.disconnect();
SELECT mr_test.expect_error($$SELECT mr_sync(1000)$$, 'establish connection');
RESET ROLE;
ALTER USER MAPPING FOR mr_test_app SERVER meritrank
  OPTIONS (SET password :'mr_password');

SET ROLE mr_test_app;
SELECT mr_test.graph_reset();
SELECT * FROM mr_put_edge('U1', 'U2', 1.0, NULL, -1);
SELECT mr_sync(1000);
SELECT mr_test.assert_true((SELECT count(*) FROM mr_nodelist(NULL)) >= 2, 'app nodelist');
SELECT mr_test.assert_true(mr_sync(1000) = 'Ok', 'app sync');
RESET ROLE;

\else

CREATE SCHEMA IF NOT EXISTS mr_test;

CREATE OR REPLACE FUNCTION mr_test.fail(msg text) RETURNS void
LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'ASSERT: %', msg; END; $$;

CREATE OR REPLACE FUNCTION mr_test.assert_true(cond boolean, msg text) RETURNS void
LANGUAGE plpgsql AS $$
BEGIN
  IF cond IS NOT TRUE THEN PERFORM mr_test.fail(msg); END IF;
END;
$$;

CREATE OR REPLACE FUNCTION mr_test.expect_error(sql text, substr text) RETURNS void
LANGUAGE plpgsql AS $$
DECLARE err_msg text;
BEGIN
  BEGIN EXECUTE sql; PERFORM mr_test.fail(format('expected error %L for %s', substr, sql));
  EXCEPTION WHEN OTHERS THEN
    GET STACKED DIAGNOSTICS err_msg = MESSAGE_TEXT;
    IF SQLSTATE = 'P0001' AND err_msg LIKE 'ASSERT:%' THEN RAISE; END IF;
    IF err_msg NOT ILIKE '%' || substr || '%' THEN
      RAISE EXCEPTION 'wrong error % (wanted %)', err_msg, substr;
    END IF;
  END;
END;
$$;

CREATE OR REPLACE FUNCTION mr_test.graph_reset() RETURNS void LANGUAGE plpgsql AS $$
BEGIN PERFORM public.mr_reset(); PERFORM public.mr_sync(1000); END;
$$;

CREATE OR REPLACE FUNCTION mr_test.disconnect() RETURNS void LANGUAGE plpgsql AS $$
BEGIN
  BEGIN
    PERFORM public.dblink_disconnect(meritrank._conn_name());
  EXCEPTION WHEN OTHERS THEN NULL;
  END;
END;
$$;

CREATE OR REPLACE FUNCTION mr_test.wait_scores(ego text, ctx text) RETURNS void
LANGUAGE plpgsql AS $$
DECLARE i int := 0; n bigint;
BEGIN
  WHILE i < 20 LOOP
    SELECT count(*) INTO n FROM mr_scores(ego, false, ctx, 'U', NULL, NULL, NULL, NULL, 0, 16);
    EXIT WHEN n > 0; PERFORM pg_sleep(0.15); i := i + 1;
  END LOOP;
  PERFORM mr_test.assert_true(n > 0, 'scores empty after wait');
END;
$$;

CREATE OR REPLACE FUNCTION mr_test.triangle_edges(ctx text) RETURNS void LANGUAGE plpgsql AS $$
BEGIN
  PERFORM mr_put_edge('U1', 'U2', 2.0, ctx, -1);
  PERFORM mr_put_edge('U1', 'U3', 1.0, ctx, -1);
  PERFORM mr_put_edge('U2', 'U3', 3.0, ctx, -1);
  PERFORM mr_sync(1000);
END;
$$;

CREATE OR REPLACE FUNCTION mr_test.check_triangle(ego text, ctx text, defs boolean) RETURNS void
LANGUAGE plpgsql AS $$
DECLARE r record; c int;
BEGIN
  SELECT count(*)::int INTO c FROM mr_scores(
    ego, false, ctx, 'U',
    CASE WHEN defs THEN NULL ELSE 10.0 END,
    NULL,
    CASE WHEN defs THEN NULL ELSE 0.0 END,
    NULL, NULL, NULL);
  PERFORM mr_test.assert_true(c = 3, 'triangle count');
  FOR r IN SELECT * FROM mr_scores(
    ego, false, ctx, 'U',
    CASE WHEN defs THEN NULL ELSE 10.0 END, NULL,
    CASE WHEN defs THEN NULL ELSE 0.0 END, NULL, NULL, NULL)
  LOOP
    PERFORM mr_test.assert_true(r.src = ego, 'triangle src');
    CASE r.dst
      WHEN 'U1' THEN PERFORM mr_test.assert_true(r.score_value_of_dst BETWEEN 0.7 AND 0.9, 'U1');
      WHEN 'U2' THEN PERFORM mr_test.assert_true(r.score_value_of_dst BETWEEN 0.35 AND 0.56, 'U2');
      WHEN 'U3' THEN PERFORM mr_test.assert_true(r.score_value_of_dst BETWEEN 0.5 AND 0.72, 'U3');
      ELSE PERFORM mr_test.fail('dst ' || r.dst);
    END CASE;
  END LOOP;
END;
$$;

\if :{?mr_password}
\else
\set mr_password ''
\endif

DO $sig$
DECLARE r record;
BEGIN
  FOR r IN SELECT unnest(ARRAY[
    'mr_service_url','mr_connector','mr_rpc_attempts','mr_service','mr_log_level',
    'mr_node_score','mr_scores','mr_graph','mr_neighbors','mr_nodelist','mr_edgelist',
    'mr_connected','mr_mutual_scores','mr_get_new_edges_filter','mr_sync',
    'mr_create_context','mr_put_edge','mr_delete_edge','mr_delete_node',
    'mr_set_zero_opinion','mr_bulk_load_edges','mr_set_new_edges_filter',
    'mr_fetch_new_edges','mr_reset','mr_zerorec','mr_recalculate_clustering'
  ]) AS proname LOOP
    PERFORM mr_test.assert_true(
      EXISTS (SELECT 1 FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
              WHERE n.nspname = 'public' AND p.proname = r.proname), r.proname);
  END LOOP;
END;
$sig$;

SELECT mr_test.assert_true(mr_connector() = '0.13.0' AND mr_service() = '0.13.0', 'version helpers');
SELECT mr_test.assert_true(mr_log_level(1) = 'Ok', 'mr_log_level stub');
SELECT mr_test.assert_true(mr_service_url() LIKE '%127.0.0.1%', 'mr_service_url host');

\if :{?mr_password}
ALTER USER MAPPING FOR CURRENT_USER SERVER meritrank
  OPTIONS (SET password 'mr_wrong_pw_on_purpose');
SELECT mr_test.disconnect();
SELECT mr_test.expect_error($$SELECT mr_sync(1000)$$, 'establish connection');
ALTER USER MAPPING FOR CURRENT_USER SERVER meritrank OPTIONS (SET password :'mr_password');
SELECT mr_test.disconnect();
SELECT mr_test.assert_true(mr_sync(1000) = 'Ok', 'mapping password restored');
\endif

SELECT mr_test.graph_reset();
DO $$
DECLARE a0 bigint; a1 bigint;
BEGIN
  SELECT mr_rpc_attempts() INTO a0;
  PERFORM (SELECT count(*) FROM mr_nodelist(''));
  PERFORM (SELECT count(*) FROM mr_nodelist(''));
  SELECT mr_rpc_attempts() INTO a1;
  PERFORM mr_test.assert_true(a1 >= a0 + 2, 'rpc_attempts / session reuse');
END;
$$;

SELECT mr_test.graph_reset();
SELECT mr_test.expect_error($$SELECT * FROM mr_put_edge(NULL, 'U2', 1.0, '', -1)$$, 'null');
SELECT mr_test.expect_error($$SELECT * FROM mr_neighbors('U1', 'U2', 9)$$, 'direction');
SELECT mr_test.expect_error($$SELECT mr_bulk_load_edges(
  ARRAY['U1']::text[], ARRAY['U2','U3']::text[], ARRAY[1.0]::float8[],
  ARRAY[0]::bigint[], ARRAY['']::text[])$$, 'same length');
SELECT mr_test.expect_error($$SELECT * FROM mr_scores('U1', false, '', 'U', 1.0, 1.0, NULL, NULL, 0, 16)$$,
  'either lt or lte');
SELECT mr_test.expect_error($$SELECT mr_zerorec(true, 1000)$$, 'removed');

SELECT mr_test.expect_error($$SELECT mr_fetch_new_edges('U1', 'B')$$, 'not implemented');
SELECT mr_test.expect_error($$SELECT mr_get_new_edges_filter('U1')$$, 'not implemented');
SELECT mr_test.expect_error($$SELECT mr_set_new_edges_filter('U1', '\x'::bytea)$$, 'not implemented');

SELECT mr_test.graph_reset();
DO $$
DECLARE r record; n int := 0;
BEGIN
  FOR r IN SELECT * FROM mr_put_edge('U1', 'U2', 1.0, NULL, -1) LOOP
    n := n + 1;
    PERFORM mr_test.assert_true(r.src = 'U1' AND r.dst = 'U2' AND r.weight = 1.0, 'put_edge row');
  END LOOP;
  PERFORM mr_test.assert_true(n = 1, 'put_edge count');
  PERFORM mr_test.assert_true((SELECT count(*) FROM mr_put_edge(src => 'U1', dst => 'U3', weight => 1.0, index => -1)) = 1,
    'put_edge named');
END;
$$;

SELECT mr_test.graph_reset();
SELECT mr_put_edge('U1', 'U2', 1.0, NULL, -1);
SELECT mr_create_context('X');
SELECT mr_sync(1000);
SELECT mr_test.assert_true((SELECT count(*) FROM mr_edgelist('X')) = 0, 'create_context empty');

SELECT mr_test.graph_reset();
SELECT mr_put_edge('B1', 'U2', 1.0, 'X', -1);
SELECT mr_put_edge('B1', 'U2', 2.0, 'Y', -1);
SELECT mr_sync(1000);
DO $$
DECLARE nx int; ny int; wx float8; wy float8;
BEGIN
  PERFORM mr_test.assert_true((SELECT count(*) FROM mr_edgelist('')) = 0, 'D14 default empty');
  SELECT count(*)::int, max(weight) INTO nx, wx FROM mr_edgelist('X');
  SELECT count(*)::int, max(weight) INTO ny, wy FROM mr_edgelist('Y');
  PERFORM mr_test.assert_true(nx = 1 AND ny = 1, 'D14 per-ctx counts');
  PERFORM mr_test.assert_true(wx BETWEEN 0.99 AND 1.01 AND wy BETWEEN 1.99 AND 2.01, 'D14 weights');
END;
$$;

SELECT mr_test.graph_reset();
SELECT mr_put_edge('B1', 'U2', 1.0, 'X', -1);
SELECT mr_put_edge('B1', 'U2', 2.0, 'Y', -1);
SELECT mr_delete_edge('B1', 'U2', 'X', -1);
SELECT mr_sync(1000);
SELECT mr_test.assert_true((SELECT count(*) FROM mr_edgelist('X')) = 0, 'delete in X');
SELECT mr_test.assert_true((SELECT max(weight) FROM mr_edgelist('Y')) BETWEEN 1.99 AND 2.01, 'Y kept');

SELECT mr_test.graph_reset();
SELECT mr_put_edge('U1', 'U2', 1.0, NULL, -1);
SELECT mr_delete_node('U1', NULL, -1);
SELECT mr_delete_node('U2', NULL, -1);
SELECT mr_sync(1000);
SELECT mr_test.assert_true((SELECT count(*) FROM mr_edgelist('')) = 0, 'delete_nodes');

SELECT mr_test.graph_reset();
SELECT mr_put_edge('U1', 'B2', 1.0, 'X', -1);
SELECT mr_put_edge('U1', 'B2', 2.0, 'Y', -1);
SELECT mr_delete_edge('U1', 'B2', 'X', -1);
SELECT mr_put_edge('U1', 'B2', 1.0, 'X', -1);
SELECT mr_sync(1000);
SELECT mr_test.assert_true((SELECT count(*) FROM mr_edgelist('')) = 0, 'null ctx invariant');
SELECT mr_test.assert_true(EXISTS(
  SELECT 1 FROM mr_edgelist('X') e WHERE e.src = 'U1' AND e.dst = 'B2' AND e.weight BETWEEN 0.99 AND 1.01),
  'X edge restored');

SELECT mr_test.graph_reset();
SELECT mr_test.triangle_edges('X');
DO $$
DECLARE sd float8; ss float8;
BEGIN
  SELECT score_value_of_dst, score_value_of_src INTO sd, ss
  FROM mr_node_score('U1', 'U2', 'X') LIMIT 1;
  PERFORM mr_test.assert_true(sd BETWEEN 0.35 AND 0.75, 'node_score dst');
  PERFORM mr_test.assert_true(ss BETWEEN -0.1 AND 0.1, 'node_score src');
END;
$$;

SELECT mr_test.graph_reset();
SELECT mr_test.triangle_edges('');
SELECT mr_test.check_triangle('U1', '', false);
SELECT mr_test.graph_reset();
SELECT mr_test.triangle_edges('X');
SELECT mr_test.check_triangle('U1', 'X', false);
SELECT mr_test.check_triangle('U1', 'X', true);

SELECT mr_test.graph_reset();
SELECT mr_test.triangle_edges('X');
DO $$
DECLARE cu int; cb int;
BEGIN
  SELECT count(*)::int INTO cu FROM mr_scores('U1', false, 'X', 'U', 10.0, NULL, 0.0, NULL, NULL, NULL);
  SELECT count(*)::int INTO cb FROM mr_scores('U1', false, 'X', 'B', 10.0, NULL, 0.0, NULL, NULL, NULL);
  PERFORM mr_test.assert_true(cu = 3 AND cb = cu, 'kind ignored');
END;
$$;

SELECT mr_test.graph_reset();
SELECT mr_test.triangle_edges('');
SELECT mr_test.assert_true((SELECT count(*) FROM mr_nodelist('')) = 3, 'nodelist');
SELECT mr_test.assert_true((SELECT count(*) FROM mr_connected('U1', '')) = 2, 'connected');

SELECT mr_test.graph_reset();
SELECT mr_put_edge('U1', 'U2', 3.0, NULL, -1);
SELECT mr_put_edge('U1', 'U3', 1.0, NULL, -1);
SELECT mr_put_edge('U2', 'U1', 2.0, NULL, -1);
SELECT mr_put_edge('U2', 'U3', 4.0, NULL, -1);
SELECT mr_put_edge('U3', 'U1', 3.0, NULL, -1);
SELECT mr_put_edge('U3', 'U2', 2.0, NULL, -1);
SELECT mr_sync(1000);
DO $$
DECLARE seen int := 0;
BEGIN
  PERFORM mr_test.assert_true((SELECT count(*) FROM mr_mutual_scores('U1', '')) = 3, 'mutual n');
  SELECT count(*)::int INTO seen FROM mr_mutual_scores('U1', '') m
    WHERE m.src = 'U1' AND m.dst IN ('U1','U2','U3')
      AND m.score_value_of_dst > 0 AND m.score_value_of_src > 0;
  PERFORM mr_test.assert_true(seen = 3, 'mutual values');
END;
$$;

SELECT mr_test.graph_reset();
SELECT mr_put_edge('U1', 'U2', 5.0, NULL, -1);
SELECT mr_put_edge('U1', 'U3', 1.0, NULL, -1);
SELECT mr_put_edge('U1', 'U4', 2.0, NULL, -1);
SELECT mr_put_edge('U1', 'U5', 3.0, NULL, -1);
SELECT mr_put_edge('U2', 'U1', 4.0, NULL, -1);
SELECT mr_sync(1000);
DO $$
DECLARE n int := 0; c0 int;
BEGIN
  FOR c0 IN SELECT score_cluster_of_dst FROM mr_scores('U1', true, '', '', NULL, NULL, 0.0, NULL, 0, 2147483647)
  LOOP
    n := n + 1;
    PERFORM mr_test.assert_true(c0 BETWEEN 1 AND 100, 'cluster bounds');
  END LOOP;
  PERFORM mr_test.assert_true(n = 5, 'five scores');
END;
$$;

SELECT mr_test.graph_reset();
SELECT mr_put_edge('U1', 'U2', 5.0, NULL, -1);
SELECT mr_sync(1000);
DO $$
DECLARE s0 float8; s1 float8;
BEGIN
  SELECT score_value_of_dst INTO s0 FROM mr_node_score('U1', 'U2', '') LIMIT 1;
  PERFORM mr_set_zero_opinion('U2', -10.0, '');
  PERFORM mr_sync(1000);
  SELECT score_value_of_dst INTO s1 FROM mr_node_score('U1', 'U2', '') LIMIT 1;
  PERFORM mr_test.assert_true(s0 IS DISTINCT FROM s1, 'zero opinion');
END;
$$;

SELECT mr_test.graph_reset();
SELECT mr_put_edge('U1', 'U2', 1.0, NULL, -1);
SELECT mr_sync(1000);
SELECT mr_test.assert_true((SELECT count(*) FROM mr_neighbors('U1', 'U2', 2, false, '', '', NULL, NULL, NULL, NULL, 0, 16)) >= 0,
  'neighbors smoke');

SELECT mr_test.graph_reset();
SELECT mr_bulk_load_edges(
  ARRAY['U1','U1','U2']::text[], ARRAY['U2','U3','U3']::text[],
  ARRAY[1.0,2.0,3.0]::float8[], ARRAY[0,0,0]::bigint[], ARRAY['','','']::text[]);
SELECT mr_sync(1000);
SELECT mr_test.wait_scores('U1', '');

SELECT mr_test.graph_reset();
SELECT mr_bulk_load_edges(
  ARRAY['U1','U1','U2']::text[], ARRAY['U2','U3','U3']::text[],
  ARRAY[1.0,2.0,3.0]::float8[], ARRAY[0,0,0]::bigint[], ARRAY['','X','X']::text[]);
SELECT mr_sync(1000);
SELECT mr_test.assert_true((SELECT count(*) FROM mr_edgelist('')) = 1, 'bulk ctx default');
SELECT mr_test.assert_true((SELECT count(*) FROM mr_edgelist('X')) = 2, 'bulk ctx X');

SELECT mr_test.graph_reset();
SELECT mr_put_edge('U1', 'U2', 1.0, NULL, -1);
SELECT mr_sync(1000);
SELECT mr_bulk_load_edges(
  ARRAY['U1','U1']::text[], ARRAY['U3','U4']::text[],
  ARRAY[1.0,1.0]::float8[], ARRAY[0,0]::bigint[], ARRAY['','']::text[]);
SELECT mr_sync(1000);
SELECT mr_test.assert_true((SELECT count(*) FROM mr_edgelist('')) = 2, 'bulk replaces');
SELECT mr_test.assert_true(NOT EXISTS (SELECT 1 FROM mr_edgelist('') WHERE dst = 'U2'), 'bulk dropped old');

SELECT mr_test.graph_reset();
SELECT mr_put_edge('U1', 'U2', 1.0, NULL, -1);
SELECT mr_sync(1000);
SELECT mr_sync(1000);
DO $$
DECLARE cname text;
BEGIN
  cname := meritrank._conn_name();
  PERFORM mr_test.assert_true(
    cname = ANY (public.dblink_get_connections()), 'dblink_get_connections has session');
  PERFORM mr_test.assert_true(
    (SELECT count(*)::int FROM unnest(public.dblink_get_connections()) u(n) WHERE u.n = cname) = 1,
    'single dblink session name');
END;
$$;
SELECT mr_test.assert_true((SELECT count(*) FROM mr_nodelist('')) = 2, 'sync idempotent');
SELECT mr_test.assert_true((SELECT count(*) FROM mr_nodelist('')) = 2, 'connection reuse read');

SELECT mr_test.graph_reset();
SELECT mr_test.triangle_edges('X');
SELECT mr_test.assert_true((SELECT count(*) FROM mr_graph('U1', 'U2', 'X', false, 0, 16)) >= 1, 'mr_graph');

SELECT mr_test.graph_reset();
SELECT mr_put_edge('U1', 'U2', 1.0, NULL, -1);
SELECT mr_sync(1000);
SELECT mr_test.assert_true(mr_recalculate_clustering(true, 60000) = 'Ok', 'recalculate_clustering');

\endif
