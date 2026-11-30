# VAZO Stripe Checkout — Scope 3 (sandbox)

## Current deployment
- Supabase Edge Function: `create-checkout-session` (deployed with JWT verification enabled).
- React helper: `src/api/billing/checkout.ts`.
- Profile button: feature gated; disabled by default.
- **No paid access is granted by Checkout.** The Stripe webhook handler must be implemented before enabling payment collection.

## Edge Function secrets (configure in Supabase Dashboard > Edge Functions > Secrets)
Set these directly in Supabase, never commit their values:

| Variable | Example / use |
| --- | --- |
| `STRIPE_SECRET_KEY` | `sk_test_...` (sandbox only in this scope) |
| `STRIPE_PRO_MONTHLY_PRICE_ID` | `price_...` (Stripe active monthly PLN recurring price) |
| `VAZO_APP_URL` | `https://vazo.vercel.app` for current deployment; `http://localhost:5173` for local tests |
| `VAZO_CHECKOUT_ENABLED` | Keep `false` until webhook synchronization, payment testing, and account deletion handling are complete |

Existing Supabase Edge environment variables `SUPABASE_URL`, `SUPABASE_ANON_KEY`, and `SUPABASE_SERVICE_ROLE_KEY` are also required. Do not copy secret keys into any `VITE_...` variable.

## Frontend (Vercel / Vite)

The button is guarded by `import.meta.env.VITE_STRIPE_CHECKOUT_ENABLED === "true"`. Leave this unset or set it to `false` until all backend payment flows are tested. This is purely a UI gate, **not** a security measure; the server has an independent `VAZO_CHECKOUT_ENABLED` switch.

Once webhooks are ready, enable the server switch first, then the frontend switch in the environment where the application should accept sandbox payments. Redeploy Vercel after updating build-time `VITE_...` variables.

## How it works

1. The logged-in React user invokes the protected Edge Function.
2. The server verifies their identity using Supabase Auth.
3. The server checks its configured Stripe Price ID (must be active, PLN, monthly, and test mode).
4. The server creates/reuses a Stripe Customer using an idempotency key and writes the mapping in `billing_customers`.
5. The server rejects existing, nonterminal subscriptions for the product and reuses an open Checkout Session where possible.
6. Stripe Checkout handles card details. Success redirects to `/profile?checkout=success&session_id={CHECKOUT_SESSION_ID}`; cancellation returns `/profile?checkout=cancel`.
7. The **next scope** must verify signed Stripe webhooks, synchronize subscription snapshots, and set paid entitlements before granting Pro.

## Constraints / safeguards
- Sandbox-only: the function rejects non-test Stripe secret keys and live prices.
- The API does not accept a client-supplied Price ID, Customer ID, or return URL.
- Only card payments are enabled in Checkout initially.
- The Checkout idempotency key limits repeated creation in a 30-minute window; Stripe remains the source of truth for active subscriptions.
- Keep the existing `delete-account` function unchanged until the billing-aware cancellation/deletion workflow is implemented. Its current behavior cannot safely handle active Stripe billing.
- The server-side switch defaults to **disabled**. Do not enable it simply because the function has been deployed.

## Verification so far
- Edge function deployed to the VAZO Supabase project as version 2 with JWT verification.
- GitHub `feature/payment` contains the function, client integration, and feature gates.
- There has been no end-to-end live Checkout test, because account Stripe secrets and webhook handling are not configured in this integration stage.

## Official documentation
- https://docs.stripe.com/billing/subscriptions/build-subscriptions?payment-ui=checkout&ui=stripe-hosted&platform=web
- https://docs.stripe.com/api/checkout/sessions/create
- https://docs.stripe.com/billing/subscriptions/webhooks
- https://supabase.com/docs/guides/functions/auth-legacy-jwt
- https://supabase.com/docs/guides/functions/secrets
