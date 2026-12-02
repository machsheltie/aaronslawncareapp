-- alc-vrq: a quote visit is for a prospect who is not a customer yet, so it has no customer_id.
-- Only a quote visit may be saved that way; every other job still needs a customer.
-- Additive: no row is deleted or rewritten, and every existing row already satisfies the check.

ALTER TABLE public.jobs ALTER COLUMN customer_id DROP NOT NULL;

ALTER TABLE public.jobs DROP CONSTRAINT IF EXISTS jobs_customer_required_check;
ALTER TABLE public.jobs
    ADD CONSTRAINT jobs_customer_required_check CHECK (job_type = 'quote_visit' OR customer_id IS NOT NULL);
