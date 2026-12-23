CREATE TABLE warden_summary_attempts (
 thread_id text PRIMARY KEY REFERENCES threads ON DELETE CASCADE,
 retry_after timestamptz NOT NULL
);
