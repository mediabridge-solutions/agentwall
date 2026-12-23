-- Run as database owner after creating a dedicated, unprivileged login.
-- psql -v ON_ERROR_STOP=1 -v worker=warden_worker -f scripts/warden-grants.sql
BEGIN;
GRANT USAGE ON SCHEMA public TO :"worker";
GRANT SELECT ON warden_public,warden_history,warden_jobs,warden_usage,warden_summaries TO :"worker";
GRANT UPDATE (stage,available_at,lease,attempts,rules,verdict,model,finished_at,enforce_requested) ON warden_jobs TO :"worker";
GRANT SELECT,INSERT,UPDATE ON warden_summary_attempts TO :"worker";
GRANT INSERT,UPDATE ON warden_usage,warden_summaries TO :"worker";
COMMIT;
