-- Stripe billing tables. Stripe is the source of truth; these are synchronized snapshots.
-- Persist sandbox and live identities independently via livemode.
CREATE TABLE public.billing_customers (
  user_id uuid NOT NULL REFERENCES auth.users(id) ON DELETE RESTRICT,
  livemode boolean NOT NULL,
  stripe_customer_id text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT billing_customers_pkey PRIMARY KEY (user_id, livemode),
  CONSTRAINT billing_customers_stripe_id_unique UNIQUE (stripe_customer_id, livemode),
  CONSTRAINT billing_customers_stripe_id_format CHECK (stripe_customer_id ~ '^cus_')
);

CREATE TABLE public.billing_subscriptions (
  stripe_subscription_id text NOT NULL,
  livemode boolean NOT NULL,
  user_id uuid NOT NULL,
  stripe_subscription_item_id text,
  stripe_price_id text NOT NULL,
  status text NOT NULL,
  current_period_start timestamptz,
  current_period_end timestamptz,
  paid_through timestamptz,
  cancel_at_period_end boolean NOT NULL DEFAULT false,
  cancel_at timestamptz,
  canceled_at timestamptz,
  ended_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT billing_subscriptions_pkey PRIMARY KEY (stripe_subscription_id, livemode),
  CONSTRAINT billing_subscriptions_customer_fkey
    FOREIGN KEY (user_id, livemode)
    REFERENCES public.billing_customers(user_id, livemode)
    ON DELETE CASCADE,
  CONSTRAINT billing_subscriptions_stripe_id_format CHECK (stripe_subscription_id ~ '^sub_'),
  CONSTRAINT billing_subscriptions_item_id_format
    CHECK (stripe_subscription_item_id IS NULL OR stripe_subscription_item_id ~ '^si_'),
  CONSTRAINT billing_subscriptions_price_id_format CHECK (stripe_price_id ~ '^price_'),
  CONSTRAINT billing_subscriptions_status_check CHECK (status IN
    ('incomplete','incomplete_expired','trialing','active','past_due','canceled','unpaid','paused')),
  CONSTRAINT billing_subscriptions_period_order_check
    CHECK (current_period_start IS NULL OR current_period_end IS NULL OR current_period_end >= current_period_start),
  CONSTRAINT billing_subscriptions_item_unique UNIQUE (stripe_subscription_item_id, livemode)
);

CREATE INDEX billing_subscriptions_user_status_idx
  ON public.billing_subscriptions(user_id, livemode, status);

CREATE TABLE public.stripe_webhook_events (
  stripe_event_id text NOT NULL,
  livemode boolean NOT NULL,
  event_type text NOT NULL,
  processing_status text NOT NULL DEFAULT 'processing',
  attempts integer NOT NULL DEFAULT 0,
  received_at timestamptz NOT NULL DEFAULT now(),
  last_attempt_at timestamptz,
  processed_at timestamptz,
  last_error text,
  CONSTRAINT stripe_webhook_events_pkey PRIMARY KEY (stripe_event_id, livemode),
  CONSTRAINT stripe_webhook_events_event_id_format CHECK (stripe_event_id ~ '^evt_'),
  CONSTRAINT stripe_webhook_events_status_check
    CHECK (processing_status IN ('processing','processed','failed')),
  CONSTRAINT stripe_webhook_events_attempts_check CHECK (attempts >= 0)
);

CREATE INDEX stripe_webhook_events_retry_idx
  ON public.stripe_webhook_events(processing_status, received_at)
  WHERE processing_status <> 'processed';

ALTER TABLE public.billing_customers ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.billing_subscriptions ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.stripe_webhook_events ENABLE ROW LEVEL SECURITY;

REVOKE ALL ON TABLE
  public.billing_customers,
  public.billing_subscriptions,
  public.stripe_webhook_events
FROM PUBLIC, anon, authenticated;

GRANT SELECT ON TABLE public.billing_subscriptions TO authenticated;

CREATE POLICY "Users can view their own subscriptions"
  ON public.billing_subscriptions FOR SELECT
  TO authenticated
  USING ((select auth.uid()) = user_id);

GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE
  public.billing_customers,
  public.billing_subscriptions,
  public.stripe_webhook_events
TO service_role;

COMMENT ON TABLE public.billing_customers IS
  'Stripe Customer mapping; one customer per Supabase user per Stripe mode. Blocks Auth deletion until billing cleanup is performed.';
COMMENT ON TABLE public.billing_subscriptions IS
  'Stripe subscription snapshot. Period timestamps come from the single subscription item; paid_through is separately confirmed by paid invoices.';
COMMENT ON COLUMN public.billing_subscriptions.paid_through IS
  'Entitlement end confirmed by paid invoices; never infer solely from scheduled billing period.';
COMMENT ON TABLE public.stripe_webhook_events IS
  'Idempotent Stripe event-processing ledger. Event claim and subscription synchronization must be made atomic in webhook implementation.';
