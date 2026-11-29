import Stripe from "stripe";

/**
 * The narrow slice of Stripe the Coalition uses, as an interface so the payment
 * logic can be unit-tested with a fake (real Stripe calls need live keys).
 */
export type StripeEvent = {
  id: string;
  type: string;
  /** `previous_attributes` is present on `*.updated` events only: the fields that changed. */
  data: { object: Record<string, unknown>; previous_attributes?: Record<string, unknown> };
};

export interface StripeLike {
  checkout: { sessions: { create(args: Record<string, unknown>): Promise<{ url: string | null }> } };
  billingPortal: {
    sessions: { create(args: Record<string, unknown>): Promise<{ url: string }> };
    configurations: {
      list(args: Record<string, unknown>): Promise<{ data: { id: string; metadata?: unknown }[] }>;
      create(args: Record<string, unknown>): Promise<{ id: string }>;
    };
  };
  subscriptions: {
    retrieve(
      id: string,
      args?: Record<string, unknown>
    ): Promise<{ customer: string | { id: string }; status?: string } & Record<string, unknown>>;
    update(id: string, args: Record<string, unknown>, opts?: { idempotencyKey?: string }): Promise<unknown>;
    cancel(id: string, args?: Record<string, unknown>): Promise<unknown>;
    list(args: Record<string, unknown>): Promise<{ data: Record<string, any>[] }>;
  };
  /** One node's line on a subscription (customer_subscription_plan.md). */
  subscriptionItems: {
    update(id: string, args: Record<string, unknown>): Promise<unknown>;
    create(args: Record<string, unknown>, opts?: { idempotencyKey?: string }): Promise<Record<string, any>>;
    list(args: Record<string, unknown>): Promise<{ data: Record<string, any>[]; has_more?: boolean }>;
    del(id: string, args?: Record<string, unknown>): Promise<unknown>;
    retrieve(id: string): Promise<Record<string, any>>;
  };
  prices: {
    list(args: { lookup_keys: string[]; active?: boolean; limit?: number }): Promise<{ data: { id: string; product?: string | { id: string } }[] }>;
    create(args: Record<string, unknown>): Promise<{ id: string; product?: string | { id: string } }>;
  };
  products: { create(args: Record<string, unknown>): Promise<{ id: string }> };
  /** Read only (key: Invoices Read): what a join's proration charged. */
  invoices: { list(args: Record<string, unknown>): Promise<{ data: Record<string, any>[] }> };
  webhooks: { constructEvent(payload: string | Buffer, sig: string, secret: string): StripeEvent };
  /** Saved cards: one copy per card per customer (saved-cards.ts). */
  paymentMethods: {
    list(args: Record<string, unknown>): Promise<{ data: Record<string, any>[] }>;
    detach(id: string): Promise<unknown>;
  };
  customers: {
    retrieve(id: string): Promise<Record<string, any>>;
    update(id: string, args: Record<string, unknown>): Promise<unknown>;
    /** An upgrade's waiting credit (key: Customers Write). */
    createBalanceTransaction(id: string, args: Record<string, unknown>, opts?: { idempotencyKey?: string }): Promise<Record<string, any>>;
    listBalanceTransactions(id: string, args?: Record<string, unknown>): Promise<{ data: Record<string, any>[] }>;
  };
}

/** Wrap the real Stripe SDK as a StripeLike. */
export function createStripe(secretKey: string): StripeLike {
  const s = new Stripe(secretKey, { apiVersion: "2025-02-24.acacia", typescript: true });
  return s as unknown as StripeLike;
}

/**
 * Idempotently materialize the operator's recurring Price for (tier, priceCents)
 * via a deterministic lookup_key, so the single declared price flows straight into
 * Stripe with no stored Price IDs. Returns the Stripe Price id.
 *
 * ⚠️ `prices.list({ lookup_keys })`, NOT `prices.search`. Search is eventually consistent:
 * a price created moments ago is missing from it for up to about a minute, so two checkouts
 * seconds apart on a brand-new tier price both went on to create it, and the second failed on
 * the `lookup_key` collision (Stripe test mode, 2026-11-11). `list` reads the lookup key
 * directly. Two creates can still race; the loser re-reads the winner's price.
 */
export async function ensurePrice(
  stripe: StripeLike,
  slug: string,
  tier: string,
  priceCents: number
): Promise<string> {
  return (await ensureTierPrice(stripe, slug, tier, priceCents)).priceId;
}

/**
 * `ensurePrice` plus the Product behind it. A coupon checkout charges an inline
 * `price_data` on THAT product (option H, Coalition 0.9.0), so the invoice line and the tax
 * code are the tier's, whatever the discounted amount.
 */
export async function ensureTierPrice(
  stripe: StripeLike,
  slug: string,
  tier: string,
  priceCents: number
): Promise<{ priceId: string; productId: string }> {
  const idOf = (p: string | { id: string } | undefined) => (typeof p === "string" ? p : p?.id ?? "");
  const lookupKey = `mt-${slug}-${tier}-${priceCents}`;
  const lookup = async () => {
    const p = (await stripe.prices.list({ lookup_keys: [lookupKey], active: true, limit: 1 })).data[0];
    return p ? { priceId: p.id, productId: idOf(p.product) } : null;
  };
  const found = await lookup();
  if (found) return found;

  // IaaS (business use) is the category that matches a rented node; Stripe Tax treats it
  // as non-taxable in the US, whereas the account default ("General - Electronically
  // Supplied Services") is taxed like a digital download.
  const product = await stripe.products.create({
    name: `Flux Hub ${tier.toUpperCase()} (${slug})`,
    tax_code: "txcd_10101000",
  });
  try {
    const price = await stripe.prices.create({
      product: product.id,
      unit_amount: priceCents,
      currency: "usd",
      recurring: { interval: "month" },
      lookup_key: lookupKey,
    });
    return { priceId: price.id, productId: product.id };
  } catch (err) {
    // Another checkout created it between our read and our create.
    const winner = await lookup();
    if (winner) return winner;
    throw err;
  }
}
