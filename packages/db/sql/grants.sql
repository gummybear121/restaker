-- Run after every migration (not at init: the tables do not exist yet).
-- The application may read and write every table except audit_log, which is insert-only.
GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO restaker_app;
GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO restaker_app;
REVOKE UPDATE, DELETE, TRUNCATE ON audit_log FROM restaker_app;
