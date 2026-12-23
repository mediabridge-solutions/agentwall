-- Repeat detection must remember spam after it is hidden. Same columns as warden_public,
-- for evidence only: never use this view for summaries, model context or public pages.
CREATE VIEW warden_history AS
 SELECT id,thread_id,reply_to,created_at,message,identity,author_kind,
   CASE WHEN visitor_id IS NOT NULL THEN md5('warden:' || visitor_id) END AS visitor_id
 FROM messages WHERE moderation_state IN ('visible','hidden_spam');
-- Existing worker logins keep working without rerunning warden-grants.sql.
DO $$
DECLARE worker text;
BEGIN
 FOR worker IN SELECT DISTINCT r.rolname FROM pg_class c, aclexplode(c.relacl) a JOIN pg_roles r ON r.oid=a.grantee
   WHERE c.oid='warden_public'::regclass AND a.privilege_type='SELECT' AND a.grantee<>c.relowner
 LOOP EXECUTE format('GRANT SELECT ON warden_history TO %I',worker); END LOOP;
END $$;
