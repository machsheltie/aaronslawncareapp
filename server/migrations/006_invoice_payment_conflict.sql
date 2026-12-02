-- alc-a3h: a Stripe payment that arrives for an invoice already settled another way (cash, check,
-- another card or bank payment), refunded or deleted, or for less than the total, never overwrites
-- the row. The webhook records it here instead, and the app shows it on the invoice page.
--   payment_conflict: 'paid_twice' (money came in for a settled invoice; a refund is owed) or
--                     'underpaid' (a Stripe payment below the total; the invoice stays unpaid).
--   payment_conflict_note: one line per conflicting Stripe payment, naming its Stripe id.
-- Additive: no existing row changes.
ALTER TABLE public.invoices ADD COLUMN IF NOT EXISTS payment_conflict text;
ALTER TABLE public.invoices ADD COLUMN IF NOT EXISTS payment_conflict_note text;

ALTER TABLE public.invoices ADD CONSTRAINT invoices_payment_conflict_check
  CHECK (payment_conflict IS NULL OR payment_conflict = ANY (ARRAY['paid_twice'::text, 'underpaid'::text]));

CREATE INDEX IF NOT EXISTS idx_invoices_payment_conflict ON public.invoices USING btree (payment_conflict)
  WHERE (payment_conflict IS NOT NULL);
