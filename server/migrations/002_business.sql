-- Business tables, copied from the Supabase dump. No RLS or policies: access is enforced by the API.
-- property_location is plain text (no PostGIS; no rows held a value).
CREATE FUNCTION public.update_updated_at_column() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
BEGIN
  NEW.updated_at = NOW();
  RETURN NEW;
END;
$$;

CREATE TABLE public.contracts (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    customer_id uuid,
    contract_number text NOT NULL,
    contract_date date NOT NULL,
    services text NOT NULL,
    total numeric(10,2) NOT NULL,
    terms text,
    storage_path text,
    status text DEFAULT 'draft'::text NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL
);

CREATE TABLE public.customer_communications (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    customer_id uuid NOT NULL,
    note text NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL
);

CREATE TABLE public.customer_services (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    customer_id uuid NOT NULL,
    service_type text NOT NULL,
    frequency text DEFAULT 'weekly'::text NOT NULL,
    service_day text,
    created_at timestamp with time zone DEFAULT now() NOT NULL
);

CREATE TABLE public.customers (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    created_at timestamp with time zone DEFAULT now(),
    updated_at timestamp with time zone DEFAULT now(),
    name text NOT NULL,
    email text,
    phone text NOT NULL,
    property_address text NOT NULL,
    property_city text DEFAULT 'Louisville'::text,
    property_state text DEFAULT 'KY'::text,
    property_zip text,
    property_size text,
    property_location text,
    auth_user_id uuid,
    notes text,
    tags text[],
    is_active boolean DEFAULT true,
    deleted_at timestamp with time zone,
    service_day text,
    service_frequency text,
    stripe_customer_id text,
    CONSTRAINT customers_property_size_check CHECK ((property_size = ANY (ARRAY['small'::text, 'medium'::text, 'large'::text, 'not_sure'::text])))
);

CREATE TABLE public.equipment (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    name text NOT NULL,
    type text NOT NULL,
    purchase_date date,
    warranty_expiry date,
    hours numeric(8,1),
    notes text,
    created_at timestamp with time zone DEFAULT now() NOT NULL
);

CREATE TABLE public.expenses (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    date date NOT NULL,
    vendor text,
    amount numeric(10,2) NOT NULL,
    category text NOT NULL,
    notes text,
    receipt_path text,
    created_at timestamp with time zone DEFAULT now() NOT NULL
);

CREATE TABLE public.follow_up_reminders (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    customer_id uuid,
    prospect_name text,
    prospect_phone text,
    reminder_date date NOT NULL,
    note text NOT NULL,
    is_completed boolean DEFAULT false NOT NULL,
    completed_at timestamp with time zone,
    created_at timestamp with time zone DEFAULT now() NOT NULL
);

CREATE TABLE public.invoices (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    created_at timestamp with time zone DEFAULT now(),
    updated_at timestamp with time zone DEFAULT now(),
    customer_id uuid NOT NULL,
    job_id uuid,
    invoice_number text NOT NULL,
    invoice_date date DEFAULT CURRENT_DATE NOT NULL,
    due_date date NOT NULL,
    subtotal numeric(10,2) NOT NULL,
    tax numeric(10,2) DEFAULT 0,
    total numeric(10,2) NOT NULL,
    amount_paid numeric(10,2) DEFAULT 0,
    payment_status text DEFAULT 'unpaid'::text NOT NULL,
    payment_method text,
    stripe_payment_intent_id text,
    stripe_payment_status text,
    paid_at timestamp with time zone,
    notes text,
    deleted_at timestamp with time zone,
    stripe_invoice_id text,
    stripe_invoice_url text,
    CONSTRAINT invoices_payment_method_check CHECK ((payment_method = ANY (ARRAY['ach'::text, 'credit_card'::text, 'cash'::text, 'check'::text]))),
    CONSTRAINT invoices_payment_status_check CHECK ((payment_status = ANY (ARRAY['unpaid'::text, 'processing'::text, 'paid'::text, 'failed'::text, 'refunded'::text])))
);

