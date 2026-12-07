-- 0083_automation_reentry.sql
-- Per-automation RE-ENTRY policy. Until now UNIQUE(automation_id, profile_id) meant a
-- person could enter an automation once, ever.
--
--   once        — once ever (the old behaviour, still the default)
--   after_exit  — again, but only when they are not already in it
--   concurrent  — again, even while already in it
--
-- Each entry of the same person gets the next `entry` number (0 = first), which is
-- what keeps send/webhook dedupe keys distinct per entry (entry 0 keeps the old key
-- shape, so existing rows dedupe exactly as before).
ALTER TABLE automations
  ADD COLUMN IF NOT EXISTS reentry text NOT NULL DEFAULT 'once'
  CHECK (reentry IN ('once', 'after_exit', 'concurrent'));

ALTER TABLE automation_enrollments
  ADD COLUMN IF NOT EXISTS entry integer NOT NULL DEFAULT 0;

-- Drop the old one-row-per-person unique constraint, whatever name it carries (it was
-- created as campaign_enrollments_campaign_id_profile_id_key before the rename).
DO $$
DECLARE c text;
BEGIN
  FOR c IN
    SELECT con.conname
      FROM pg_constraint con
     WHERE con.conrelid = 'automation_enrollments'::regclass
       AND con.contype = 'u'
       AND (SELECT array_agg(att.attname::text ORDER BY att.attname)
              FROM unnest(con.conkey) k JOIN pg_attribute att
                ON att.attrelid = con.conrelid AND att.attnum = k)
           = ARRAY['automation_id', 'profile_id']
  LOOP
    EXECUTE format('ALTER TABLE automation_enrollments DROP CONSTRAINT %I', c);
  END LOOP;
END $$;

ALTER TABLE automation_enrollments
  DROP CONSTRAINT IF EXISTS automation_enrollments_automation_profile_entry_key;
ALTER TABLE automation_enrollments
  ADD CONSTRAINT automation_enrollments_automation_profile_entry_key
  UNIQUE (automation_id, profile_id, entry);
