-- alc-d50: a third reason a visit can be cancelled.
--
-- Editing a recurring schedule's frequency, start date or end date cancels the visits still to
-- come that are no longer on its pattern. A cancelled visit keeps its (schedule, date) slot, so a
-- later edit that puts the date back in the pattern could never get a visit there, and nothing
-- could tell these visits from a skipped date or one Aaron cancelled by hand. The app now writes:
--   'schedule_edit'  a schedule edit took the date out of the pattern; an edit that puts the date
--                    back brings the visit back to scheduled.
-- 'paused', 'manual' and NULL keep the meanings given in 008.
--
-- Additive only: the check is widened by one value, so every existing row still passes it and no
-- row is rewritten or changed.

ALTER TABLE public.jobs DROP CONSTRAINT jobs_cancel_reason_check;

ALTER TABLE public.jobs ADD CONSTRAINT jobs_cancel_reason_check
  CHECK (cancel_reason IN ('paused', 'manual', 'schedule_edit'));
