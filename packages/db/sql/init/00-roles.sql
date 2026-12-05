-- Runs once when the local Postgres volume is created (compose.yaml).
-- The application connects as restaker_app, which owns nothing. Tables are created by the owner role
-- `restaker`; after each migration run grants.sql so audit_log stays append-only (Section 4.4).
CREATE ROLE restaker_app LOGIN PASSWORD 'restaker-app-local-only';
GRANT CONNECT ON DATABASE restaker TO restaker_app;
GRANT USAGE ON SCHEMA public TO restaker_app;