CREATE TABLE public.jobs (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    created_at timestamp with time zone DEFAULT now(),
    updated_at timestamp with time zone DEFAULT now(),
    customer_id uuid NOT NULL,
    service_type text NOT NULL,
    scheduled_date date NOT NULL,
    scheduled_time_start time without time zone,
    scheduled_time_end time without time zone,
    actual_start_time timestamp with time zone,
    actual_end_time timestamp with time zone,
    status text DEFAULT 'scheduled'::text NOT NULL,
    estimated_price numeric(10,2),
    actual_price numeric(10,2),
    notes text,
    customer_instructions text,
    completion_notes text,
    sync_status text DEFAULT 'synced'::text,
    last_sync_attempt timestamp with time zone,
    deleted_at timestamp with time zone,
    recurring_schedule_id uuid,
    is_rescheduled boolean DEFAULT false NOT NULL,
    original_date date,
    job_type text DEFAULT 'service'::text NOT NULL,
    CONSTRAINT jobs_status_check CHECK ((status = ANY (ARRAY['scheduled'::text, 'in_progress'::text, 'completed'::text, 'cancelled'::text]))),
    CONSTRAINT jobs_sync_status_check CHECK ((sync_status = ANY (ARRAY['pending'::text, 'syncing'::text, 'synced'::text, 'error'::text])))
);

CREATE TABLE public.maintenance_log (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    equipment_id uuid NOT NULL,
    date date NOT NULL,
    type text NOT NULL,
    cost numeric(10,2),
    notes text,
    next_due_date date,
    next_due_hours numeric(8,1),
    created_at timestamp with time zone DEFAULT now() NOT NULL
);

CREATE TABLE public.offline_queue (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    created_at timestamp with time zone DEFAULT now(),
    action_type text NOT NULL,
    payload jsonb NOT NULL,
    retry_count integer DEFAULT 0,
    max_retries integer DEFAULT 3,
    last_error text,
    status text DEFAULT 'pending'::text NOT NULL,
    processed_at timestamp with time zone,
    CONSTRAINT offline_queue_action_type_check CHECK ((action_type = ANY (ARRAY['CREATE_JOB'::text, 'UPDATE_JOB'::text, 'DELETE_JOB'::text, 'CREATE_CUSTOMER'::text, 'UPDATE_CUSTOMER'::text, 'UPLOAD_PHOTO'::text, 'CREATE_INVOICE'::text]))),
    CONSTRAINT offline_queue_status_check CHECK ((status = ANY (ARRAY['pending'::text, 'processing'::text, 'completed'::text, 'failed'::text])))
);

CREATE TABLE public.photos (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    created_at timestamp with time zone DEFAULT now(),
    job_id uuid,
    photo_type text NOT NULL,
    storage_path text NOT NULL,
    thumbnail_path text,
    file_size integer,
    mime_type text,
    width integer,
    height integer,
    sent_to_customer boolean DEFAULT false,
    sent_at timestamp with time zone,
    deleted_at timestamp with time zone,
    customer_id uuid,
    notes text,
    CONSTRAINT photos_photo_type_check CHECK ((photo_type = ANY (ARRAY['before'::text, 'after'::text, 'progress'::text])))
);

CREATE TABLE public.quotes (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    customer_id uuid,
    customer_name text NOT NULL,
    customer_address text,
    quote_number text NOT NULL,
    quote_date date DEFAULT CURRENT_DATE NOT NULL,
    items jsonb DEFAULT '[]'::jsonb NOT NULL,
    notes text,
    total numeric(10,2) DEFAULT 0 NOT NULL,
    status text DEFAULT 'draft'::text NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    discounts jsonb
);

CREATE TABLE public.recurring_schedules (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    created_at timestamp with time zone DEFAULT now(),
    updated_at timestamp with time zone DEFAULT now(),
    customer_id uuid NOT NULL,
    service_type text NOT NULL,
    frequency text NOT NULL,
    start_date date NOT NULL,
    preferred_time time without time zone,
    end_date date,
    estimated_price numeric(10,2),
    notes text,
    customer_instructions text,
    is_active boolean DEFAULT true,
    last_generated_date date,
    paused_at timestamp with time zone,
    pause_reason text,
    CONSTRAINT recurring_schedules_frequency_check CHECK ((frequency = ANY (ARRAY['one_time'::text, 'weekly'::text, 'biweekly'::text, 'monthly'::text])))
);

CREATE TABLE public.reviews (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    name text NOT NULL,
    email text,
    service text,
    rating integer NOT NULL,
    review_body text NOT NULL,
    location text,
    status text DEFAULT 'pending'::text NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT reviews_rating_check CHECK (((rating >= 1) AND (rating <= 5)))
);

CREATE TABLE public.schedule_skips (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    created_at timestamp with time zone DEFAULT now(),
    recurring_schedule_id uuid NOT NULL,
    skip_date date NOT NULL,
    reason text
);

CREATE TABLE public.seasonal_messages (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    name text NOT NULL,
    subject text NOT NULL,
    body text NOT NULL,
    category text NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL
);

ALTER TABLE ONLY public.contracts
    ADD CONSTRAINT contracts_pkey PRIMARY KEY (id);

ALTER TABLE ONLY public.customer_communications
    ADD CONSTRAINT customer_communications_pkey PRIMARY KEY (id);

