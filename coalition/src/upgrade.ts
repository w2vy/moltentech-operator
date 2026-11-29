import {
  SCHEMA_VERSION,
  type PaymentEvent,
  type UpgradeRemoveLine,
  type UpgradeRequest,
  type UpgradeResponse,
} from "@moltentech/protocol";
import type { CoalitionConfig } from "./config";
import type { MtCallerConfig } from "./coalition-signing";
import { ensureTierPrice, type StripeLike } from "./stripe";
import { MAX_ITEMS, cardRefusal } from "./add-item";
import { relayPaymentEvent, UPGRADED_TO, type RelayResult } from "./payments";

type Relay = (cfg: Pick<CoalitionConfig, "mtBaseUrl"> & MtCallerConfig, ev: PaymentEvent) => Promise<RelayResult>;

/** Metadata on the new line and the waiting credit: the upgrade's idempotency key. */
export const MD_UPGRADE = "mtUpgrade";

const iso = (s?: number) => (s ? new Date(s * 1000).toISOString() : undefined);
const no = (reason: UpgradeResponse["reason"], message: string, extra: Partial<UpgradeResponse> = {}): UpgradeResponse => ({
  schemaVersion: SCHEMA_VERSION,
  upgraded: false,
  reason,
  message,
  ...extra,
});
const customerOf = (sub: Record<string, any>) => (typeof sub.customer === "string" ? sub.customer : sub.customer?.id);
const lineOf = (l: Record<string, any>) => l.subscription_item ?? l.parent?.subscription_item_details?.subscription_item;
const isProration = (l: Record<string, any>) => Boolean(l.proration ?? l.parent?.subscription_item_details?.proration);

/** True when Stripe refused for want of a key permission (403 `more_permissions_required`). */
function missingPermission(err: unknown): boolean {
  const e = err as { statusCode?: number; code?: string; raw?: { code?: string } };
  return e?.statusCode === 403 || e?.code === "more_permissions_required" || e?.raw?.code === "more_permissions_required";
}

/**
 * The proration invoice the target update made: the one with a proration line for the new item.
 * Read back the same way on a retry (the `/join-bill` lesson: a retry must report the real charge).
 */
async function targetInvoice(stripe: StripeLike, subscriptionId: string, itemId: string) {
  const invoices = (await stripe.invoices.list({ subscription: subscriptionId, limit: 10 })).data;
  return invoices.find((i) => ((i.lines?.data ?? []) as Record<string, any>[]).some((l) => lineOf(l) === itemId && isProration(l)));
}

/** What an invoice put on the customer's balance: its negative total, else 0. */
const creditOf = (inv: Record<string, any> | null | undefined) => (typeof inv?.total === "number" && inv.total < 0 ? -inv.total : 0);

/**
 * `POST /upgrade` — several nodes waiting for a collateral become one bigger node with this
 * operator (upgrade_subscription_plan.md phase 2, B1–B4).
 *
 * 1. Checks: every bill is this customer's; the target is `active`, has no bill-wide discount
 *    and room; each picked line is on its bill with its rental code and the bill isn't ending.
 *    With a waiting credit, the key must be able to add it (Customers: Write) — checked before
 *    anything changes.
 * 2. The target bill, ONE update: the new line in, that bill's picked lines out, prorated
 *    (`always_invoice`) so only the net is charged or credited; `error_if_incomplete`, so a
 *    declined card or 3-D Secure changes nothing (B1).
 * 3. `subscription.item_added` relays as for `/add-item`; MT mints the rental on the slot the
 *    intent reserved. MT refusing now: the new line comes off (no proration) and the answer is
 *    `refused` with the charge, which the operator refunds by hand (add-item D12). The other
 *    bills are left alone.
 * 4. The other bills (B2): their picked lines out, prorated: credits only, no card. A bill left
 *    with no line is cancelled instead, prorated, stamped `mtUpgradedTo` so its delete isn't
 *    relayed as an end. A Stripe error leaves those lines in `pending`; the hub calls again.
 * 5. The waiting credit (B4), once every line is off: a customer balance credit, capped at half
 *    a month of the new node, given once per upgrade (looked up by its metadata on a retry).
 *
 * Idempotent on `idempotencyKey`: a retry finds the new line by `mtIntentId`, skips what is done.
 */
