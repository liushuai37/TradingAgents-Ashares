\set ON_ERROR_STOP on
SELECT pg_read_file('/run/research-db/password') AS app_password \gset
CREATE ROLE research LOGIN PASSWORD :'app_password';
ALTER DATABASE research OWNER TO research;
