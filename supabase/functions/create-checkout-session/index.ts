import Stripe from "npm:stripe@22.0.0";
import { createClient } from "npm:@supabase/supabase-js@2.98.0";

/**
 * VAZO Pro: Stripe-hosted monthly Checkout.
 *
 * SAFETY:
 * - Only authenticated users can call this function.
 * - Checkout is disabled unless VAZO_CHECKOUT_ENABLED=true.
 * - This scope only accepts Stripe sandbox sk_test_ keys and test-mode prices.
 * - Webhook handling (the next scope) is responsible for granting Pro access.
 * - The client cannot choose a price, customer ID, or redirect destination.
 */

type Json = Record<string, unknown>;

const json = (body: Json, status: number, headers: HeadersInit) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { ...headers, "Content-Type": "application/json" },
  });

/**
 * Additional exact browser origins for controlled Vercel Preview deployments.
 * Set VAZO_CHECKOUT_ALLOWED_ORIGINS to a comma-separated list of HTTPS origins.
 * Wildcards, paths, query strings, and credentials are intentionally rejected.
 */
function additionalAllowedOrigins(): string[] {
  const values = (Deno.env.get("VAZO_CHECKOUT_ALLOWED_ORIGINS") ?? "")
    .split(",")
    .map((value) => value.trim())
    .filter(Boolean);

  const result: string[] = [];
  for (const value of values) {
    try {
      const parsed = new URL(value);
      const isLocalHttp = parsed.protocol === "http:" &&
        ["localhost", "127.0.0.1"].includes(parsed.hostname);

      if (
        (parsed.protocol !== "https:" && !isLocalHttp) ||
        parsed.username || parsed.password || parsed.search || parsed.hash ||
        parsed.pathname !== "/" ||
        (value !== parsed.origin && value !== parsed.origin + "/")
      ) {
        console.error("[VAZO Checkout CORS] Invalid configured origin (ignored):", value);
        continue;
      }

      result.push(parsed.origin);
    } catch {
      console.error("[VAZO Checkout CORS] Invalid origin URL in allowlist (ignored).");
    }
  }

  return result;
}

function allowedOrigins(appUrl: URL | null): string[] {
  return [...new Set([
    ...(appUrl ? [appUrl.origin] : []),
    "http://localhost:5173",
    "http://127.0.0.1:5173",
    ...additionalAllowedOrigins(),
  ])];
}

function originHeaders(origin: string | null, appUrl: URL | null): Record<string, string> {
  const permitted = allowedOrigins(appUrl);
  return {
    ...(origin && permitted.includes(origin)
      ? { "Access-Control-Allow-Origin": origin }
      : {}),
    "Access-Control-Allow-Headers": "authorization, apikey, x-client-info, content-type",
    "Access-Control-Allow-Methods": "POST, OPTIONS",
    "Vary": "Origin",
  };
}

function getAppUrl(): URL | null {
  const raw = Deno.env.get("VAZO_APP_URL");
  if (!raw) return null;
  try {
    const url = new URL(raw);
    if (url.protocol !== "https:" &&
        !(url.protocol === "http:" && ["localhost", "127.0.0.1"].includes(url.hostname))) {
      return null;
    }
    if (url.username || url.password || url.search || url.hash) return null;
    // The application lives at its root; never accept redirects from request bodies/headers.
    if (url.pathname !== "/") return null;
    return url;
  } catch {
    return null;
  }
}

async function hashId(value: string): Promise<string> {
  const bytes = new TextEncoder().encode(value);
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
  return [...digest].map((x) => x.toString(16).padStart(2, "0")).join("");
}

