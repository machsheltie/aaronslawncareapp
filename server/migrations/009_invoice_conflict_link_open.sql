-- alc-0xd: a third payment_conflict kind.
--   link_open: a card or bank payment the webhook recorded settled the invoice, but the Stripe
--              invoice texted to the customer could not be voided, so its link may still be
--              payable. Aaron voids it in Stripe. The invoice stays paid.
-- The note line names the payment and the Stripe invoice.
--
-- Additive only: the check gains one allowed value. No row changes, and every existing row
-- (NULL, 'paid_twice' or 'underpaid') still passes it.
ALTER TABLE public.invoices DROP CONSTRAINT invoices_payment_conflict_check;

ALTER TABLE public.invoices ADD CONSTRAINT invoices_payment_conflict_check
  CHECK (payment_conflict IS NULL OR payment_conflict = ANY (ARRAY['paid_twice'::text, 'underpaid'::text, 'link_open'::text]));
