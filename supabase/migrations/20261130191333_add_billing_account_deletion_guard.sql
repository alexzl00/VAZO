-- Blocks new Stripe Checkout attempts while a user account is being removed.
-- Deletion is performed by a trusted Edge Function, not by client-side code.
CREATE TABLE public.billing_account_deletions (
  user_id uuid PRIMARY KEY REFERENCES auth.users(id) ON DELETE CASCADE,
  started_at timestamptz NOT NULL DEFAULT now()
);

ALTER TABLE public.billing_account_deletions ENABLE ROW LEVEL SECURITY;

REVOKE ALL ON TABLE public.billing_account_deletions FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.billing_account_deletions TO service_role;

COMMENT ON TABLE public.billing_account_deletions IS
  'Backend-only account deletion guard: rejects Checkout while irreversible Stripe cleanup and Auth deletion are performed. Row is automatically removed when Auth user is deleted.';