import Stripe from "npm:stripe@22.0.0";
import { createClient } from "npm:@supabase/supabase-js@2.98.0";

// Stripe calls this endpoint directly, without a Supabase user JWT.
// Authenticity is established exclusively by Stripe's signed raw request body.
const handled = new Set([
  "checkout.session.completed",
  "customer.subscription.created",
  "customer.subscription.updated",
  "customer.subscription.deleted",
  "invoice.paid",
  "invoice.payment_failed",
  "invoice.payment_action_required",
]);

function response(body: Record<string, unknown>, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", "cache-control": "no-store" },
  });
}

function timestamp(value: number | null | undefined): string | null {
  return value == null ? null : new Date(value * 1000).toISOString();
}

function idOf(value: string | { id: string } | null | undefined): string | null {
  if (!value) return null;
  return typeof value === "string" ? value : value.id;
}

function subscriptionIdFromInvoice(invoice: Stripe.Invoice): string | null {
  // Current Stripe API: invoice.parent.subscription_details.subscription.
  return idOf(invoice.parent?.subscription_details?.subscription);
}

async function paidUntil(
  stripe: Stripe,
  subscriptionId: string,
  priceId: string,
): Promise<string | null> {
  // Stripe's own paid invoices are authoritative for paid entitlement.
  // Inspect up to 100 latest invoices (sufficient for current active subscriptions).
  const invoices = await stripe.invoices.list({
    subscription: subscriptionId,
    status: "paid",
    limit: 100,
  });

  let latestEnd = 0;
  for (const invoice of invoices.data) {
    if (!invoice.livemode && invoice.status === "paid") {
      // The subscription plan may have other invoice items: only the correct Price
      // is allowed to grant VAZO Pro.
      for await (const line of stripe.invoices.listLineItems(invoice.id, { limit: 100 })) {
        if (
          line.parent?.type === "subscription_item_details" &&
          line.pricing?.price_details?.price === priceId &&
          line.parent.subscription_item_details?.proration === false
        ) {
          latestEnd = Math.max(latestEnd, line.period?.end ?? 0);
        }
      }
    }
  }
  return latestEnd ? timestamp(latestEnd) : null;
}

Deno.serve(async (req: Request) => {
  if (req.method !== "POST") return response({ error: "method_not_allowed" }, 405);

  const key = Deno.env.get("STRIPE_SECRET_KEY") ?? "";
  const signingSecret = Deno.env.get("STRIPE_WEBHOOK_SECRET") ?? "";
  const expectedPriceId = Deno.env.get("STRIPE_PRO_MONTHLY_PRICE_ID") ?? "";
  const supabaseUrl = Deno.env.get("SUPABASE_URL") ?? "";
  const adminKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "";

  // Sandbox-only; no accidental live processing until explicitly designed/tested.
  if (!key.startsWith("sk_test_") || !signingSecret.startsWith("whsec_") ||
      !expectedPriceId.startsWith("price_") || !supabaseUrl || !adminKey) {
    return response({ error: "webhook_not_configured" }, 503);
  }

  const signature = req.headers.get("stripe-signature");
  if (!signature) return response({ error: "missing_signature" }, 400);

  const stripe = new Stripe(key);
  let event: Stripe.Event;
  try {
    const raw = await req.text(); // MUST NOT parse JSON before signature verification.
    event = await stripe.webhooks.constructEventAsync(
      raw,
      signature,
      signingSecret,
      undefined,
      Stripe.createSubtleCryptoProvider(),
    );
  } catch {
    return response({ error: "invalid_signature" }, 400);
  }

  if (event.livemode || !handled.has(event.type)) {
    return response({ received: true, ignored: true });
  }

  const object = event.data.object;
  let subscriptionId: string | null = null;
  if (event.type.startsWith("customer.subscription.")) {
    subscriptionId = (object as Stripe.Subscription).id;
  } else if (event.type.startsWith("invoice.")) {
    subscriptionId = subscriptionIdFromInvoice(object as Stripe.Invoice);
  } else if (event.type === "checkout.session.completed") {
    const session = object as Stripe.Checkout.Session;
    if (session.mode === "subscription") subscriptionId = idOf(session.subscription);
  }

  // Events that cannot be associated with a subscription are not VAZO Pro events.
  if (!subscriptionId) return response({ received: true, ignored: true });

  try {
    // Always retrieve current Stripe state: events may arrive out of order.
    const subscription = await stripe.subscriptions.retrieve(subscriptionId);
    if (subscription.livemode) throw new Error("Unexpected live subscription");

    const customerId = idOf(subscription.customer);
    if (!customerId) throw new Error("Missing Stripe customer on subscription");

    const admin = createClient(supabaseUrl, adminKey, {
      auth: { persistSession: false, autoRefreshToken: false },
    });

    // Map solely through the secure customer table, not event metadata or email.
    const { data: customer, error: customerError } = await admin
      .from("billing_customers")
      .select("user_id")
      .eq("stripe_customer_id", customerId)
      .eq("livemode", false)
      .maybeSingle();
    if (customerError) throw customerError;
    if (!customer) {
      // Account deletion removes the Stripe customer first, then its DB mapping.
      // Events for genuinely deleted customers must not retry forever.
      const stripeCustomer = await stripe.customers.retrieve(customerId);
      if (stripeCustomer.deleted) {
        return response({ received: true, ignored: true, reason: "deleted_customer" });
      }
      throw new Error("Stripe customer mapping missing; retryable");
    }

    // Single recurring price/product only. Other subscriptions never grant VAZO Pro.
    const item = subscription.items.data.find((entry) => entry.price.id === expectedPriceId);
    if (!item || subscription.items.data.length !== 1) {
      // Ignore unrelated Stripe products without mutating VAZO entitlement.
      return response({ received: true, ignored: true });
    }

    const confirmedPaidUntil = await paidUntil(stripe, subscription.id, expectedPriceId);
    const { data, error } = await admin.rpc("apply_stripe_billing_event", {
      p_event_id: event.id,
      p_event_type: event.type,
      p_livemode: false,
      p_user_id: customer.user_id,
      p_customer_id: customerId,
      p_subscription_id: subscription.id,
      p_item_id: item.id,
      p_price_id: item.price.id,
      p_status: subscription.status,
      p_period_start: timestamp(item.current_period_start),
      p_period_end: timestamp(item.current_period_end),
      p_paid_through: confirmedPaidUntil,
      p_cancel_at_period_end: subscription.cancel_at_period_end,
      p_cancel_at: timestamp(subscription.cancel_at),
      p_canceled_at: timestamp(subscription.canceled_at),
      p_ended_at: timestamp(subscription.ended_at),
    });
    if (error) throw error;

    return response({ received: true, processed: data === true });
  } catch (error) {
    // Stripe retries non-2xx webhook responses. Transactional RPC rollback means
    // no partially-processed event is acknowledged.
    console.error("VAZO Stripe webhook reconciliation failed:", error);
    return response({ error: "webhook_processing_failed" }, 500);
  }
});
