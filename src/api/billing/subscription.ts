import { supabase } from "../../lib/supabase";
import {
  deriveBillingAccess,
  type BillingAccess,
  type BillingSubscription,
} from "../../types/billing/subscription";

const SUBSCRIPTION_COLUMNS = [
  "stripe_subscription_id",
  "stripe_price_id",
  "status",
  "paid_through",
  "current_period_end",
  "cancel_at_period_end",
  "cancel_at",
  "canceled_at",
  "ended_at",
  "updated_at",
].join(",");

/**
 * Read the current user's own, RLS-filtered sandbox subscription snapshots.
 *
 * The per-user SELECT policy and the lack of INSERT/UPDATE grants prevent
 * clients from forging a paid subscription.
 *
 * A failed query must not silently show Free: that would hide a network error
 * as a subscription state.
 */
export async function getBillingAccess(userId: string): Promise<BillingAccess> {
  const { data, error } = await supabase
    .from("billing_subscriptions")
    .select(SUBSCRIPTION_COLUMNS)
    .eq("user_id", userId)
    .eq("livemode", false);

  if (error) throw error;

  return deriveBillingAccess(
    (data ?? []) as unknown as BillingSubscription[]
  );
}
