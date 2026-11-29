import {
  SCHEMA_VERSION,
  CheckoutInitRequest,
  CheckoutInitResponse,
  ManageRequest,
  ManageResponse,
  PaymentEvent,
  PaymentRelayResponse,
} from "@moltentech/protocol";
import type { CoalitionConfig } from "./config";
import { mtAuthHeaders, type MtCallerConfig } from "./coalition-signing";
import { ensureTierPrice, type StripeLike, type StripeEvent } from "./stripe";
import { couponPriceCents, verifyCoupon, MD } from "./coupon";
import { dedupeSavedCards } from "./saved-cards";

/** Mint a subscription Checkout Session (with trial) on the operator's Stripe account. */
export async function handleCheckout(
  stripe: StripeLike,
  cfg: CoalitionConfig,
  req: CheckoutInitRequest
): Promise<CheckoutInitResponse> {
  const priceCents = cfg.tierPrices[req.tier];
  if (!priceCents) throw new Error(`No price configured for tier ${req.tier}`);

  const { priceId, productId } = await ensureTierPrice(stripe, cfg.providerSlug, req.tier, priceCents);

  // An operator coupon: only one the OPERATOR signed (`verifyCoupon`). A refused coupon fails
  // the checkout rather than quietly charging full price — the customer was shown the offer.
  // Option H: the coupon is the line's price (`price_data` on the tier's product), never a
  // Stripe coupon. 100 % = a $0 line with no trial; the card is still collected.
  let coupon: { name: string; pct: number; chargedCents: number } | null = null;
  if (req.coupon) {
    const v = verifyCoupon(cfg, req.tier, req.coupon);
    if (!v.ok) throw new Error(`coupon refused: ${v.reason}`);
    if (!productId) throw new Error("the tier price has no product");
    coupon = { name: v.terms.name, pct: v.terms.discountPct, chargedCents: couponPriceCents(priceCents, v.terms.discountPct) };
  }

  const metadata = {
    mtCustomerId: req.customer.mtCustomerId,
    // The hub's checkout intent, echoed back on subscription.created (protocol 0.6.22).
    ...(req.customer.mtIntentId ? { mtIntentId: req.customer.mtIntentId } : {}),
    providerSlug: cfg.providerSlug,
    tier: req.tier,
    email: req.customer.email,
    ...(coupon ? { [MD.name]: coupon.name, [MD.pct]: String(coupon.pct) } : {}),
  };
  const lineItem = coupon
    ? {
        price_data: { currency: "usd", product: productId, unit_amount: coupon.chargedCents, recurring: { interval: "month" } },
        quantity: 1,
      }
    : { price: priceId, quantity: 1 };
  const sessionArgs = (who: Record<string, unknown>) => ({
    mode: "subscription",
    line_items: [lineItem],
    ...who,
    payment_method_collection: "always",
    // A promotion code box on the Stripe page: the operator makes codes in their own
    // Stripe account (Product catalog, Coupons) to hand out, e.g. in promo posts. Off when a
    // hub coupon is applied: a second code on top of the operator's coupon is not an offer
    // anyone made.
    ...(coupon ? {} : { allow_promotion_codes: true }),
    subscription_data: {
      // A 100 % coupon period is already free ($0 line): no trial on top. Any other checkout
      // keeps the operator's usual trial, then charges the line's price.
      ...(coupon?.pct === 100 ? {} : { trial_period_days: cfg.trialDays }),
      metadata,
    },
    metadata,
    success_url: req.successUrl,
    cancel_url: req.cancelUrl,
  });
  // Reuse the customer's Stripe customer from an earlier rental with this operator
  // (customer_subscription_plan.md phase 2), so their nodes can later share one subscription.
  // Without one — or when Stripe no longer knows it (deleted in the dashboard, or minted in the
  // other Stripe mode) — Checkout makes a new customer from the email, as before.
  let session: { url: string | null };
  const known = req.customer.stripeCustomerId;
  if (known) {
    try {
      session = await stripe.checkout.sessions.create(sessionArgs({ customer: known }));
    } catch (err) {
      if (!isMissingCustomer(err)) throw err;
      console.warn(`[checkout] Stripe customer ${known} not found on this account — new customer from the email`);
      session = await stripe.checkout.sessions.create(sessionArgs({ customer_email: req.customer.email }));
    }
  } else {
    session = await stripe.checkout.sessions.create(sessionArgs({ customer_email: req.customer.email }));
  }
  if (!session.url) throw new Error("Stripe returned no checkout URL");

  return {
    schemaVersion: SCHEMA_VERSION,
    checkoutUrl: session.url,
    priceCents,
    currency: "usd",
    trialDays: cfg.trialDays,
    ...(coupon ? { couponApplied: coupon.name, chargedCents: coupon.chargedCents } : {}),
  };
}

