-- alc-qbw: a customer "deleted" the old way (deleted_at set) is archived.
--
-- Cached copies of the old app still remove a customer by setting only deleted_at. The archive
-- trigger and the customer list look at archived_at, so those customers reappeared and their
-- schedules kept running. Now setting deleted_at (null to a value) also sets archived_at, and
-- the same clean-up as archiving runs. Additive: no existing row is rewritten, except customers
-- that already have deleted_at but no archived_at, which become archived (as 003 did once).

CREATE FUNCTION public.customer_soft_delete_sets_archived() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
BEGIN
  NEW.archived_at := COALESCE(NEW.archived_at, NEW.deleted_at);
  RETURN NEW;
END;
$$;

-- BEFORE: stamp archived_at on the row being written.
CREATE TRIGGER customer_soft_delete_sets_archived BEFORE UPDATE OF deleted_at ON public.customers
    FOR EACH ROW WHEN (OLD.deleted_at IS NULL AND NEW.deleted_at IS NOT NULL)
    EXECUTE FUNCTION public.customer_soft_delete_sets_archived();

-- AFTER: pause schedules and cancel future visits. (customer_archived only fires when archived_at
-- is in the UPDATE's own column list, which it is not here.) The work is idempotent.
CREATE TRIGGER customer_soft_delete_archives AFTER UPDATE OF deleted_at ON public.customers
    FOR EACH ROW WHEN (OLD.deleted_at IS NULL AND NEW.deleted_at IS NOT NULL)
    EXECUTE FUNCTION public.customer_archived_trigger();

-- Customers already soft-deleted but not archived (this fires customer_archived for each).
UPDATE public.customers SET archived_at = deleted_at WHERE deleted_at IS NOT NULL AND archived_at IS NULL;
