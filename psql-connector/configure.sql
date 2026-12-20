-- MeritRank dblink foreign server (run after install.sql, once per database for the server;
-- run as the privileged owner to configure its own mapping).
--
-- Example:
--   psql -U postgres -d yourdb \
--     -v mr_host=127.0.0.1 -v mr_port=10235 \
--     -v mr_password='secret' \
--     -f psql-connector/configure.sql
--
-- Password may come from the environment instead of -v:
--   export MERITRANK_PG_PASSWORD='secret'
--
-- Invoker: mapping is FOR CURRENT_USER → remote user meritrank (SCRAM on the service).
-- Password lives only in the user mapping, not in foreign-server options.
--
-- Run again as owner after changes. Update application mappings separately.
-- Existing backends keep old dblink sessions until reconnected: end the session, call
-- meritrank._disconnect(), or reset pooled connections.

\set ON_ERROR_STOP on

\if :{?mr_host}
\else
\set mr_host
\endif

\if :{?mr_port}
\else
\set mr_port 10235
\endif

\if :{?mr_password}
\else
\set mr_password
\getenv mr_password MERITRANK_PG_PASSWORD
\endif

SELECT (length(btrim(:'mr_host')) > 0) AS mr_valid \gset
\if :mr_valid
\else
DO $$ BEGIN
  RAISE EXCEPTION 'mr_host is required (e.g. -v mr_host=127.0.0.1)';
END $$;
\endif

SELECT (length(btrim(:'mr_password')) > 0) AS mr_valid \gset
\if :mr_valid
\else
DO $$ BEGIN
  RAISE EXCEPTION 'mr_password is required (-v mr_password=... or set MERITRANK_PG_PASSWORD)';
END $$;
\endif

SELECT EXISTS (
  SELECT 1 FROM pg_foreign_data_wrapper WHERE fdwname = 'dblink_fdw'
) AS mr_valid \gset
\if :mr_valid
\else
DO $$ BEGIN
  RAISE EXCEPTION 'extension "dblink" is required (foreign data wrapper dblink_fdw); run install.sql first'
    USING ERRCODE = 'HV000';
END $$;
\endif

BEGIN;

CREATE SERVER IF NOT EXISTS meritrank
  FOREIGN DATA WRAPPER dblink_fdw
  OPTIONS (
    host :'mr_host',
    port :'mr_port',
    dbname 'meritrank',
    sslmode 'disable',
    gssencmode 'disable',
    connect_timeout '3'
  );

ALTER SERVER meritrank
  OPTIONS (
    SET host :'mr_host',
    SET port :'mr_port',
    SET dbname 'meritrank',
    SET sslmode 'disable',
    SET gssencmode 'disable',
    SET connect_timeout '3'
  );

CREATE USER MAPPING IF NOT EXISTS FOR CURRENT_USER
  SERVER meritrank
  OPTIONS (user 'meritrank', password :'mr_password');

ALTER USER MAPPING FOR CURRENT_USER
  SERVER meritrank
  OPTIONS (SET user 'meritrank', SET password :'mr_password');

COMMIT;