/** Stripe's answer for a `customer` id this account does not hold. */
export function isMissingCustomer(err: unknown): boolean {
  const e = err as { code?: string; param?: string; message?: string; raw?: { code?: string; param?: string } };
  const code = e?.code ?? e?.raw?.code;
  const param = e?.param ?? e?.raw?.param;
  return (code === "resource_missing" && (param === "customer" || /customer/i.test(e?.message ?? ""))) ||
    /No such customer/i.test(e?.message ?? "");
}

/** Open the operator-account billing portal, or cancel a subscription. */
export async function handleManage(
  stripe: StripeLike,
  req: ManageRequest
): Promise<ManageResponse> {
  if (req.action === "cancel") {
    await stripe.subscriptions.cancel(req.stripeSubscriptionId);
    return { schemaVersion: SCHEMA_VERSION, ok: true };
  }
  if (req.action === "balance") {
    // Read-only: the credit Stripe keeps on the customer (a negative balance), e.g. an upgrade's.
    // Stripe never refunds it on a cancel; the hub's confirm says it stays (tom 2026-11-29).
    const sub = await stripe.subscriptions.retrieve(req.stripeSubscriptionId);
    const customer = typeof sub.customer === "string" ? sub.customer : sub.customer.id;
    const cust = await stripe.customers.retrieve(customer);
    const balance = typeof cust.balance === "number" ? cust.balance : 0;
    return { schemaVersion: SCHEMA_VERSION, ok: true, creditCents: balance < 0 ? -balance : 0 };
  }
  if (req.action === "cancel_item") return cancelItem(stripe, req.stripeSubscriptionId, req.stripeSubscriptionItemId!);
  if (req.action === "cancel_at_period_end") {
    // A coupon that says "then: end the rental" (H-D1, tom 2026-11-13): the hub asks during the
    // last coupon period, so the renewal at the boundary never charges. The operator already
    // signed "then: end the rental" in the coupon; ending charges nobody. The relayed
    // `subscription.updated` shows "cancels on <date>" on the hub.
    await stripe.subscriptions.update(req.stripeSubscriptionId, { cancel_at_period_end: true });
    return { schemaVersion: SCHEMA_VERSION, ok: true };
  }
  const sub = await stripe.subscriptions.retrieve(req.stripeSubscriptionId);
  const customer = typeof sub.customer === "string" ? sub.customer : sub.customer.id;
  const configuration = await portalConfiguration(stripe);
  const portal = await stripe.billingPortal.sessions.create({
    customer,
    return_url: req.returnUrl,
    ...(configuration ? { configuration } : {}),
  });
  return { schemaVersion: SCHEMA_VERSION, ok: true, portalUrl: portal.url };
}

const stripeCode = (e: unknown) => (e as { code?: string; raw?: { code?: string } })?.code ?? (e as any)?.raw?.code;

/**
 * End ONE node on a bill (customer_subscription_plan.md phase 3b, D3): remove its subscription
 * item with no proration — no credit, the same as a cancel today. Stripe refuses to remove a
 * subscription's last item (tested 11-15), so the bill's only node cancels the subscription.
 *
 * Idempotent: an item already gone (a retry, or the operator removed it in the Dashboard first)
 * answers ok. The item must belong to the subscription named — the hub's two ids must agree.
 */
async function cancelItem(stripe: StripeLike, subId: string, itemId: string): Promise<ManageResponse> {
  const ok = (subscriptionCancelled: boolean): ManageResponse => ({ schemaVersion: SCHEMA_VERSION, ok: true, subscriptionCancelled });
  const sub = (await stripe.subscriptions.retrieve(subId)) as Record<string, any>;
  if (sub.status === "canceled") return ok(true);
  const items = await stripe.subscriptionItems.list({ subscription: subId, limit: 100 });
  const ids = items.data.map((i) => String(i.id));
  if (!ids.includes(itemId)) {
    // Not on this subscription. Gone already is fine; on ANOTHER subscription is a hub bug.
    let elsewhere: string | undefined;
    try {
      const it = (await stripe.subscriptionItems.retrieve(itemId)) as Record<string, any>;
      elsewhere = typeof it.subscription === "string" ? it.subscription : it.subscription?.id;
    } catch (e) {
      if (stripeCode(e) !== "resource_missing") throw e;
    }
    if (elsewhere && elsewhere !== subId) throw new Error(`${itemId} is on ${elsewhere}, not ${subId}`);
    return ok(false);
  }
  if (ids.length === 1) {
    await stripe.subscriptions.cancel(subId);
    console.log(`[manage] ${subId}: last node ${itemId} ended — subscription cancelled`);
    return ok(true);
  }
  await stripe.subscriptionItems.del(itemId, { proration_behavior: "none" });
  console.log(`[manage] ${subId}: node ${itemId} removed (${ids.length - 1} left)`);
  return ok(false);
}

