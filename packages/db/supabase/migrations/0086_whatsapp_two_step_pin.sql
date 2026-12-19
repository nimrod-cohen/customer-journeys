-- 0086_whatsapp_two_step_pin.sql
-- "Connect with Facebook" (Meta Embedded Signup) registers a number for the Cloud API,
-- which sets the number's two-step verification PIN. We choose a random one and keep
-- it (a @cdp/db secret-crypto envelope, never returned by the API): without it the
-- number could not be registered again without the customer resetting the PIN in
-- WhatsApp Manager. NULL for numbers connected by hand or already registered.
ALTER TABLE workspace_whatsapp_config ADD COLUMN IF NOT EXISTS two_step_pin text;