export async function handleUpgrade(
  stripe: StripeLike,
  cfg: CoalitionConfig,
  req: UpgradeRequest,
  relay: Relay = relayPaymentEvent
): Promise<UpgradeResponse> {
  const tierCents = cfg.tierPrices[req.tier];
  if (!tierCents) throw new Error(`No price configured for tier ${req.tier}`);
  const key = req.idempotencyKey;
  const target = req.targetSubscriptionId;

  const byBill = new Map<string, UpgradeRemoveLine[]>();
  for (const l of req.remove) byBill.set(l.stripeSubscriptionId, [...(byBill.get(l.stripeSubscriptionId) ?? []), l]);
  const billIds = [...new Set([target, ...byBill.keys()])];

  // 1. Whose bills, and what is on them.
  const subs: Record<string, Record<string, any>> = {};
  const items: Record<string, Record<string, any>[]> = {};
  for (const id of billIds) {
    subs[id] = (await stripe.subscriptions.retrieve(id)) as Record<string, any>;
    const s = subs[id]!;
    if (customerOf(s) !== req.customer.stripeCustomerId || (s.metadata ?? {}).mtCustomerId !== req.customer.mtCustomerId) {
      return no("not_eligible", "One of those bills isn't yours.");
    }
    items[id] = s.status === "canceled" ? [] : (await stripe.subscriptionItems.list({ subscription: id, limit: MAX_ITEMS })).data;
  }
  const has = (bill: string, itemId: string) => (items[bill] ?? []).some((i) => String(i.id) === itemId);
  const targetLines = byBill.get(target) ?? [];

  let newItem = (items[target] ?? []).find((i) => (i.metadata ?? {}).mtIntentId === req.customer.mtIntentId);

  if (!newItem) {
    const t = subs[target]!;
    if (t.status !== "active") return no("not_eligible", "That bill can't take a new node right now.");
    if ((Array.isArray(t.discounts) && t.discounts.length > 0) || t.discount) {
      return no("not_eligible", "That bill has a discount that would apply to every node on it. Pick another bill.");
    }
    if ((items[target]?.length ?? 0) - targetLines.length + 1 > MAX_ITEMS) return no("not_eligible", "That bill already has 100 nodes.");
    for (const l of req.remove) {
      const s = subs[l.stripeSubscriptionId]!;
      const line = (items[l.stripeSubscriptionId] ?? []).find((i) => String(i.id) === l.stripeSubscriptionItemId);
      if (!line) return no("not_eligible", `${l.rentalCode} is no longer on its bill.`);
      if (((line.metadata ?? {}).rentalCode ?? (s.metadata ?? {}).rentalCode) !== l.rentalCode) {
        return no("not_eligible", `That line isn't ${l.rentalCode}'s.`);
      }
      if (s.cancel_at_period_end || s.cancel_at) return no("not_eligible", `${l.rentalCode}'s bill is set to end.`);
    }
    if (req.waitCreditCents > 0) {
      // Probe on a customer that cannot exist: 404 = the key may, 403 = it may not (stripe-wiring's probes).
      try {
        await stripe.customers.createBalanceTransaction("cus_fhprobe0", { amount: -1, currency: "usd" });
      } catch (err) {
        if (missingPermission(err)) {
          return no("not_eligible", "The operator's Stripe key can't add the waiting credit yet (it needs Customers: Write). Nothing was changed.");
        }
      }
    }

    // 2. The target bill: the new node in, its picked lines out, one prorated invoice.
    const { productId } = await ensureTierPrice(stripe, cfg.providerSlug, req.tier, tierCents);
    if (!productId) throw new Error("the tier price has no product");
    try {
      await stripe.subscriptions.update(
        target,
        {
          items: [
            {
              price_data: { currency: "usd", product: productId, unit_amount: tierCents, recurring: { interval: "month" } },
              quantity: 1,
              metadata: { mtCustomerId: req.customer.mtCustomerId, mtIntentId: req.customer.mtIntentId, tier: req.tier, [MD_UPGRADE]: key },
            },
            ...targetLines.map((l) => ({ id: l.stripeSubscriptionItemId, deleted: true })),
          ],
          proration_behavior: "always_invoice",
          payment_behavior: "error_if_incomplete",
        },
        { idempotencyKey: `upgrade:${key}:target` }
      );
    } catch (err) {
      const why = cardRefusal(err);
      if (why === "card_failed") return no(why, "Your saved card was declined, so nothing changed.");
      if (why === "action_required") return no(why, "Your bank wants to confirm this payment, so nothing changed. Update your card in Manage billing and try again.");
      throw err;
    }
    items[target] = (await stripe.subscriptionItems.list({ subscription: target, limit: MAX_ITEMS })).data;
    newItem = items[target]!.find((i) => (i.metadata ?? {}).mtIntentId === req.customer.mtIntentId);
    if (!newItem) throw new Error(`${target}: the new line is not on the bill after the update`);
  }

  const newId = String(newItem.id);
  const inv = await targetInvoice(stripe, target, newId);
  const chargedCents = typeof inv?.amount_paid === "number" ? inv.amount_paid : 0;
  let creditedCents = creditOf(inv);
  const removed = targetLines.map((l) => l.stripeSubscriptionItemId).filter((id) => !has(target, id));
  const periodEnd = iso(newItem.current_period_end ?? subs[target]!.current_period_end);

  // 3. MT mints the new node the way it mints every rental.
  let rentalCode = (newItem.metadata ?? {}).rentalCode as string | undefined;
  if (!rentalCode) {
    const ev = {
      schemaVersion: SCHEMA_VERSION,
      type: "subscription.item_added",
      providerSlug: cfg.providerSlug,
      stripeEventId: `mt_upgrade_${newId}`,
      occurredAt: new Date().toISOString(),
      stripeSubscriptionId: target,
      stripeSubscriptionItemId: newId,
      stripeCustomerId: req.customer.stripeCustomerId,
      mtCustomerId: req.customer.mtCustomerId,
      mtIntentId: req.customer.mtIntentId,
      email: req.customer.email,
      tier: req.tier,
      priceCents: tierCents,
      amountPaidCents: chargedCents,
      currency: "usd",
      currentPeriodStart: iso(newItem.current_period_start ?? subs[target]!.current_period_start)!,
      currentPeriodEnd: periodEnd!,
    } as PaymentEvent;
    let result: RelayResult = { delivered: false, accepted: false };
    for (let attempt = 0; attempt < 3 && !result.delivered; attempt++) {
      result = await relay(cfg, ev).catch(() => ({ delivered: false, accepted: false }) as RelayResult);
    }
    if (!result.accepted || !result.rentalCode) {
      await stripe.subscriptionItems
        .del(newId, { proration_behavior: "none" })
        .catch((e: Error) => console.error(`[upgrade] could not remove ${newId} after a refusal: ${e.message}`));
      console.error(`[upgrade] ${target}: MT did not take the new node (${result.reason ?? (result.delivered ? "refused" : "unreachable")}) — ${chargedCents}¢ charged, refund by hand`);
      return no("refused", "The new node couldn't be set up, so it was taken off your bill. The operator will refund what was charged.", {
        chargedCents,
        creditedCents,
        stripeSubscriptionItemId: newId,
        removed,
      });
    }
    rentalCode = result.rentalCode;
    await stripe.subscriptionItems
      .update(newId, { metadata: { rentalCode } })
      .catch((e: Error) => console.error(`[upgrade] could not stamp ${rentalCode} on ${newId}: ${e.message}`));
  }

  // 4. The other bills: credits only.
  const pending: string[] = [];
  for (const [bill, lines] of byBill) {
    if (bill === target) continue;
    const present = lines.filter((l) => has(bill, l.stripeSubscriptionItemId));
    removed.push(...lines.filter((l) => !has(bill, l.stripeSubscriptionItemId)).map((l) => l.stripeSubscriptionItemId));
    if (present.length === 0) continue;
    try {
      if (present.length >= (items[bill]?.length ?? 0)) {
        // Stripe won't leave a subscription with no line: the whole bill ends, prorated.
        await stripe.subscriptions.update(bill, { metadata: { [UPGRADED_TO]: target } });
        await stripe.subscriptions.cancel(bill, { prorate: true, invoice_now: true });
      } else {
        await stripe.subscriptions.update(
          bill,
          { items: present.map((l) => ({ id: l.stripeSubscriptionItemId, deleted: true })), proration_behavior: "always_invoice" },
          { idempotencyKey: `upgrade:${key}:${bill}` }
        );
      }
      const after = (await stripe.subscriptions.retrieve(bill, { expand: ["latest_invoice"] })) as Record<string, any>;
      creditedCents += creditOf(after.latest_invoice as Record<string, any> | null);
      removed.push(...present.map((l) => l.stripeSubscriptionItemId));
    } catch (e) {
      console.error(`[upgrade] ${bill}: could not take off ${present.map((l) => l.rentalCode).join(", ")} — ${(e as Error).message}`);
      pending.push(...present.map((l) => l.stripeSubscriptionItemId));
    }
  }

  // 5. The waiting credit, once, when every line is off.
  let waitCreditCents = 0;
  if (req.waitCreditCents > 0 && pending.length === 0) {
    const want = Math.min(req.waitCreditCents, Math.floor(tierCents / 2));
    const given = (await stripe.customers.listBalanceTransactions(req.customer.stripeCustomerId, { limit: 100 })).data.find(
      (t) => (t.metadata ?? {})[MD_UPGRADE] === key
    );
    if (given) {
      waitCreditCents = -Number(given.amount ?? 0);
    } else if (want > 0) {
      try {
        await stripe.customers.createBalanceTransaction(
          req.customer.stripeCustomerId,
          {
            amount: -want,
            currency: "usd",
            description: `Upgrade to ${req.tier}: half the time your nodes waited for the operator`,
            metadata: { [MD_UPGRADE]: key, rentalCode: rentalCode! },
          },
          { idempotencyKey: `upgrade:${key}:wait` }
        );
        waitCreditCents = want;
      } catch (e) {
        console.error(`[upgrade] ${req.customer.stripeCustomerId}: waiting credit of ${want}¢ not given — ${(e as Error).message}`);
      }
    }
    creditedCents += waitCreditCents;
  }

  console.log(
    `[upgrade] ${target}: + ${newId} ${rentalCode} (${req.tier}), ${removed.length} line(s) off, ${pending.length} pending, ` +
      `${chargedCents}¢ charged, ${creditedCents}¢ credited`
  );
  return {
    schemaVersion: SCHEMA_VERSION,
    upgraded: true,
    stripeSubscriptionItemId: newId,
    rentalCode,
    chargedCents,
    creditedCents,
    waitCreditCents,
    priceCents: tierCents,
    ...(periodEnd ? { currentPeriodEnd: periodEnd } : {}),
    removed,
    ...(pending.length ? { pending } : {}),
  };
}