/** Marks the portal configuration this Coalition made, so it is found again rather than re-made. */
export const PORTAL_TAG = "card-invoices-v1";
let portalConfigId: string | null | undefined; // undefined = not looked up yet; null = could not

/**
 * The billing portal the customer gets: update the card and see invoices — nothing else
 * (customer_subscription_plan.md D4, gap G2). Stripe's default portal can cancel, and a cancel
 * there ends EVERY node on a shared bill; the hub is where a customer ends one node.
 *
 * Found by its `mtPortal` metadata among the account's configurations, else created (the
 * "Recurring subscriptions" restricted key may do both — tested 11-15). Cached for the process.
 * Never fatal: on a Stripe error the portal opens with the account default, as before 0.13.0,
 * and the next request tries again.
 */
export async function portalConfiguration(stripe: StripeLike): Promise<string | undefined> {
  if (portalConfigId) return portalConfigId;
  try {
    const list = await stripe.billingPortal.configurations.list({ active: true, limit: 100 });
    const found = list.data.find((c) => (c.metadata as Record<string, string> | undefined)?.mtPortal === PORTAL_TAG);
    if (found) return (portalConfigId = found.id);
    const made = await stripe.billingPortal.configurations.create({
      business_profile: { headline: "Card and invoices. End a node on Flux Hub." }, // ≤ 60 chars
      features: {
        payment_method_update: { enabled: true },
        invoice_history: { enabled: true },
        subscription_cancel: { enabled: false },
        subscription_update: { enabled: false },
        customer_update: { enabled: false },
      },
      metadata: { mtPortal: PORTAL_TAG },
    });
    console.log(`[manage] billing portal configuration ${made.id} created (card + invoices only)`);
    return (portalConfigId = made.id);
  } catch (e) {
    console.error(`[manage] could not set up the card + invoices portal (${(e as Error).message}) — using the account default, which can cancel the whole bill`);
    return undefined;
  }
}
/** Tests only. */
export function resetPortalConfigCache(): void {
  portalConfigId = undefined;
}

/**
 * The subscription id behind an invoice.
 *
 * ⚠️ **`invoice.subscription` does not exist in the API version these webhooks arrive in.**
 * Stripe moved it to `parent.subscription_details.subscription` in the same 2026 revision that
 * moved `current_period_*` off the subscription root onto the line item — the migration
 * `normalizeEvent` already compensates for a few lines below. Reading the removed root field
 * yielded the *string* `"undefined"`, which is 7 characters long and therefore sails through
 * `z.string().min(1)`; MT then looked up a subscription by that name, found nothing, and
 * answered `200 {accepted:false, reason:"unknown_subscription"}`. The relay saw `res.ok`,
 * acked Stripe, and the event was gone.
 *
 * Measured cost: MT-0075's 2026-08-24 renewal (`sub_1U7iN1…Zr1P`, $7.00, 08-24 → 09-24) never
 * reached the hub. It was the first renewal the platform ever had, so this had never fired.
 *
 * Root first so an older API version still works, then the two places the id actually lives.
 * Returns `undefined` rather than a placeholder when nothing resolves: the schema requires a
 * non-empty id on the invoice events, so an unresolvable one fails validation loudly instead
 * of being relayed as a name that matches nothing.
 */
function invoiceSubscriptionId(o: Record<string, any>): string | undefined {
  const idOf = (v: unknown): string | undefined =>
    typeof v === "string" ? v : typeof v === "object" && v !== null ? (v as any).id : undefined;
  const line0 = (o.lines?.data?.[0] ?? {}) as Record<string, any>;
  return (
    idOf(o.subscription) ??
    idOf(o.parent?.subscription_details?.subscription) ??
    idOf(line0.parent?.subscription_item_details?.subscription)
  );
}

