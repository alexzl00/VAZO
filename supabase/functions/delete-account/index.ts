import Stripe from "npm:stripe@22.0.0";
import { createClient } from "npm:@supabase/supabase-js@2.98.0";
import { corsHeaders } from "npm:@supabase/supabase-js@2.98.0/cors";

/**
 * Deletes the authenticated account and its Stripe sandbox billing customer.
 *
 * The customer is removed in Stripe BEFORE deleting auth.users, because
 * deleting the Stripe Customer cancels subscriptions immediately.
 *
 * Any failure aborts Supabase Auth deletion. The deletion guard remains to
 * prevent a new purchase while the user retries a partially completed cleanup.
 * This is a safe, restartable workflow, not a distributed transaction.
 */
function reply(status: number, body: Record<string, unknown>): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeaders, "content-type": "application/json" },
  });
}

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") {
    return new Response(null, { status: 204, headers: corsHeaders });
  }
  if (req.method !== "POST") return reply(405, { error: "method_not_allowed" });

  const authHeader = req.headers.get("Authorization");
  const token = authHeader?.match(/^Bearer\s+(.+)$/i)?.[1];
  if (!token) return reply(401, { error: "unauthorized" });

  const url = Deno.env.get("SUPABASE_URL") ?? "";
  const anonKey = Deno.env.get("SUPABASE_ANON_KEY") ?? "";
  const adminKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "";
  if (!url || !anonKey || !adminKey) {
    return reply(503, { error: "account_deletion_not_configured" });
  }

  const userClient = createClient(url, anonKey, {
    auth: { persistSession: false, autoRefreshToken: false },
  });
  const { data: { user }, error: authError } = await userClient.auth.getUser(token);
  if (!user || authError) return reply(401, { error: "unauthorized" });

  const admin = createClient(url, adminKey, {
    auth: { persistSession: false, autoRefreshToken: false },
  });

  try {
    const { data: customerMappings, error: mappingError } = await admin
      .from("billing_customers")
      .select("stripe_customer_id,livemode")
      .eq("user_id", user.id);
    if (mappingError) throw mappingError;

    // Do not delete accounts with live subscriptions while only the sandbox
    // billing integration is available. Preserve the account for manual review.
    if (customerMappings?.some((mapping) => mapping.livemode)) {
      return reply(409, { error: "live_billing_account_deletion_requires_support" });
    }

    const stripeKey = Deno.env.get("STRIPE_SECRET_KEY") ?? "";
    if ((customerMappings?.length ?? 0) > 0 && !stripeKey.startsWith("sk_test_")) {
      return reply(503, { error: "stripe_test_cleanup_not_configured" });
    }

    // Idempotent guard; checkout rejects all requests while this row exists.
    const { error: guardError } = await admin
      .from("billing_account_deletions")
      .upsert({ user_id: user.id }, { onConflict: "user_id", ignoreDuplicates: true });
    if (guardError) throw guardError;

    if (customerMappings?.length) {
      const stripe = new Stripe(stripeKey);

      for (const mapping of customerMappings) {
        const customer = await stripe.customers.retrieve(mapping.stripe_customer_id);
        if (!customer.deleted) {
          // Expire unfinished sessions before deleting the customer. This also
          // prevents sessions created before the deletion guard from being paid.
          for await (const session of stripe.checkout.sessions.list({
            customer: mapping.stripe_customer_id,
            limit: 100,
          })) {
            if (session.status === "open") {
              try {
                await stripe.checkout.sessions.expire(session.id);
              } catch (error) {
                // In-flight completion/expiration can win the race; verify state.
                const current = await stripe.checkout.sessions.retrieve(session.id);
                if (current.status === "open") throw error;
              }
            }
          }

          const deleted = await stripe.customers.del(mapping.stripe_customer_id);
          if (!deleted.deleted) throw new Error("Stripe did not confirm customer deletion");
        }

        // Delete local payment mapping only after Stripe confirms deletion.
        // billing_subscriptions has ON DELETE CASCADE to billing_customers.
        const { error: cleanupError } = await admin
          .from("billing_customers")
          .delete()
          .eq("user_id", user.id)
          .eq("livemode", false)
          .eq("stripe_customer_id", mapping.stripe_customer_id);
        if (cleanupError) throw cleanupError;
      }
    }

    // Auth deletion cascades profile/user data and the deletion guard row.
    const { error: deletionError } = await admin.auth.admin.deleteUser(user.id);
    if (deletionError) throw deletionError;

    return reply(200, { success: true });
  } catch (error) {
    console.error("VAZO account deletion failed; Auth user retained:", error);
    return reply(500, { error: "account_deletion_failed" });
  }
});
