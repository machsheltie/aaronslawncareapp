-- alc-34e: "Won — Add to Schedule" turns a quote visit into a customer and a service job in one
-- transaction (POST /api/quote-visits/:id/convert). The quote visit records what it became, so a
-- retry of the same convert returns that customer and job instead of making a second customer.
-- Additive: two nullable columns, no existing row is changed. Deleting the customer or the job
-- clears the link rather than blocking the delete.
--
-- The constraint names matter. /api/query (src/query/schema.ts) embeds `customers(...)` on jobs
-- through the first foreign key between the two tables, by constraint name. These names sort after
-- jobs_customer_id_fkey, so that embed (and customers -> jobs) stays on jobs.customer_id. The
-- default name, jobs_converted_customer_id_fkey, would sort first and break every job's customer.

ALTER TABLE public.jobs ADD COLUMN converted_customer_id uuid;
ALTER TABLE public.jobs ADD CONSTRAINT jobs_quote_visit_converted_customer_fkey
    FOREIGN KEY (converted_customer_id) REFERENCES public.customers(id) ON DELETE SET NULL;

ALTER TABLE public.jobs ADD COLUMN converted_job_id uuid;
ALTER TABLE public.jobs ADD CONSTRAINT jobs_quote_visit_converted_job_fkey
    FOREIGN KEY (converted_job_id) REFERENCES public.jobs(id) ON DELETE SET NULL;