/**
 * What each node was charged on an invoice: one entry per subscription item, so the hub can
 * credit each rental on a shared subscription (customer_subscription_plan.md phase 2).
 *
 * The item id lives at `parent.subscription_item_details.subscription_item` in the API version
 * these webhooks arrive in (the same 2026 move as `invoiceSubscriptionId`), and at the root
 * `subscription_item` before it. An item can have several lines on one invoice (a proration
 * beside the renewal), so lines are summed per item and the period spans them all. Lines with
 * no item (a one-off invoice item) are not a node's charge and are left out. Returns `{}` when
 * nothing resolves, so the event keeps its old shape and the hub its old behaviour.
 */
export function invoiceItemLines(
  o: Record<string, any>,
  iso: (s?: number) => string | undefined
): { lines?: { stripeSubscriptionItemId: string; amountCents: number; periodStart: string; periodEnd: string }[] } {
  const idOf = (v: unknown): string | undefined =>
    typeof v === "string" ? v : typeof v === "object" && v !== null ? (v as any).id : undefined;
  const byItem = new Map<string, { amountCents: number; start: number; end: number }>();
  for (const l of (o.lines?.data ?? []) as Record<string, any>[]) {
    const si = idOf(l.parent?.subscription_item_details?.subscription_item) ?? idOf(l.subscription_item);
    if (!si || typeof l.amount !== "number" || !l.period?.start || !l.period?.end) continue;
    const prev = byItem.get(si);
    byItem.set(si, {
      amountCents: (prev?.amountCents ?? 0) + l.amount,
      start: Math.min(prev?.start ?? l.period.start, l.period.start),
      end: Math.max(prev?.end ?? l.period.end, l.period.end),
    });
  }
  if (byItem.size === 0) return {};
  return {
    lines: [...byItem].map(([si, v]) => ({
      stripeSubscriptionItemId: si,
      amountCents: v.amountCents,
      periodStart: iso(v.start)!,
      periodEnd: iso(v.end)!,
    })),
  };
}

/** True when every line on the invoice is a proration (and there is at least one). */
export function onlyProrations(o: Record<string, any>): boolean {
  const lines = (o.lines?.data ?? []) as Record<string, any>[];
  return lines.length > 0 && lines.every((l) => l.parent?.subscription_item_details?.proration === true || l.proration === true);
}

/**
 * Nodes' lines added to or removed from a subscription, from `customer.subscription.updated`
 * (customer_subscription_plan.md phase 3b). Stripe puts the full OLD item list in
 * `previous_attributes.items` whenever any item field changes — including every renewal, which
 * only moves the periods — so the ids are compared, not the presence of the key (tested 11-15).
 *
 * Lines carrying `mtIntentId` were made by `/add-item`; `subscription.item_added` already told
 * MT, so they are not reported as added. Nor are lines carrying `mtJoinedFrom` (`/join-bill`):
 * MT moves that rental from the answer. Removed lines carry their old period end: the rental
 * runs to it. Null when no line came or went.
 */
export function itemsChangedEvent(event: StripeEvent, providerSlug: string): PaymentEvent | null {
  if (event.type !== "customer.subscription.updated") return null;
  const prev = ((event as { data: { previous_attributes?: Record<string, any> } }).data.previous_attributes ?? {}) as Record<string, any>;
  if (!prev.items || !Array.isArray(prev.items.data)) return null;
  const o = event.data.object as Record<string, any>;
  const before = prev.items.data as Record<string, any>[];
  const now = (o.items?.data ?? []) as Record<string, any>[];
  const nowIds = new Set(now.map((i) => String(i.id)));
  const beforeIds = new Set(before.map((i) => String(i.id)));
  const iso = (s?: number) => (s ? new Date(s * 1000).toISOString() : undefined);
  const removed = before
    .filter((i) => !nowIds.has(String(i.id)))
    .map((i) => ({ stripeSubscriptionItemId: String(i.id), ...(i.current_period_end ? { periodEnd: iso(i.current_period_end) } : {}) }));
  const added = now
    .filter((i) => !beforeIds.has(String(i.id)) && !(i.metadata as Record<string, string> | undefined)?.mtIntentId && !(i.metadata as Record<string, string> | undefined)?.[JOINED_FROM])
    .map((i) => ({ stripeSubscriptionItemId: String(i.id), ...(typeof i.price?.unit_amount === "number" ? { amountCents: i.price.unit_amount } : {}) }));
  if (removed.length === 0 && added.length === 0) return null;
  return {
    schemaVersion: SCHEMA_VERSION,
    providerSlug,
    stripeEventId: `${event.id}:items`,
    occurredAt: new Date().toISOString(),
    type: "subscription.items_changed",
    stripeSubscriptionId: String(o.id),
    removed,
    added,
  } as PaymentEvent;
}

