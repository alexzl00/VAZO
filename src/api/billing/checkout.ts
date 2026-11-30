import { supabase } from "../../lib/supabase";

type CheckoutSessionResponse = {
  url: string;
};

/**
 * Creates a Stripe-hosted VAZO Pro Checkout Session for the signed-in user.
 * The server determines the Price ID. Never pass prices or customer IDs from React.
 */
export async function beginProCheckout(): Promise<void> {
  const { data, error } = await supabase.functions.invoke<CheckoutSessionResponse>(
    "create-checkout-session",
    { method: "POST" },
  );

  if (error) {
    throw new Error("Nie udało się rozpocząć płatności. Spróbuj ponownie.");
  }

  if (!data?.url) {
    throw new Error("Brak adresu bezpiecznej strony płatności.");
  }

  const url = new URL(data.url);

  // Defense-in-depth: redirect only to Stripe's official hosted Checkout.
  if (url.protocol !== "https:" || url.hostname !== "checkout.stripe.com") {
    throw new Error("Nieprawidłowy adres strony płatności.");
  }

  window.location.assign(url.href);
}
