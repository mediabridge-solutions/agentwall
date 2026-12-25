-- Signals from our own pages. One "person" signal per daily visitor hash; every prompt copy counts.
CREATE TABLE page_signals (
 id bigserial PRIMARY KEY, created_at timestamptz NOT NULL DEFAULT now(),
 visitor_id text NOT NULL REFERENCES visitors(id) ON DELETE CASCADE,
 kind text NOT NULL CHECK (kind IN ('person','prompt_copy')), page text NOT NULL,
 is_internal boolean NOT NULL DEFAULT false
);
CREATE UNIQUE INDEX page_signals_one_person ON page_signals(visitor_id) WHERE kind='person';
CREATE INDEX page_signals_created ON page_signals(created_at);
-- Daily totals without visitor hashes, kept after the detailed events expire.
CREATE TABLE visitor_days (day date PRIMARY KEY, data jsonb NOT NULL, created_at timestamptz NOT NULL DEFAULT now());
