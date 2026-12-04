-- Migration: git_migration_writer_lock
-- Session and CR writes cannot race a repository history migration. Locks are
-- transaction-scoped and release automatically on disconnect/rollback.
-- LOCKS: short SHARE ROW EXCLUSIVE while adding triggers; no row backfill.
SET lock_timeout = '5s';
SET statement_timeout = '30s';

CREATE FUNCTION kortix.guard_git_migration_writer() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF NOT pg_try_advisory_xact_lock_shared(hashtextextended(NEW.project_id::text, 5409)) THEN
    RAISE EXCEPTION 'Repository migration in progress; retry later' USING ERRCODE = '55P03';
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER guard_git_migration_session
BEFORE INSERT OR UPDATE ON kortix.project_sessions
FOR EACH ROW EXECUTE FUNCTION kortix.guard_git_migration_writer();

CREATE TRIGGER guard_git_migration_change_request
BEFORE INSERT OR UPDATE ON kortix.change_requests
FOR EACH ROW EXECUTE FUNCTION kortix.guard_git_migration_writer();
