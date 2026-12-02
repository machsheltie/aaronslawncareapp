-- alc-a66: why a visit was cancelled.
--
-- Pausing a schedule cancels its visits still to come. Resuming must bring those back, but not a
-- visit Aaron cancelled by hand, and there was no way to tell them apart (notes hold gate codes,
-- not reasons). The app now writes:
--   'paused'  a schedule pause cancelled it; resuming the schedule puts it back;
--   'manual'  cancelled by hand (JobDetail "Cancel job"); it stays cancelled.
-- NULL means no reason was recorded: every row cancelled before this migration, a skipped date,
-- a deleted schedule's visits, and visits cancelled when a customer is archived. Those are never
-- brought back automatically.
--
-- Additive only: a nullable column with no default, so no existing row is rewritten or changed.
-- The check allows NULL, so every existing row passes it.

ALTER TABLE public.jobs ADD COLUMN cancel_reason text;

ALTER TABLE public.jobs ADD CONSTRAINT jobs_cancel_reason_check
  CHECK (cancel_reason IN ('paused', 'manual'));