Deno.serve(async (req: Request) => {
  const appUrl = getAppUrl();
  const origin = req.headers.get("origin");
  const headers = originHeaders(origin, appUrl);

  if (origin && !allowedOrigins(appUrl).includes(origin)) {
    // Origin is a public website address, not a credential. Log it only when
    // denied so Preview-domain mismatches can be diagnosed precisely.
    console.warn("[VAZO Checkout CORS] Rejected browser origin:", origin);
    console.warn("[VAZO Checkout CORS] Allowed origins:", allowedOrigins(appUrl).join(", "));
    return json({ error: "origin_not_allowed" }, 403, headers);
  }
  if (req.method === "OPTIONS") {
    return new Response(null, { status: 204, headers });
  }
  if (req.method !== "POST") {
    return json({ error: "method_not_allowed" }, 405, headers);
  }

  // This guard is intentionally independent of the client-side feature flag.
  if (Deno.env.get("VAZO_CHECKOUT_ENABLED") !== "true") {
    return json({ error: "checkout_not_enabled" }, 503, headers);
  }

  const secretKey = Deno.env.get("STRIPE_SECRET_KEY") ?? "";
  const priceId = Deno.env.get("STRIPE_PRO_MONTHLY_PRICE_ID") ?? "";
  if (!appUrl || !secretKey.startsWith("sk_test_") || !priceId.startsWith("price_")) {
    console.error("VAZO Checkout configuration missing or not sandbox-only.");
    return json({ error: "checkout_not_configured" }, 503, headers);
  }

  // Validate the actual user against Supabase Auth (not merely a decoded JWT).
  const authHeader = req.headers.get("Authorization");
  const token = authHeader?.match(/^Bearer\s+(.+)$/i)?.[1];
  if (!token) {
    return json({ error: "unauthorized" }, 401, headers);
  }
  const supabaseUrl = Deno.env.get("SUPABASE_URL") ?? "";
  const supabaseAnonKey = Deno.env.get("SUPABASE_ANON_KEY") ?? "";
  const supabaseServiceRoleKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "";
  if (!supabaseUrl || !supabaseAnonKey || !supabaseServiceRoleKey) {
    return json({ error: "checkout_not_configured" }, 503, headers);
  }
  const authClient = createClient(supabaseUrl, supabaseAnonKey, {
    auth: { persistSession: false, autoRefreshToken: false },
  });
  const { data: { user }, error: authError } = await authClient.auth.getUser(token);
  if (authError || !user) {
    return json({ error: "unauthorized" }, 401, headers);
  }

  const admin = createClient(supabaseUrl, supabaseServiceRoleKey, {
    auth: { persistSession: false, autoRefreshToken: false },
  });
  const userId = user.id;

  // Deletion guard is backend-controlled and prevents new purchases while
  // account deletion (including Stripe cleanup) is in progress.
  const { data: deletion, error: deletionReadError } = await admin
    .from("billing_account_deletions")
    .select("user_id")
    .eq("user_id", userId)
    .maybeSingle();
  if (deletionReadError) {
    console.error("Unable to check billing deletion guard:", deletionReadError);
    return json({ error: "checkout_unavailable" }, 503, headers);
  }
  if (deletion) {
    return json({ error: "account_deletion_in_progress" }, 409, headers);
  }

  const stripe = new Stripe(secretKey);

  try {
    // Server-side price validation protects against a misconfigured Price ID.
    const price = await stripe.prices.retrieve(priceId);
    if (
      !price.active ||
      price.livemode ||
      price.currency !== "pln" ||
      price.recurring?.interval !== "month" ||
      price.recurring?.interval_count !== 1 ||
      !price.unit_amount ||
      price.unit_amount <= 0
    ) {
      console.error("VAZO Pro price must be an active monthly sandbox PLN price.");
      return json({ error: "invalid_price_configuration" }, 503, headers);
    }

    // One Stripe Customer per Supabase user per Stripe mode.
    const { data: existingMapping, error: mappingReadError } = await admin
      .from("billing_customers")
      .select("stripe_customer_id")
      .eq("user_id", userId)
      .eq("livemode", false)
      .maybeSingle();
    if (mappingReadError) throw mappingReadError;

    let customerId: string;
    if (existingMapping) {
      customerId = existingMapping.stripe_customer_id;
    } else {
      const identifierHash = await hashId(userId);
      const customer = await stripe.customers.create(
        {
          ...(user.email ? { email: user.email } : {}),
          metadata: { supabase_user_id: userId },
        },
        { idempotencyKey: `vazo-customer-test-v1-${identifierHash}` },
      );

      const { error: insertError } = await admin.from("billing_customers").insert({
        user_id: userId,
        livemode: false,
        stripe_customer_id: customer.id,
      });

      if (insertError) {
        // Another concurrent request may have won the unique-constraint race.
        const { data: concurrent, error: rereadError } = await admin
          .from("billing_customers")
          .select("stripe_customer_id")
          .eq("user_id", userId)
          .eq("livemode", false)
          .maybeSingle();
        if (rereadError || !concurrent) throw insertError;
        customerId = concurrent.stripe_customer_id;
      } else {
        customerId = customer.id;
      }
    }

    // Never rely only on the local webhook cache to prevent duplicate payments.
    const productId = typeof price.product === "string" ? price.product : price.product.id;
    for await (const subscription of stripe.subscriptions.list({
      customer: customerId,
      status: "all",
      limit: 100,
    })) {
      const sameProduct = subscription.items.data.some((item) => {
        const product = item.price.product;
        return (typeof product === "string" ? product : product.id) === productId;
      });
      if (sameProduct && !["canceled", "incomplete_expired"].includes(subscription.status)) {
        return json({ error: "subscription_already_exists" }, 409, headers);
      }
    }

    // Return the same unexpired Checkout URL if a previous attempt is unfinished.
    for await (const session of stripe.checkout.sessions.list({
      customer: customerId,
      created: { gte: Math.floor(Date.now() / 1000) - 86400 },
      limit: 100,
    })) {
      if (
        session.mode === "subscription" &&
        session.status === "open" &&
        session.expires_at > Math.floor(Date.now() / 1000) &&
        session.metadata?.vazo_user_id === userId &&
        session.metadata?.stripe_price_id === priceId &&
        session.url
      ) {
        return json({ url: session.url }, 200, headers);
      }
    }

    // Return the customer to the exact approved frontend origin that started
    // Checkout, so a Preview test does not send them to production.
    const returnOrigin = origin && allowedOrigins(appUrl).includes(origin)
      ? new URL(origin)
      : appUrl;
    const successUrl = new URL("/profile?checkout=success&session_id={CHECKOUT_SESSION_ID}", returnOrigin);
    const cancelUrl = new URL("/profile?checkout=cancel", returnOrigin);
    const identifierHash = await hashId(userId);
    const thirtyMinuteWindow = Math.floor(Date.now() / (30 * 60 * 1000));

    // Re-check immediately before initiating Checkout. A user may request
    // deletion while Stripe customer/subscription checks are in progress.
    const { data: deletionBeforeCheckout, error: finalGuardError } = await admin
      .from("billing_account_deletions")
      .select("user_id")
      .eq("user_id", userId)
      .maybeSingle();
    if (finalGuardError) throw finalGuardError;
    if (deletionBeforeCheckout) {
      return json({ error: "account_deletion_in_progress" }, 409, headers);
    }

    const session = await stripe.checkout.sessions.create(
      {
        mode: "subscription",
        customer: customerId,
        client_reference_id: userId,
        line_items: [{ price: priceId, quantity: 1 }],
        locale: "auto",
        success_url: successUrl.toString(),
        cancel_url: cancelUrl.toString(),
        metadata: { vazo_user_id: userId, stripe_price_id: priceId },
        subscription_data: { metadata: { vazo_user_id: userId } },
      },
      {
        idempotencyKey: `vazo-checkout-test-v1-${identifierHash}-${thirtyMinuteWindow}`,
      },
    );

    if (!session.url) {
      throw new Error("Stripe returned a Checkout Session without a hosted URL.");
    }
    return json({ url: session.url }, 200, headers);
  } catch (error) {
    // Do not leak Stripe credentials, customer IDs or payment details.
    console.error("Unable to create VAZO Checkout Session:", error);
    return json({ error: "checkout_creation_failed" }, 500, headers);
  }
});
