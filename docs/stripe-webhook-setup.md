# Stripe webhook — VAZO Scope 4 (sandbox)

## Deployment

- Supabase Edge Function: `stripe-webhook`
- Endpoint: `https://lshcxmdkqmaukksytcrd.supabase.co/functions/v1/stripe-webhook`
- Function configuration: `verify_jwt = false` (Stripe does not send Supabase JWTs).
- Every request is verified using the Stripe `Stripe-Signature` header and the *raw body*.
- No CORS is necessary: this endpoint receives server-to-server POST events.
- Database migration: `20261130182110_add_atomic_stripe_webhook_processor.sql`.
- The database RPC is callable only by the `service_role`. It atomically writes subscription state and marks the event as processed.

## Stripe Dashboard setup

1. Open Stripe Dashboard in **sandbox/test mode**.
2. Go to **Developers → Webhooks** / **Workbench → Webhooks**, depending on the Stripe Dashboard version.
3. Choose **Add destination** and select **Your account** events (not connected account events).
4. Select **Webhook endpoint** as the destination type.
5. Paste this URL:

   `https://lshcxmdkqmaukksytcrd.supabase.co/functions/v1/stripe-webhook`

6. Subscribe to these seven events:
   - `checkout.session.completed`
   - `customer.subscription.created`
   - `customer.subscription.updated`
   - `customer.subscription.deleted`
   - `invoice.paid`
   - `invoice.payment_failed`
   - `invoice.payment_action_required`
7. Save the destination. Obtain the destination's **Signing secret** (begins `whsec_`).
8. Open **Supabase Dashboard → Edge Functions → Secrets**. Add:

   `STRIPE_WEBHOOK_SECRET=whsec_...`

Do not confuse the webhook signing secret with either Stripe API key.
Do not place it in GitHub or in a `VITE_...` environment variable.

## Existing Supabase secrets

These must also exist:

- `STRIPE_SECRET_KEY=sk_test_...`
- `STRIPE_PRO_MONTHLY_PRICE_ID=price_...`
- `SUPABASE_URL` (Supabase-provided)
- `SUPABASE_SERVICE_ROLE_KEY` (Supabase-provided)

The webhook is intentionally **sandbox-only** and rejects live-mode configurations and events.

## Verify the endpoint

1. In Stripe's destination details, use its test-event feature to send a supported event.
2. Inspect destination delivery attempts and Supabase function logs.
3. A synthetically generated event may not reference a real VAZO customer/subscription, so a failed reconciliation from such an event does NOT prove that the real checkout lifecycle fails. Test a complete checkout with a registered VAZO account in the sandbox.
4. Verify that the customer and subscription rows match the correct user, and the Stripe event ID appears once in `stripe_webhook_events`.
5. Retry a real event delivery: duplicate processing should be ignored.
6. Test first payment, failed renewal and retry, cancellation at period end, and immediate cancellation.
7. Confirm that no UI grants Pro based only on the success URL.

## Important implementation rules

- The webhook identifies the user through the stored `billing_customers` mapping. Event metadata and customer email are **not** trusted for authorization.
- It refreshes the subscription and its paid invoices from Stripe on each handled event.
- Subscription period timestamps come from the single subscription **item**.
- `paid_through` comes only from matching lines on paid subscription invoices. A successful checkout redirect must never grant Pro by itself.
- The transactional RPC prevents partial DB updates and duplicate Stripe event IDs.
- Real paid entitlement, refunds, disputes, free trials, price changes and customer deletion still require final integration testing and explicit business policies.
- A Stripe webhook must return a 5xx if it cannot complete reconciliation, so Stripe can retry.
- Stripe delivery is **not** a substitute for periodic reconciliation if events can be missed beyond Stripe's retry period.
- **Do not enable Checkout yet**: keep both `VAZO_CHECKOUT_ENABLED=false` and `VITE_STRIPE_CHECKOUT_ENABLED=false` until the complete sandbox payment flow, user access enforcement, and account deletion handling are tested.

## References

- https://docs.stripe.com/billing/subscriptions/webhooks
- https://docs.stripe.com/webhooks
- https://docs.stripe.com/api/subscriptions/object
- https://docs.stripe.com/api/invoices/list
- https://supabase.com/docs/guides/functions/function-configuration