/** Old-bill metadata (`/join-bill`, phase 4): cancelled because its node moved to this bill — not an end. */
export const MOVED_TO = "mtMovedTo";
/** Item metadata on a line moved by `/join-bill`: the bill it came from. Not a line added by hand. */
export const JOINED_FROM = "mtJoinedFrom";
/** Bill metadata (`/upgrade`): cancelled because its nodes went into an upgrade on this bill. Not an end. */
export const UPGRADED_TO = "mtUpgradedTo";

/** Map a Stripe event to a normalized PaymentEvent, or null to ignore. */
export function normalizeEvent(event: StripeEvent, providerSlug: string): PaymentEvent | null {
  const o = event.data.object as Record<string, any>;
  const base = { schemaVersion: SCHEMA_VERSION, providerSlug, stripeEventId: event.id, occurredAt: new Date().toISOString() };
  const iso = (s?: number) => (s ? new Date(s * 1000).toISOString() : undefined);

  switch (event.type) {
    case "customer.subscription.created": {
      const md = (o.metadata ?? {}) as Record<string, string>;
      // Stripe API 2026-01-28+ moved current_period_* off the subscription root onto
      // the line item; read item first, fall back to root for older API versions.
      const item0 = (o.items?.data?.[0] ?? {}) as Record<string, any>;
      return {
        ...base,
        type: "subscription.created",
        stripeSubscriptionId: o.id,
        // The node's own line: the per-rental key once a subscription carries several nodes.
        ...(typeof item0.id === "string" ? { stripeSubscriptionItemId: item0.id } : {}),
        stripeCustomerId: String(o.customer),
        mtCustomerId: md.mtCustomerId ?? "",
        ...(md.mtIntentId ? { mtIntentId: md.mtIntentId } : {}),
        email: md.email ?? "",
        tier: md.tier as PaymentEvent extends { tier: infer T } ? T : never,
        priceCents: item0.price?.unit_amount ?? 0,
        currency: "usd",
        trialEndsAt: iso(o.trial_end),
        currentPeriodStart: iso(item0.current_period_start ?? o.current_period_start)!,
        currentPeriodEnd: iso(item0.current_period_end ?? o.current_period_end)!,
      } as PaymentEvent;
    }
    case "invoice.payment_succeeded": {
      if (o.billing_reason === "subscription_create") return null; // first/$0 trial invoice — created handles it
      // A node added to the bill (`/add-item`) is charged on an invoice of PRORATION lines only.
      // `subscription.item_added` already told MT; relaying it as a renewal would move the other
      // nodes' periods and record the part-month as their charge (customer_subscription_plan.md G4).
      // An ended trial (also `subscription_update`) carries a normal line and still relays.
      if (o.billing_reason === "subscription_update" && onlyProrations(o)) return null;
      // Nothing paid and nothing but prorations: a bill cancelled for an upgrade (`/upgrade`), its
      // credit gone to the balance. There is no renewal to record (upgrade_subscription_plan.md).
      if (onlyProrations(o) && (o.amount_paid ?? 0) === 0) return null;
      const line = o.lines?.data?.[0]?.period;
      return {
        ...base,
        type: "invoice.payment_succeeded",
        stripeSubscriptionId: invoiceSubscriptionId(o)!,
        amountPaidCents: o.amount_paid ?? 0,
        currency: "usd",
        currentPeriodStart: iso(line?.start)!,
        currentPeriodEnd: iso(line?.end)!,
        ...invoiceItemLines(o, iso),
      } as PaymentEvent;
    }
    case "invoice.payment_failed":
      // Same removed field, and this is the branch that costs money when it is dropped.
      return { ...base, type: "invoice.payment_failed", stripeSubscriptionId: invoiceSubscriptionId(o)! } as PaymentEvent;
    case "customer.subscription.deleted":
      // A node that joined another bill (`/join-bill`): its old bill closes, the rental runs on
      // its new line. Relaying it would end the rental (customer_subscription_plan.md phase 4).
      if ((o.metadata ?? {})[MOVED_TO]) {
        console.log(`[payments] ${event.id}: ${o.id} closed — its node moved to ${(o.metadata ?? {})[MOVED_TO]}, not relayed`);
        return null;
      }
      // Every node on it went into an upgrade (`/upgrade`): the hub ends those rentals itself.
      if ((o.metadata ?? {})[UPGRADED_TO]) {
        console.log(`[payments] ${event.id}: ${o.id} closed — its nodes went into an upgrade on ${(o.metadata ?? {})[UPGRADED_TO]}, not relayed`);
        return null;
      }
      return { ...base, type: "subscription.cancelled", stripeSubscriptionId: o.id } as PaymentEvent;
    case "customer.subscription.updated": {
      // `updated` fires for every attribute change (renewals roll the period, plan edits,
      // metadata…). The ONLY change relayed is a cancel being scheduled or revoked — the billing
      // portal's default "cancel at period end" used to land here and be dropped, leaving the
      // rental un-cancelled on MT for up to a month. Keyed on `previous_attributes`, which Stripe
      // fills with the fields that changed, so a period roll on an already-scheduled cancel does
      // not re-announce it.
      const prev = ((event as { data: { previous_attributes?: Record<string, unknown> } }).data
        .previous_attributes ?? {}) as Record<string, unknown>;
      if (!("cancel_at_period_end" in prev) && !("cancel_at" in prev)) return null;
      const cancelAtPeriodEnd = Boolean(o.cancel_at_period_end) || o.cancel_at != null;
      const item0 = (o.items?.data?.[0] ?? {}) as Record<string, any>;
      return {
        ...base,
        type: "subscription.updated",
        stripeSubscriptionId: o.id,
        cancelAtPeriodEnd,
        // `cancel_at` is what Stripe sets for both a period-end cancel and a dated one; the
        // period end is the fallback for API versions that leave it null on period-end cancels.
        cancelsAt: cancelAtPeriodEnd
          ? iso(o.cancel_at ?? item0.current_period_end ?? o.current_period_end)
          : undefined,
      } as PaymentEvent;
    }
    case "charge.refunded":
      // ⚠️ KNOWN GAP, not an oversight: a Charge object carries no subscription pointer at all
      // (it has `invoice`, not `subscription`), so this is undefined in practice and MT answers
      // `no_subscription_ref` — the customer's refund alert and email never go out. Closing it
      // needs an `invoices.retrieve` round-trip on the operator's key, which is a bigger change
      // than this fix; the schema already makes the field optional for exactly this event.
      return {
        ...base,
        type: "charge.refunded",
        stripeSubscriptionId: invoiceSubscriptionId(o),
        stripeCustomerId: String(o.customer),
        amountRefundedCents: o.amount_refunded ?? 0,
      } as PaymentEvent;
    default:
      return null;
  }
}