ALTER TABLE ONLY public.customer_services
    ADD CONSTRAINT customer_services_pkey PRIMARY KEY (id);

ALTER TABLE ONLY public.customers
    ADD CONSTRAINT customers_pkey PRIMARY KEY (id);

ALTER TABLE ONLY public.customers
    ADD CONSTRAINT customers_stripe_customer_id_key UNIQUE (stripe_customer_id);

ALTER TABLE ONLY public.equipment
    ADD CONSTRAINT equipment_pkey PRIMARY KEY (id);

ALTER TABLE ONLY public.expenses
    ADD CONSTRAINT expenses_pkey PRIMARY KEY (id);

ALTER TABLE ONLY public.follow_up_reminders
    ADD CONSTRAINT follow_up_reminders_pkey PRIMARY KEY (id);

ALTER TABLE ONLY public.invoices
    ADD CONSTRAINT invoices_invoice_number_key UNIQUE (invoice_number);

ALTER TABLE ONLY public.invoices
    ADD CONSTRAINT invoices_pkey PRIMARY KEY (id);

ALTER TABLE ONLY public.jobs
    ADD CONSTRAINT jobs_pkey PRIMARY KEY (id);

ALTER TABLE ONLY public.maintenance_log
    ADD CONSTRAINT maintenance_log_pkey PRIMARY KEY (id);

ALTER TABLE ONLY public.offline_queue
    ADD CONSTRAINT offline_queue_pkey PRIMARY KEY (id);

ALTER TABLE ONLY public.photos
    ADD CONSTRAINT photos_pkey PRIMARY KEY (id);

ALTER TABLE ONLY public.quotes
    ADD CONSTRAINT quotes_pkey PRIMARY KEY (id);

ALTER TABLE ONLY public.recurring_schedules
    ADD CONSTRAINT recurring_schedules_pkey PRIMARY KEY (id);

ALTER TABLE ONLY public.reviews
    ADD CONSTRAINT reviews_pkey PRIMARY KEY (id);

ALTER TABLE ONLY public.schedule_skips
    ADD CONSTRAINT schedule_skips_pkey PRIMARY KEY (id);

ALTER TABLE ONLY public.schedule_skips
    ADD CONSTRAINT schedule_skips_recurring_schedule_id_skip_date_key UNIQUE (recurring_schedule_id, skip_date);

ALTER TABLE ONLY public.seasonal_messages
    ADD CONSTRAINT seasonal_messages_pkey PRIMARY KEY (id);

CREATE INDEX idx_contracts_customer ON public.contracts USING btree (customer_id);

CREATE INDEX idx_customer_communications_customer ON public.customer_communications USING btree (customer_id);

CREATE INDEX idx_customer_services_customer_id ON public.customer_services USING btree (customer_id);

CREATE INDEX idx_customers_active ON public.customers USING btree (is_active) WHERE (is_active = true);

CREATE INDEX idx_customers_auth_user ON public.customers USING btree (auth_user_id);

CREATE INDEX idx_customers_phone ON public.customers USING btree (phone);

CREATE INDEX idx_expenses_category ON public.expenses USING btree (category);

CREATE INDEX idx_expenses_date ON public.expenses USING btree (date);

CREATE INDEX idx_follow_up_reminders_date ON public.follow_up_reminders USING btree (reminder_date) WHERE (NOT is_completed);

CREATE INDEX idx_invoices_customer ON public.invoices USING btree (customer_id);

CREATE INDEX idx_invoices_invoice_number ON public.invoices USING btree (invoice_number);

CREATE INDEX idx_invoices_job ON public.invoices USING btree (job_id);

CREATE INDEX idx_invoices_payment_status ON public.invoices USING btree (payment_status);

CREATE INDEX idx_invoices_stripe_invoice_id ON public.invoices USING btree (stripe_invoice_id);

CREATE INDEX idx_invoices_stripe_payment_intent ON public.invoices USING btree (stripe_payment_intent_id);

CREATE INDEX idx_jobs_customer ON public.jobs USING btree (customer_id);

CREATE INDEX idx_jobs_recurring ON public.jobs USING btree (recurring_schedule_id);

CREATE INDEX idx_jobs_scheduled_date ON public.jobs USING btree (scheduled_date);

CREATE INDEX idx_jobs_status ON public.jobs USING btree (status);

CREATE INDEX idx_jobs_sync_status ON public.jobs USING btree (sync_status) WHERE (sync_status <> 'synced'::text);

CREATE INDEX idx_maintenance_log_equipment ON public.maintenance_log USING btree (equipment_id);

