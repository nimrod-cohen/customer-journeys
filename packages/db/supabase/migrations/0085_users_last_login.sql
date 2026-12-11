-- When each person last signed in, so owners and platform admins can see who is
-- actually using their access. Set by a successful login only (not by switching
-- workspace or company, which reuses an existing session). NULL = never signed in.
ALTER TABLE users ADD COLUMN IF NOT EXISTS last_login_at timestamptz;