export type RelayResult = {
  /** Transport-level: MT answered 2xx. A 5xx or a thrown fetch is `false`. */
  delivered: boolean;
  /** MT's own verdict. `false` means it took the request but did NOT act on it. */
  accepted: boolean;
  /** MT's machine-readable reason when it refused, e.g. `unknown_subscription`. */
  reason?: string;
  /** The documented terminal-rejection directive. */
  directive?: "cancel";
  /** The hub's rental code for this subscription, answered on `subscription.created`. */
  rentalCode?: string;
};

/**
 * Relay a normalized PaymentEvent outbound to MT.
 *
 * ⚠️ This used to `return res.ok`, which made MT's `{accepted:false}` — its way of saying "I
 * received this and deliberately did nothing" — indistinguishable from success. That is how a
 * paid renewal disappeared without a single error on either side. The verdict now comes back
 * to the caller intact; `handleWebhook` decides what to tell Stripe.
 */
export async function relayPaymentEvent(
  cfg: Pick<CoalitionConfig, "mtBaseUrl"> & MtCallerConfig,
  ev: PaymentEvent,
  fetchImpl: typeof fetch = fetch
): Promise<RelayResult> {
  // One serialization, signed and sent — see the lifecycle relay for why.
  const rawBody = JSON.stringify(ev);
  const res = await fetchImpl(`${cfg.mtBaseUrl}/api/agent/payment`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      ...mtAuthHeaders(cfg, "POST", "/api/agent/payment", rawBody),
    },
    body: rawBody,
  });
  if (!res.ok) return { delivered: false, accepted: false };

  // A 2xx with an unreadable body is treated as accepted: MT's contract is that it only answers
  // 2xx once it has processed the event, and inventing a failure here would re-deliver work it
  // has already done.
  let body: any = {};
  try {
    body = await res.json();
  } catch {
    return { delivered: true, accepted: true };
  }
  // The shared contract (protocol `PaymentRelayResponse`). A body that fails it is a hub/
  // Coalition skew, and the old field-by-field reading below is what we fall back to — with
  // a line in the log, because a drifted contract is exactly what #51 was.
  const parsed = PaymentRelayResponse.safeParse(body);
  if (parsed.success) return { delivered: true, ...parsed.data };
  console.warn(`[payments] relay response does not match PaymentRelayResponse:`, JSON.stringify(body));
  return {
    delivered: true,
    accepted: body?.accepted !== false,
    reason: typeof body?.reason === "string" ? body.reason : undefined,
    directive: body?.directive === "cancel" ? "cancel" : undefined,
    rentalCode: typeof body?.rentalCode === "string" ? body.rentalCode : undefined,
  };
}

