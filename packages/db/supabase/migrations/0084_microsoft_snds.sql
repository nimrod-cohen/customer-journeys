-- Microsoft SNDS (Smart Network Data Services): how Outlook.com treats mail from our
-- sending IPs. PLATFORM data about our own IPs, so no workspace_id; only a platform
-- admin can read it. The automated-access key is stored encrypted (secret-crypto).
CREATE TABLE IF NOT EXISTS snds_config (
  id              smallint PRIMARY KEY DEFAULT 1 CHECK (id = 1),
  access_key      text NOT NULL,
  ip_status       jsonb NOT NULL DEFAULT '[]'::jsonb,
  last_fetched_at timestamptz,
  last_error      text,
  updated_at      timestamptz NOT NULL DEFAULT now()
);

-- One row per IP per SNDS day. The app keeps 90 days.
CREATE TABLE IF NOT EXISTS snds_daily (
  ip             text NOT NULL,
  activity_start timestamptz NOT NULL,
  activity_end   timestamptz,
  rcpt_commands  integer,
  data_commands  integer,
  recipients     integer,
  filter_result  text,
  complaint_rate text,
  trap_hits      integer,
  sample_helo    text,
  fetched_at     timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (ip, activity_start)
);

ALTER TABLE snds_config ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS platform_only ON snds_config;
CREATE POLICY platform_only ON snds_config
  USING (app_is_platform_admin()) WITH CHECK (app_is_platform_admin());

ALTER TABLE snds_daily ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS platform_only ON snds_daily;
CREATE POLICY platform_only ON snds_daily
  USING (app_is_platform_admin()) WITH CHECK (app_is_platform_admin());
