-- Scope 4: atomic, service-only event commit.
-- The Edge Function verifies Stripe signatures and re-fetches the current
-- subscription/invoices before calling this transaction.
CREATE FUNCTION public.apply_stripe_billing_event(
  p_event_id text,
  p_event_type text,
  p_livemode boolean,
  p_user_id uuid,
  p_customer_id text,
  p_subscription_id text,
  p_item_id text,
  p_price_id text,
  p_status text,
  p_period_start timestamptz,
  p_period_end timestamptz,
  p_paid_through timestamptz,
  p_cancel_at_period_end boolean,
  p_cancel_at timestamptz,
  p_canceled_at timestamptz,
  p_ended_at timestamptz
)
RETURNS boolean
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = ''
AS $function$
DECLARE
  v_claimed_event text;
BEGIN
  IF p_livemode IS DISTINCT FROM false THEN
    RAISE EXCEPTION 'This Stripe webhook integration accepts sandbox events only';
  END IF;

  IF p_event_id IS NULL OR p_event_type IS NULL OR p_user_id IS NULL
     OR p_customer_id IS NULL OR p_subscription_id IS NULL
     OR p_price_id IS NULL OR p_status IS NULL
     OR p_cancel_at_period_end IS NULL THEN
    RAISE EXCEPTION 'Missing required Stripe billing event data';
  END IF;

  -- Unique event claim and subscription synchronization happen in the SAME transaction.
  INSERT INTO public.stripe_webhook_events (
    stripe_event_id, livemode, event_type, processing_status,
    attempts, received_at, last_attempt_at
  ) VALUES (
    p_event_id, p_livemode, p_event_type, 'processing',
    1, now(), now()
  )
  ON CONFLICT (stripe_event_id, livemode) DO NOTHING
  RETURNING stripe_event_id INTO v_claimed_event;

  IF v_claimed_event IS NULL THEN
    RETURN false;
  END IF;

  -- A signed event is not enough: never let it associate an arbitrary Customer
  -- with an arbitrary Supabase user. Checkout must have created this mapping.
  IF NOT EXISTS (
    SELECT 1 FROM public.billing_customers c
    WHERE c.user_id = p_user_id AND c.livemode = p_livemode
      AND c.stripe_customer_id = p_customer_id
  ) THEN
    RAISE EXCEPTION 'Stripe customer is not mapped to this Supabase user';
  END IF;

  INSERT INTO public.billing_subscriptions (
    stripe_subscription_id, livemode, user_id, stripe_subscription_item_id,
    stripe_price_id, status, current_period_start, current_period_end,
    paid_through, cancel_at_period_end, cancel_at, canceled_at, ended_at
  ) VALUES (
    p_subscription_id, p_livemode, p_user_id, p_item_id,
    p_price_id, p_status, p_period_start, p_period_end,
    p_paid_through, p_cancel_at_period_end, p_cancel_at, p_canceled_at, p_ended_at
  )
  ON CONFLICT (stripe_subscription_id, livemode) DO UPDATE SET
    stripe_subscription_item_id = EXCLUDED.stripe_subscription_item_id,
    stripe_price_id = EXCLUDED.stripe_price_id,
    status = EXCLUDED.status,
    current_period_start = EXCLUDED.current_period_start,
    current_period_end = EXCLUDED.current_period_end,
    paid_through = EXCLUDED.paid_through,
    cancel_at_period_end = EXCLUDED.cancel_at_period_end,
    cancel_at = EXCLUDED.cancel_at,
    canceled_at = EXCLUDED.canceled_at,
    ended_at = EXCLUDED.ended_at,
    updated_at = now()
  WHERE public.billing_subscriptions.user_id = EXCLUDED.user_id;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Stripe subscription is already associated with a different user';
  END IF;

  UPDATE public.stripe_webhook_events
  SET processing_status = 'processed', processed_at = now()
  WHERE stripe_event_id = p_event_id AND livemode = p_livemode;

  RETURN true;
END;
$function$;

-- PostgreSQL defaults function EXECUTE to PUBLIC: revoke it explicitly.
REVOKE ALL ON FUNCTION public.apply_stripe_billing_event(
  text,text,boolean,uuid,text,text,text,text,text,
  timestamptz,timestamptz,timestamptz,boolean,
  timestamptz,timestamptz,timestamptz
) FROM PUBLIC, anon, authenticated;

GRANT EXECUTE ON FUNCTION public.apply_stripe_billing_event(
  text,text,boolean,uuid,text,text,text,text,text,
  timestamptz,timestamptz,timestamptz,boolean,
  timestamptz,timestamptz,timestamptz
) TO service_role;

COMMENT ON FUNCTION public.apply_stripe_billing_event(
  text,text,boolean,uuid,text,text,text,text,text,
  timestamptz,timestamptz,timestamptz,boolean,
  timestamptz,timestamptz,timestamptz
) IS 'Service-role only, single-transaction signed Stripe webhook event claim and current subscription snapshot. No direct user access.';