CREATE INDEX idx_offline_queue_status ON public.offline_queue USING btree (status) WHERE (status = 'pending'::text);

CREATE INDEX idx_photos_customer_id ON public.photos USING btree (customer_id);

CREATE INDEX idx_photos_job ON public.photos USING btree (job_id);

CREATE INDEX idx_photos_type ON public.photos USING btree (photo_type);

CREATE INDEX idx_quotes_customer_id ON public.quotes USING btree (customer_id);

CREATE INDEX idx_recurring_active ON public.recurring_schedules USING btree (is_active) WHERE (is_active = true);

CREATE INDEX idx_recurring_customer ON public.recurring_schedules USING btree (customer_id);

CREATE INDEX idx_schedule_skips_date ON public.schedule_skips USING btree (skip_date);

CREATE INDEX idx_schedule_skips_schedule ON public.schedule_skips USING btree (recurring_schedule_id);

CREATE TRIGGER update_customers_updated_at BEFORE UPDATE ON public.customers FOR EACH ROW EXECUTE FUNCTION public.update_updated_at_column();

CREATE TRIGGER update_invoices_updated_at BEFORE UPDATE ON public.invoices FOR EACH ROW EXECUTE FUNCTION public.update_updated_at_column();

CREATE TRIGGER update_jobs_updated_at BEFORE UPDATE ON public.jobs FOR EACH ROW EXECUTE FUNCTION public.update_updated_at_column();

CREATE TRIGGER update_recurring_schedules_updated_at BEFORE UPDATE ON public.recurring_schedules FOR EACH ROW EXECUTE FUNCTION public.update_updated_at_column();

ALTER TABLE ONLY public.contracts
    ADD CONSTRAINT contracts_customer_id_fkey FOREIGN KEY (customer_id) REFERENCES public.customers(id) ON DELETE SET NULL;

ALTER TABLE ONLY public.customer_communications
    ADD CONSTRAINT customer_communications_customer_id_fkey FOREIGN KEY (customer_id) REFERENCES public.customers(id) ON DELETE CASCADE;

ALTER TABLE ONLY public.customer_services
    ADD CONSTRAINT customer_services_customer_id_fkey FOREIGN KEY (customer_id) REFERENCES public.customers(id) ON DELETE CASCADE;

ALTER TABLE ONLY public.follow_up_reminders
    ADD CONSTRAINT follow_up_reminders_customer_id_fkey FOREIGN KEY (customer_id) REFERENCES public.customers(id) ON DELETE SET NULL;

ALTER TABLE ONLY public.invoices
    ADD CONSTRAINT invoices_customer_id_fkey FOREIGN KEY (customer_id) REFERENCES public.customers(id) ON DELETE CASCADE;

ALTER TABLE ONLY public.invoices
    ADD CONSTRAINT invoices_job_id_fkey FOREIGN KEY (job_id) REFERENCES public.jobs(id) ON DELETE SET NULL;

ALTER TABLE ONLY public.jobs
    ADD CONSTRAINT jobs_customer_id_fkey FOREIGN KEY (customer_id) REFERENCES public.customers(id) ON DELETE CASCADE;

ALTER TABLE ONLY public.jobs
    ADD CONSTRAINT jobs_recurring_schedule_id_fkey FOREIGN KEY (recurring_schedule_id) REFERENCES public.recurring_schedules(id) ON DELETE SET NULL;

ALTER TABLE ONLY public.maintenance_log
    ADD CONSTRAINT maintenance_log_equipment_id_fkey FOREIGN KEY (equipment_id) REFERENCES public.equipment(id) ON DELETE CASCADE;

ALTER TABLE ONLY public.photos
    ADD CONSTRAINT photos_customer_id_fkey FOREIGN KEY (customer_id) REFERENCES public.customers(id) ON DELETE CASCADE;

ALTER TABLE ONLY public.photos
    ADD CONSTRAINT photos_job_id_fkey FOREIGN KEY (job_id) REFERENCES public.jobs(id) ON DELETE CASCADE;

ALTER TABLE ONLY public.quotes
    ADD CONSTRAINT quotes_customer_id_fkey FOREIGN KEY (customer_id) REFERENCES public.customers(id) ON DELETE SET NULL;

ALTER TABLE ONLY public.recurring_schedules
    ADD CONSTRAINT recurring_schedules_customer_id_fkey FOREIGN KEY (customer_id) REFERENCES public.customers(id) ON DELETE CASCADE;

ALTER TABLE ONLY public.schedule_skips
    ADD CONSTRAINT schedule_skips_recurring_schedule_id_fkey FOREIGN KEY (recurring_schedule_id) REFERENCES public.recurring_schedules(id) ON DELETE CASCADE;

