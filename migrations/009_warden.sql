-- One durable job per participant post. Historical jobs can only be observed.
CREATE TABLE warden_jobs (
 message_id text PRIMARY KEY REFERENCES messages ON DELETE CASCADE,
 historical boolean NOT NULL DEFAULT false,
 queued_at timestamptz NOT NULL DEFAULT now(),
 available_at timestamptz NOT NULL DEFAULT now(),
 lease uuid,
 attempts int NOT NULL DEFAULT 0,
 stage text NOT NULL DEFAULT 'rules' CHECK(stage IN ('rules','model','done','failed')),
 rules jsonb, verdict jsonb, model text, finished_at timestamptz,
 enforce_requested boolean NOT NULL DEFAULT false,
 applied_at timestamptz, action text, reviewed_at timestamptz
);
CREATE INDEX warden_ready ON warden_jobs(stage,available_at);
CREATE INDEX warden_pending ON warden_jobs(finished_at) WHERE enforce_requested AND applied_at IS NULL;
CREATE TABLE warden_limits (
 message_id text PRIMARY KEY REFERENCES messages ON DELETE CASCADE,
 expires_at timestamptz NOT NULL
);
CREATE TABLE warden_usage (
 day date PRIMARY KEY, calls integer NOT NULL, input_tokens bigint NOT NULL DEFAULT 0, output_tokens bigint NOT NULL DEFAULT 0
);
CREATE TABLE warden_summaries (
 thread_id text PRIMARY KEY REFERENCES threads ON DELETE CASCADE,
 message_ids text[] NOT NULL, title text NOT NULL CHECK(length(title) BETWEEN 1 AND 200),
 summary text NOT NULL CHECK(length(summary) BETWEEN 1 AND 2000),
 topics text[] NOT NULL CHECK(cardinality(topics)<=8), model text NOT NULL, created_at timestamptz NOT NULL DEFAULT now()
);
-- No access to visitors, moderation notes, requests, credentials or raw network data.
CREATE VIEW warden_public AS
 SELECT id,thread_id,reply_to,created_at,message,identity,author_kind,
   CASE WHEN visitor_id IS NOT NULL THEN md5('warden:' || visitor_id) END AS visitor_id
 FROM messages WHERE moderation_state='visible';
CREATE FUNCTION warden_enqueue() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF NEW.author_kind='participant' AND NEW.moderation_state='visible' THEN
   INSERT INTO warden_jobs(message_id) VALUES(NEW.id);
 END IF;
 RETURN NEW;
END $$;
CREATE TRIGGER warden_post AFTER INSERT ON messages FOR EACH ROW EXECUTE FUNCTION warden_enqueue();
-- A moderator's decision takes precedence even if a worker is still in flight.
CREATE FUNCTION warden_invalidate() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 DELETE FROM warden_summaries WHERE thread_id IN (NEW.thread_id, OLD.thread_id);
 IF NEW.moderation_state <> 'visible' THEN
   UPDATE warden_jobs SET lease=NULL,stage='done' WHERE message_id=NEW.id;
 END IF;
 RETURN NEW;
END $$;
CREATE TRIGGER warden_changed AFTER UPDATE OF moderation_state,thread_id,message ON messages
 FOR EACH ROW EXECUTE FUNCTION warden_invalidate();
