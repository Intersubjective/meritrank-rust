\set ON_ERROR_STOP on
BEGIN;
SET LOCAL search_path TO pg_catalog, public;
CREATE TEMP TABLE _pgmer2_oid_snap (oid oid PRIMARY KEY) ON COMMIT DROP;
DO $migrate$
DECLARE r record; n int; got text[];
  want constant text[] := ARRAY[
    'mr_bulk_load_edges','mr_connected','mr_connector','mr_create_context','mr_delete_edge',
    'mr_delete_node','mr_edgelist','mr_fetch_new_edges','mr_get_new_edges_filter','mr_graph',
    'mr_log_level','mr_mutual_scores','mr_neighbors','mr_node_score','mr_nodelist','mr_put_edge',
    'mr_recalculate_clustering','mr_reset','mr_rpc_attempts','mr_scores','mr_service',
    'mr_service_url','mr_set_new_edges_filter','mr_set_zero_opinion','mr_sync','mr_zerorec'];
BEGIN
  IF (SELECT extversion FROM pg_extension WHERE extname = 'pgmer2') IS DISTINCT FROM '0.9.1' THEN
    RAISE EXCEPTION 'pgmer2 0.9.1 required';
  END IF;
  IF (SELECT n.nspname FROM pg_extension e JOIN pg_namespace n ON n.oid = e.extnamespace
      WHERE e.extname = 'pgmer2') IS DISTINCT FROM 'public' THEN
    RAISE EXCEPTION 'pgmer2 must be in schema public';
  END IF;
  IF EXISTS (SELECT 1 FROM pg_extension e JOIN pg_depend d ON d.refobjid = e.oid
      AND d.refclassid = 'pg_extension'::regclass WHERE e.extname = 'pgmer2'
      AND d.deptype = 'e' AND d.classid <> 'pg_proc'::regclass) THEN
    RAISE EXCEPTION 'pgmer2 owns non-function objects';
  END IF;
  SELECT count(*), coalesce(array_agg(p.proname ORDER BY p.proname), '{}'::text[]) INTO n, got
  FROM pg_extension e JOIN pg_depend d ON d.refobjid = e.oid AND d.refclassid = 'pg_extension'::regclass
  JOIN pg_proc p ON p.oid = d.objid AND d.classid = 'pg_proc'::regclass
  WHERE e.extname = 'pgmer2' AND d.deptype = 'e';
  IF n <> 26 OR got IS DISTINCT FROM want THEN
    RAISE EXCEPTION 'pgmer2 must own exactly 26 mr_* functions (count %, %)', n, got;
  END IF;
  INSERT INTO _pgmer2_oid_snap (oid)
  SELECT p.oid FROM pg_extension e JOIN pg_depend d ON d.refobjid = e.oid
    AND d.refclassid = 'pg_extension'::regclass JOIN pg_proc p ON p.oid = d.objid
    AND d.classid = 'pg_proc'::regclass WHERE e.extname = 'pgmer2' AND d.deptype = 'e';
  FOR r IN SELECT p.oid FROM pg_extension e JOIN pg_depend d ON d.refobjid = e.oid
      AND d.refclassid = 'pg_extension'::regclass JOIN pg_proc p ON p.oid = d.objid
      AND d.classid = 'pg_proc'::regclass WHERE e.extname = 'pgmer2' AND d.deptype = 'e' LOOP
    EXECUTE format('ALTER EXTENSION pgmer2 DROP FUNCTION %s', r.oid::regprocedure);
  END LOOP;
  DROP EXTENSION pgmer2 RESTRICT;
END;
$migrate$;
SET LOCAL search_path TO public, pg_catalog;
\ir install.sql
DO $verify$
DECLARE bad text;
BEGIN
  IF EXISTS (SELECT 1 FROM pg_extension WHERE extname = 'pgmer2') THEN
    RAISE EXCEPTION 'pgmer2 still installed';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_extension WHERE extname = 'dblink') THEN
    RAISE EXCEPTION 'dblink missing';
  END IF;
  SELECT string_agg(s.oid::regprocedure::text, ', ' ORDER BY 1) INTO bad FROM _pgmer2_oid_snap s
  LEFT JOIN pg_proc p ON p.oid = s.oid LEFT JOIN pg_namespace n ON n.oid = p.pronamespace
  LEFT JOIN pg_language l ON l.oid = p.prolang
  WHERE p.oid IS NULL OR n.nspname <> 'public' OR l.lanname NOT IN ('sql', 'plpgsql');
  IF bad IS NOT NULL THEN RAISE EXCEPTION 'OID check failed: %', bad; END IF;
END;
$verify$;
COMMIT;
