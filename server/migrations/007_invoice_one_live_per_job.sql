-- alc-lwo: one job has at most one live invoice.
--
-- Finishing a job on weak signal could save the invoice, lose the reply, and let Aaron finish the
-- job again, giving the job a second invoice (and a second texted Stripe invoice). This adds the
-- guarantee in the database. "Live" means not deleted: deleting an invoice (delete-invoice) voids
-- its texted Stripe invoice first, so a deleted row is the void one and frees the job for a new
-- invoice. Paid, refunded and failed invoices are live. Invoices with no job are not affected.
--
-- This migration NEVER deletes or changes data. If a job already has more than one live invoice
-- it aborts (the runner applies the file as one transaction, so nothing is changed or recorded)
-- and lists them, so a person can decide which to keep (delete the extras in the app, which voids
-- their Stripe invoices), then rerun.

DO $$
DECLARE
  dup_count integer;
  report text := '';
  r record;
BEGIN
  SELECT count(*) INTO dup_count FROM (
    SELECT 1 FROM public.invoices
    WHERE job_id IS NOT NULL AND deleted_at IS NULL
    GROUP BY job_id
    HAVING count(*) > 1
  ) d;

  IF dup_count > 0 THEN
    FOR r IN
      SELECT job_id, count(*) AS n,
             string_agg(id::text || ' ' || invoice_number || ' [' || payment_status
                          || CASE WHEN stripe_invoice_id IS NOT NULL THEN ', texted' ELSE '' END || ']',
                        ', ' ORDER BY created_at NULLS LAST, id) AS invoice_list
      FROM public.invoices
      WHERE job_id IS NOT NULL AND deleted_at IS NULL
      GROUP BY job_id
      HAVING count(*) > 1
      ORDER BY job_id
      LIMIT 100
    LOOP
      report := report || E'\n  job ' || r.job_id || ' (' || r.n || ' invoices): ' || r.invoice_list;
    END LOOP;

    RAISE EXCEPTION E'Cannot add unique index invoices_one_live_per_job: % job(s) already have more than one live invoice. Nothing was changed. Keep one invoice per job (delete the extras in the app), then rerun.%',
      dup_count, report
      USING HINT = 'Showing at most 100 jobs.';
  END IF;
END
$$;

CREATE UNIQUE INDEX invoices_one_live_per_job
  ON public.invoices (job_id)
  WHERE job_id IS NOT NULL AND deleted_at IS NULL;
