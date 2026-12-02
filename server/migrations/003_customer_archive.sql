-- alc-krf: customers are archived, never destroyed. Additive: no row is deleted or rewritten
-- except that customers the app already soft-deleted (deleted_at) become archived.

-- 1. The archive marker. The app hides customers with archived_at set and can clear it to restore them.
ALTER TABLE public.customers ADD COLUMN IF NOT EXISTS archived_at timestamp with time zone;

CREATE INDEX IF NOT EXISTS idx_customers_archived ON public.customers USING btree (archived_at) WHERE (archived_at IS NOT NULL);

-- 2. What archiving does to the customer's work: pause their schedules (so no new jobs or payment
--    links are generated) and cancel visits that have not happened yet. History is never touched:
--    completed, in-progress and past jobs, and every invoice, stay as they were.
CREATE FUNCTION public.apply_customer_archive(cid uuid) RETURNS void
    LANGUAGE plpgsql
    AS $$
BEGIN
  UPDATE public.recurring_schedules
     SET is_active = false,
         paused_at = COALESCE(paused_at, now()),
         pause_reason = COALESCE(pause_reason, 'Customer archived')
   WHERE customer_id = cid AND is_active IS DISTINCT FROM false;

  UPDATE public.jobs
     SET status = 'cancelled',
         notes = CASE WHEN notes IS NULL OR notes = '' THEN 'Cancelled: customer archived'
                      ELSE notes || E'\nCancelled: customer archived' END
   WHERE customer_id = cid
     AND status = 'scheduled'
     AND deleted_at IS NULL
     AND scheduled_date >= (now() AT TIME ZONE 'America/Kentucky/Louisville')::date;
END;
$$;

CREATE FUNCTION public.customer_archived_trigger() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
BEGIN
  PERFORM public.apply_customer_archive(NEW.id);
  RETURN NEW;
END;
$$;

-- 3. A schedule cannot be switched on (or created active) for an archived customer; otherwise
--    "Resume" on the Schedules page would quietly start producing jobs for them again.
CREATE FUNCTION public.schedule_customer_not_archived() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
BEGIN
  IF EXISTS (SELECT 1 FROM public.customers c WHERE c.id = NEW.customer_id AND c.archived_at IS NOT NULL) THEN
    RAISE EXCEPTION 'This customer is archived. Unarchive them before turning a schedule on.';
  END IF;
  RETURN NEW;
END;
$$;

-- 4. Customers the app already soft-deleted become archived (so they can be restored), and their
--    schedules and future visits stop. This runs before the triggers below exist, so it is
--    applied explicitly here, once.
UPDATE public.customers SET archived_at = deleted_at WHERE deleted_at IS NOT NULL AND archived_at IS NULL;

SELECT public.apply_customer_archive(id) FROM public.customers WHERE archived_at IS NOT NULL;

CREATE TRIGGER customer_archived AFTER UPDATE OF archived_at ON public.customers
    FOR EACH ROW WHEN (OLD.archived_at IS NULL AND NEW.archived_at IS NOT NULL)
    EXECUTE FUNCTION public.customer_archived_trigger();

CREATE TRIGGER schedule_customer_not_archived BEFORE INSERT OR UPDATE OF is_active ON public.recurring_schedules
    FOR EACH ROW WHEN (NEW.is_active IS DISTINCT FROM false)
    EXECUTE FUNCTION public.schedule_customer_not_archived();

-- 5. Deleting a customer must never take their invoices or jobs with it. Both foreign keys
--    change from CASCADE to RESTRICT: a customer who has either cannot be deleted. (Customers
--    with neither, such as a mistaken entry, can still be deleted.) No data is touched.
ALTER TABLE public.invoices DROP CONSTRAINT IF EXISTS invoices_customer_id_fkey;
ALTER TABLE ONLY public.invoices
    ADD CONSTRAINT invoices_customer_id_fkey FOREIGN KEY (customer_id) REFERENCES public.customers(id) ON DELETE RESTRICT;

ALTER TABLE public.jobs DROP CONSTRAINT IF EXISTS jobs_customer_id_fkey;
ALTER TABLE ONLY public.jobs
    ADD CONSTRAINT jobs_customer_id_fkey FOREIGN KEY (customer_id) REFERENCES public.customers(id) ON DELETE RESTRICT;
