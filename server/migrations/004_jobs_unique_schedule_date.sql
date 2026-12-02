-- alc-h49: one job per recurring schedule per date.
--
-- The generator runs on every My Day / Dashboard visit from both phones, and nothing stopped it
-- inserting the same visit twice. This adds the guarantee in the database.
--
-- This migration NEVER deletes data. If duplicates already exist it aborts (the runner applies
-- the file as one transaction, so nothing is changed or recorded) and lists them, so a person
-- can decide which row to keep. Cancelled and deleted rows count: a visit cancelled on a date
-- must keep that date, so the generator cannot create it again.

DO $$
DECLARE
  dup_count integer;
  report text := '';
  r record;
BEGIN
  SELECT count(*) INTO dup_count FROM (
    SELECT 1 FROM public.jobs
    WHERE recurring_schedule_id IS NOT NULL
    GROUP BY recurring_schedule_id, scheduled_date
    HAVING count(*) > 1
  ) d;

  IF dup_count > 0 THEN
    FOR r IN
      SELECT recurring_schedule_id, scheduled_date, count(*) AS n,
             string_agg(id::text || ' [' || status || CASE WHEN deleted_at IS NOT NULL THEN ', deleted' ELSE '' END || ']',
                        ', ' ORDER BY created_at NULLS LAST, id) AS job_list
      FROM public.jobs
      WHERE recurring_schedule_id IS NOT NULL
      GROUP BY recurring_schedule_id, scheduled_date
      HAVING count(*) > 1
      ORDER BY scheduled_date, recurring_schedule_id
      LIMIT 100
    LOOP
      report := report || E'\n  schedule ' || r.recurring_schedule_id || ' on ' || r.scheduled_date
                || ' (' || r.n || ' jobs): ' || r.job_list;
    END LOOP;

    RAISE EXCEPTION E'Cannot add unique index jobs_recurring_schedule_date_key: % duplicate (recurring_schedule_id, scheduled_date) group(s) already exist. Nothing was deleted. Keep one job per group (move or remove the extras by hand), then rerun.%',
      dup_count, report
      USING HINT = 'Showing at most 100 groups.';
  END IF;
END
$$;

CREATE UNIQUE INDEX jobs_recurring_schedule_date_key
  ON public.jobs (recurring_schedule_id, scheduled_date)
  WHERE recurring_schedule_id IS NOT NULL;