/**
 * Stamp the hub's rental code onto the Stripe subscription's metadata.
 *
 * The rental does not exist when the subscription is minted — the hub creates it only when the
 * `subscription.created` relay lands — so the code can only ever be written back afterwards, and
 * only from here: the operator is merchant of record and the hub holds no Stripe credentials.
 * Without it, two same-tier subscriptions from one customer are indistinguishable in the
 * operator's own dashboard.
 *
 * Never fatal: the relay has already been accepted, and a Stripe hiccup here must not turn into
 * a 502 that makes Stripe re-deliver work the hub has already done. Stripe merges metadata by
 * key, so existing keys survive; a re-delivery finds the code already present and does nothing.
 */
export async function stampRentalCode(
  stripe: StripeLike,
  event: StripeEvent,
  rentalCode: string
): Promise<void> {
  const o = event.data.object as Record<string, any>;
  const md = (o.metadata ?? {}) as Record<string, string>;
  if (md.rentalCode !== rentalCode) {
    try {
      await stripe.subscriptions.update(String(o.id), { metadata: { rentalCode } });
    } catch (err) {
      console.error(`[payments] ${event.id}: could not stamp rentalCode ${rentalCode} on ${o.id} —`, err);
    }
  }
  // The same facts on the node's own LINE (customer_subscription_plan.md gap G3): once a
  // subscription carries several nodes, the subscription's metadata describes only the first,
  // and the price change has to find its node by the item. Checkout cannot set item metadata,
  // so it is copied here, once the hub has named the rental.
  const item0 = (o.items?.data?.[0] ?? {}) as Record<string, any>;
  const itemMd = (item0.metadata ?? {}) as Record<string, string>;
  if (typeof item0.id === "string" && itemMd.rentalCode !== rentalCode) {
    const copy: Record<string, string> = { rentalCode };
    for (const k of ["tier", "mtIntentId", MD.name, MD.pct]) if (md[k]) copy[k] = md[k];
    try {
      await stripe.subscriptionItems.update(item0.id, { metadata: copy });
    } catch (err) {
      console.error(`[payments] ${event.id}: could not stamp rentalCode ${rentalCode} on item ${item0.id} —`, err);
    }
  }
}

/**
 * Carry out MT's `directive:"cancel"` — operator #51.
 *
 * MT answers `subscription.created` with it when it will NEVER take the subscription: no slot
 * left, unknown customer, or a sale MT brokered to a different operator. The subscription is
 * still in its trial, so nothing has been charged; but left alone it converts at trial end and
 * the customer pays for a node that does not exist, into an account MT does not hold. Until
 * 2026-09-19 this branch only logged "NOT IMPLEMENTED, acked anyway".
 *
 * Returns true when the subscription is cancelled (or already was — Stripe re-delivers, and a
 * second pass must not fail on the first pass's work). False = the cancel did not happen, and
 * the caller answers 502 so Stripe re-delivers and we try again: MT's refusal is idempotent
 * (a refused intent is never consumed), so the retry re-derives the same directive.
 */
export async function cancelRefusedSubscription(
  stripe: StripeLike,
  event: StripeEvent,
  reason: string | undefined
): Promise<boolean> {
  const o = event.data.object as Record<string, any>;
  const id = String(o.id);
  try {
    const sub = await stripe.subscriptions.retrieve(id);
    if (sub.status === "canceled") {
      console.warn(`[payments] ${event.id}: MT directed cancel (${reason ?? "no reason"}) — ${id} already cancelled`);
      return true;
    }
    await stripe.subscriptions.cancel(id);
    console.error(`[payments] ${event.id}: MT directed cancel (${reason ?? "no reason"}) — cancelled ${id} at Stripe`);
    return true;
  } catch (err) {
    console.error(`[payments] ${event.id}: MT directed cancel (${reason ?? "no reason"}) but ${id} could NOT be cancelled —`, err);
    return false;
  }
}

/**
 * Refusals that are a correct, terminal answer rather than a fault — ack Stripe and move on.
 * Keyed by EVENT TYPE, because the same reason means different things on different events.
 *
 * - `no_subscription_ref` (any event): MT cannot map a refund and says so; nothing to retry.
 * - `unknown_subscription` on a cancel or an update: MT never held this subscription — which
 *   is exactly what the `cancelRefusedSubscription` path produces (Stripe emits
 *   `customer.subscription.deleted` for the cancel we just made). Nothing to tear down.
 *   ⚠️ NOT benign on a renewal: `unknown_subscription` on `invoice.payment_succeeded` is how
 *   MT-0075's paid renewal vanished. Anything not listed here is a fault and is re-delivered.
 */
