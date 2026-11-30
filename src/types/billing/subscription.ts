/**
 * Stripe synchronization snapshot stored in Supabase.
 *
 * Access is never granted based on the Checkout return URL or on a
 * client-supplied plan. Only verified, server-written billing rows are read.
 */
export type BillingSubscriptionStatus =
  | "incomplete"
  | "incomplete_expired"
  | "trialing"
  | "active"
  | "past_due"
  | "canceled"
  | "unpaid"
  | "paused";

export interface BillingSubscription {
  stripe_subscription_id: string;
  stripe_price_id: string;
  status: BillingSubscriptionStatus;
  paid_through: string | null;
  current_period_end: string | null;
  cancel_at_period_end: boolean;
  cancel_at: string | null;
  canceled_at: string | null;
  ended_at: string | null;
  updated_at: string;
}

export type BillingAccess = {
  plan: "free" | "pro";
  accessUntil: string | null;
  renewalCanceled: boolean;
  paymentPastDue: boolean;
};

function isFuture(value: string | null, now: number): boolean {
  if (!value) return false;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) && parsed > now;
}

/**
 * Display-only entitlement projection.
 *
 * In scope 5 we do NOT use this to authorize database mutations or
 * access to paid data. Actual authorization belongs in RLS/backend checks.
 *
 * Payment policy:
 * - no trial-based Pro grant;
 * - active subscription requires a confirmed paid-through date;
 * - past_due keeps already-paid access only until paid_through;
 * - unpaid, paused and canceled subscriptions lose access immediately;
 * - scheduled cancellation retains prepaid access until expiry.
 */
export function deriveBillingAccess(
  subscriptions: readonly BillingSubscription[],
  now = Date.now(),
): BillingAccess {
  const valid = subscriptions.filter((subscription) =>
    (subscription.status === "active" || subscription.status === "past_due") &&
    isFuture(subscription.paid_through, now) &&
    (!subscription.ended_at || isFuture(subscription.ended_at, now))
  );

  const eligible = valid.sort((a, b) =>
    Date.parse(b.paid_through ?? "") - Date.parse(a.paid_through ?? "")
  )[0];

  return {
    plan: eligible ? "pro" : "free",
    accessUntil: eligible?.paid_through ?? null,
    renewalCanceled: eligible?.cancel_at_period_end ?? false,
    paymentPastDue: eligible?.status === "past_due",
  };
}