const BENIGN_ON_ANY_EVENT: ReadonlySet<string> = new Set(["no_subscription_ref"]);
const BENIGN_BY_EVENT: Record<string, ReadonlySet<string>> = {
  "subscription.cancelled": new Set(["unknown_subscription"]),
  "subscription.updated": new Set(["unknown_subscription"]),
  // A bill the hub never knew (made in the Dashboard): nothing on it is a node.
  "subscription.items_changed": new Set(["unknown_subscription"]),
};
export function isBenignRefusal(eventType: string, reason: string | undefined): boolean {
  if (reason === undefined) return false;
  return BENIGN_ON_ANY_EVENT.has(reason) || (BENIGN_BY_EVENT[eventType]?.has(reason) ?? false);
}

/**
 * Verify + handle a Stripe webhook. Returns the HTTP status to send Stripe:
 * 200 = acked (handled or ignored); 400 = bad signature; 502 = relay to MT failed,
 * so Stripe re-delivers (its retry IS the durable queue — the Coalition stays stateless).
 */
export async function handleWebhook(
  stripe: StripeLike,
  cfg: CoalitionConfig,
  rawBody: string | Buffer,
  signature: string,
  fetchImpl: typeof fetch = fetch
): Promise<number> {
  // No webhook secret means no way to authenticate the caller. Refusing is the only
  // safe answer: verifying against a placeholder would accept forged events. The
  // route above already 503s when Stripe is disabled entirely, so this is the
  // narrower case of a key present but a secret missing.
  if (!cfg.stripeWebhookSecret) return 503;

  let event: StripeEvent;
  try {
    event = stripe.webhooks.constructEvent(rawBody, signature, cfg.stripeWebhookSecret);
  } catch {
    return 400;
  }
  // A line added or removed rides on the same `updated` event as a cancel being scheduled, so it
  // goes first and on its own; either failing makes Stripe re-deliver both (MT dedupes).
  const items = itemsChangedEvent(event, cfg.providerSlug);
  if (items) {
    const status = await relayChecked(stripe, event, items, cfg, fetchImpl);
    if (status !== 200) return status;
  }
  const ev = normalizeEvent(event, cfg.providerSlug);
  if (!ev) return 200; // nothing to relay
  return relayChecked(stripe, event, ev, cfg, fetchImpl);
}

async function relayChecked(
  stripe: StripeLike,
  event: StripeEvent,
  ev: PaymentEvent,
  cfg: CoalitionConfig,
  fetchImpl: typeof fetch
): Promise<number> {

  // A mapping that fails its own schema is a bug in THIS file, and the last one cost a paid
  // renewal. It used to ack (200) on the reasoning that re-delivery cannot fix a code defect —
  // true, but it also meant nothing anywhere recorded the loss. A 502 puts it in Stripe's
  // dashboard as a failing delivery, which is the only alarm this stateless service has.
  const parsed = PaymentEvent.safeParse(ev);
  if (!parsed.success) {
    console.error(
      `[payments] ${event.type} ${event.id}: mapping failed validation, NOT relayed —`,
      JSON.stringify(parsed.error.flatten().fieldErrors)
    );
    return 502;
  }

  const result = await relayPaymentEvent(cfg, ev, fetchImpl);
  if (!result.delivered) return 502; // transient — Stripe's retry is the durable queue
  if (result.accepted) {
    if (ev.type === "subscription.created" && result.rentalCode) await stampRentalCode(stripe, event, result.rentalCode);
    if (ev.type === "subscription.created") await dedupeSavedCards(stripe, event);
    return 200;
  }

  // MT took the request and declined to act on it.
  if (result.directive === "cancel") {
    // The documented terminal rejection: cancel the (trialing) subscription, THEN ack. A
    // failed cancel is a 502 so Stripe brings the event back and we try again.
    return (await cancelRefusedSubscription(stripe, event, result.reason)) ? 200 : 502;
  }
  if (isBenignRefusal(ev.type, result.reason)) {
    console.warn(`[payments] ${event.type} ${event.id}: MT declined (${result.reason}) — expected, acked`);
    return 200;
  }
  console.error(
    `[payments] ${event.type} ${event.id}: MT REFUSED (${result.reason ?? "no reason given"}) — not acked, Stripe will re-deliver`
  );
  return 502;
}
