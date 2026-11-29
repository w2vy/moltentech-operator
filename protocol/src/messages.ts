import { z } from "zod";
import {
  Currency,
  Envelope,
  NoCtrl,
  PriceCents,
  ProviderSlug,
  TierKey,
  Timestamp,
} from "./common";
import { SignedCoupon } from "./coupon";
import { PriceChangeClaim, SignedPriceChange } from "./price-change";

// ───────────────────────────────────────────────────────────────────────────
// 1. checkout-init  —  MT → operator Coalition
//    MT asks the Coalition to quote the price and mint a subscription Checkout
//    Session (trial enabled) on the OPERATOR's Stripe account. Auth: MT-issued key.
// ───────────────────────────────────────────────────────────────────────────
export const CheckoutInitRequest = Envelope.extend({
  providerSlug: ProviderSlug,
  tier: TierKey,
  /** The MT customer buying — the Coalition passes email to Checkout and echoes mtCustomerId back in events. */
  customer: z.object({
    mtCustomerId: z.string().min(1),
    email: z.string().email(),
    /**
     * The hub's CheckoutIntent for THIS checkout (hub 2026-10-07). The Coalition stamps it on the
     * subscription's metadata beside mtCustomerId and echoes it back on `subscription.created`,
     * so the hub binds the sale to the exact intent — and the collateral proven with it — rather
     * than the newest open one. Optional both ways: an older hub sends none, an older Coalition
     * echoes none, and the hub then falls back to its newest-intent match.
     */
    mtIntentId: z.string().min(1).optional(),
    /**
     * The customer's existing Stripe customer on THIS operator's account (hub 2026-11-15,
     * customer_subscription_plan.md phase 2), from an earlier card rental with the same
     * operator. The Coalition reuses it instead of letting Checkout mint a new customer per
     * rental, so one customer's nodes can share a subscription later. If Stripe no longer
     * knows it (deleted, or minted in the other Stripe mode), the Coalition falls back to
     * `email`. Optional both ways: an older hub sends none, an older Coalition strips it.
     */
    stripeCustomerId: z.string().regex(/^cus_[A-Za-z0-9]+$/).optional(),
  }),
  /** Dedupe a double-click / retry so only one session is created. */
  idempotencyKey: z.string().min(1),
  successUrl: z.string().url(),
  cancelUrl: z.string().url(),
  /**
   * An operator coupon the customer applied (hub 2026-11-11). The Coalition re-verifies the
   * signature against its OWN `OWNER_ADDRESS` before discounting anything, so the hub cannot
   * invent a discount. The hub owns the use count; the Coalition cannot see it. Optional both
   * ways: an older hub sends none; an older Coalition strips it and charges the full price.
   */
  coupon: SignedCoupon.optional(),
});
export type CheckoutInitRequest = z.infer<typeof CheckoutInitRequest>;

export const CheckoutInitResponse = Envelope.extend({
  /** Stripe-hosted Checkout URL to redirect the customer to. */
  checkoutUrl: z.string().url(),
  /** The price the Coalition will actually charge (MT confirms == listed before redirect). */
  priceCents: PriceCents,
  currency: Currency,
  /** Free-trial length applied (operator-selectable 1–30). Never 0: the node is
   *  delivered inside the trial, before the first charge — same rule as `Manifest.trialDays`. */
  trialDays: z.number().int().min(1).max(30),
  /** The coupon code this session carries, once the Coalition accepted it. Absent = none. */
  couponApplied: z.string().optional(),
  /**
   * With `couponApplied` (Coalition 0.9.0+, option H): the monthly price the line charges,
   * tier × (1 − pct) rounded down. A 100 % coupon = 0 and NO trial (the free months are the
   * $0 line); `trialDays` then reports the operator's setting, not what this session got.
   * The hub refuses a coupon checkout whose answer lacks it (an older Coalition would charge
   * the price through a Stripe coupon or not at all).
   */
  chargedCents: z.number().int().nonnegative().optional(),
});
export type CheckoutInitResponse = z.infer<typeof CheckoutInitResponse>;

// ───────────────────────────────────────────────────────────────────────────
// 1b. add-item  —  MT → operator Coalition (customer_subscription_plan.md phase 3)
//     Add one more node to a bill the customer already has with this operator: a new
//     subscription item, the rest of this period charged now on the saved card. No Stripe
//     page, no trial (D1). The Coalition then relays `subscription.item_added` so MT mints
//     the rental exactly as for `subscription.created` (D11), and answers with its code.
// ───────────────────────────────────────────────────────────────────────────
export const AddItemRequest = Envelope.extend({
  providerSlug: ProviderSlug,
  tier: TierKey,
  /** The bill the customer picked (D10). The Coalition checks it is theirs and open. */
  stripeSubscriptionId: z.string().regex(/^sub_[A-Za-z0-9]+$/),
  customer: z.object({
    mtCustomerId: z.string().min(1),
    email: z.string().email(),
    /** The hub's CheckoutIntent for this node; echoed on `subscription.item_added`. */
    mtIntentId: z.string().min(1),
    /** Must own `stripeSubscriptionId`. */
    stripeCustomerId: z.string().regex(/^cus_[A-Za-z0-9]+$/),
  }),
  idempotencyKey: z.string().min(1),
  /** An operator coupon, re-verified by the Coalition exactly as on checkout (option H). */
  coupon: SignedCoupon.optional(),
});
export type AddItemRequest = z.infer<typeof AddItemRequest>;

/**
 * Why a node was NOT added. `not_eligible`: the bill is not this customer's, not active, full
 * (100 items) or carries a bill-wide discount. `card_failed` / `action_required`: the saved card
 * was declined or needs 3-D Secure — nothing was charged, the customer can use a separate bill.
 * `refused`: the card WAS charged but MT would not take the node (D12) — the item is removed and
 * the charge must be refunded by hand.
 */
export const AddItemRefusal = z.enum(["not_eligible", "card_failed", "action_required", "refused"]);
export type AddItemRefusal = z.infer<typeof AddItemRefusal>;

export const AddItemResponse = Envelope.extend({
  added: z.boolean(),
  reason: AddItemRefusal.optional(),
  /** Plain words for the customer when not added. */
  message: z.string().optional(),
  stripeSubscriptionItemId: z.string().min(1).optional(),
  /** The rental MT minted (when added). */
  rentalCode: z.string().min(1).optional(),
  /** Charged now: the rest of this period. Also set on `refused` (what to refund). */
  chargedCents: z.number().int().nonnegative().optional(),
  /** The node's monthly price from the next renewal. */
  priceCents: z.number().int().nonnegative().optional(),
  /** The bill's renewal date. */
  currentPeriodEnd: Timestamp.optional(),
});
export type AddItemResponse = z.infer<typeof AddItemResponse>;

// ───────────────────────────────────────────────────────────────────────────
// 1c. join-bill  —  MT → operator Coalition (customer_subscription_plan.md phase 4)
//     Move a node that is alone on its own bill onto another of the customer's bills with
//     this operator, so they renew in one charge. MT calls it in the last hours before the
//     OLD bill renews: the node's line is added to the target at its current price, charged
//     only from the old bill's renewal to the target's (`proration_date`), then the old bill is
//     cancelled at once with no credit. The customer pays for each day once. The old bill's
//     cancel is a move, not an end, and is not relayed.
// ───────────────────────────────────────────────────────────────────────────
export const JoinBillRequest = Envelope.extend({
  providerSlug: ProviderSlug,
  /** The node being moved; must be the old bill's only line. */
  rentalCode: z.string().min(1),
  /** The node's own bill today. */
  fromSubscriptionId: z.string().regex(/^sub_[A-Za-z0-9]+$/),
  /** The bill the customer picked (D10). The Coalition checks it is theirs and open. */
  toSubscriptionId: z.string().regex(/^sub_[A-Za-z0-9]+$/),
  customer: z.object({
    mtCustomerId: z.string().min(1),
    /** Must own both bills. */
    stripeCustomerId: z.string().regex(/^cus_[A-Za-z0-9]+$/),
  }),
  /**
   * One per scheduled join (hub: the Payment + when the customer picked the bill). Stripe answers
   * a key it has seen with the same reply for 24 h, so a join tried again after a declined card
   * needs a new key, while a retry of the same try must reuse it. Absent = rental + old bill
   * (Coalition 0.15.0 always used that, which replayed the decline — staging 11-17).
   */
  idempotencyKey: z.string().min(1).optional(),
});
export type JoinBillRequest = z.infer<typeof JoinBillRequest>;

/**
 * Why a node did NOT join. `not_eligible`: a bill is not this customer's, the target is not
 * active / full / carries a bill-wide discount, or the old bill is not this one node alone or is
 * cancelling. `card_failed` / `action_required`: the saved card was declined or needs 3-D Secure.
 * In every case nothing changed: the old bill renews as normal.
 */
export const JoinBillRefusal = z.enum(["not_eligible", "card_failed", "action_required"]);
export type JoinBillRefusal = z.infer<typeof JoinBillRefusal>;

export const JoinBillResponse = Envelope.extend({
  joined: z.boolean(),
  reason: JoinBillRefusal.optional(),
  /** Plain words for the customer when not joined. */
  message: z.string().optional(),
  /** The node's new line on the target bill. */
  stripeSubscriptionItemId: z.string().min(1).optional(),
  /** Charged now: from the old bill's renewal to the target's. */
  chargedCents: z.number().int().nonnegative().optional(),
  /** The node's monthly price (unchanged by the move). */
  priceCents: z.number().int().nonnegative().optional(),
  /** The target bill's renewal: the node is paid up to here. */
  currentPeriodEnd: Timestamp.optional(),
  /** False when the line was added but the old bill would not cancel: cancel it by hand or it charges twice. */
  oldBillCancelled: z.boolean().optional(),
});
export type JoinBillResponse = z.infer<typeof JoinBillResponse>;

// ───────────────────────────────────────────────────────────────────────────
// 1d. upgrade  —  MT → operator Coalition (upgrade_subscription_plan.md phase 2)
//     Several nodes waiting for a collateral (NEEDS CONFIG, no VM) become one bigger node with
//     the same operator. On the target bill, in ONE update: the new line is added and that
//     bill's picked lines removed, prorated (`always_invoice`), so only the net is charged or
//     credited. Then the picked lines on the customer's other bills are removed (credits only),
//     and the half waiting-time credit goes on the customer's Stripe balance. The new line's
//     `subscription.item_added` relays as for `/add-item`, so MT mints the rental the usual way.
// ───────────────────────────────────────────────────────────────────────────
export const UpgradeRemoveLine = z.object({
  rentalCode: z.string().min(1),
  stripeSubscriptionId: z.string().regex(/^sub_[A-Za-z0-9]+$/),
  stripeSubscriptionItemId: z.string().regex(/^si_[A-Za-z0-9]+$/),
});
export type UpgradeRemoveLine = z.infer<typeof UpgradeRemoveLine>;

export const UpgradeRequest = Envelope.extend({
  providerSlug: ProviderSlug,
  /** The new node's tier. */
  tier: TierKey,
  /** The bill that gets the new node (the customer's pick). Must be `active`. */
  targetSubscriptionId: z.string().regex(/^sub_[A-Za-z0-9]+$/),
  customer: z.object({
    mtCustomerId: z.string().min(1),
    email: z.string().email(),
    /** The hub's CheckoutIntent (holds the reserved slot + new collateral); on `subscription.item_added`. */
    mtIntentId: z.string().min(1),
    /** Must own the target AND every bill a removed line is on (review finding 5). */
    stripeCustomerId: z.string().regex(/^cus_[A-Za-z0-9]+$/),
  }),
  /** The nodes given up for the new one. */
  remove: z.array(UpgradeRemoveLine).min(1).max(100),
  /**
   * A split (Coalition 0.19.0): MORE new nodes of the same tier, one hub intent each, beside
   * `customer.mtIntentId`. Each becomes its own line and its own `subscription.item_added`.
   * Absent = one new node (Coalition 0.18.x requests).
   */
  extraIntentIds: z.array(z.string().min(1)).max(99).optional(),
  /** Half the time the nodes waited on the operator's delete; capped by the Coalition. */
  waitCreditCents: z.number().int().nonnegative().default(0),
  /** One per upgrade. A retry of the same upgrade reuses it and finishes what is left. */
  idempotencyKey: z.string().min(1),
});
export type UpgradeRequest = z.infer<typeof UpgradeRequest>;

/**
 * Why nothing changed. `not_eligible`: a bill or line is not this customer's, the target is not
 * active / full / has a bill-wide discount, a line is set to end, or the key can't add the waiting
 * credit. `card_failed` / `action_required`: the net charge was declined or needs 3-D Secure.
 * `refused`: the bill WAS changed but MT would not take the new node — the new line was removed;
 * the operator refunds `chargedCents` by hand (as `/add-item`'s D12).
 */
export const UpgradeRefusal = z.enum(["not_eligible", "card_failed", "action_required", "refused"]);
export type UpgradeRefusal = z.infer<typeof UpgradeRefusal>;

export const UpgradeResponse = Envelope.extend({
  upgraded: z.boolean(),
  reason: UpgradeRefusal.optional(),
  /** Plain words for the customer when not upgraded. */
  message: z.string().optional(),
  /** The new node's line and rental. */
  stripeSubscriptionItemId: z.string().min(1).optional(),
  rentalCode: z.string().min(1).optional(),
  /** Charged now on the card (the net on the target bill, when it is a charge). */
  chargedCents: z.number().int().nonnegative().optional(),
  /** Put on the customer's Stripe balance: proration credits beyond any charge, plus the waiting credit. */
  creditedCents: z.number().int().nonnegative().optional(),
  /** The waiting credit actually given (after the cap). */
  waitCreditCents: z.number().int().nonnegative().optional(),
  /** The new node's monthly price. */
  priceCents: z.number().int().nonnegative().optional(),
  /** The target bill's renewal. */
  currentPeriodEnd: Timestamp.optional(),
  /** Lines taken off (this call or an earlier try). */
  removed: z.array(z.string()).optional(),
  /** Lines a Stripe error left on their bill: call again with the same key. */
  pending: z.array(z.string()).optional(),
  /** A split (0.19.0+): every new node, in intent order (`customer.mtIntentId` first). */
  rentalCodes: z.array(z.string().min(1)).optional(),
  /**
   * A split: new nodes MT would not take. Each line came off (no proration); `chargedCents` is
   * that line's share of the charge, for the operator to refund by hand. The others stand.
   */
  refused: z.array(z.object({ mtIntentId: z.string().min(1), chargedCents: z.number().int().nonnegative() })).optional(),
});
export type UpgradeResponse = z.infer<typeof UpgradeResponse>;

// ───────────────────────────────────────────────────────────────────────────
// 2. payment-event  —  operator Coalition → MT
//    Normalized Stripe webhook relayed outbound. The Coalition does NOT 200-ack
//    Stripe until MT accepts this, so Stripe's retry is the durable queue.
//    Auth: per-provider key. `stripeEventId` is the idempotency key at MT.
// ───────────────────────────────────────────────────────────────────────────
const PaymentEventBase = Envelope.extend({
  providerSlug: ProviderSlug,
  /** Stripe Event id — MT dedupes on this (idempotent). */
  stripeEventId: z.string().min(1),
  occurredAt: Timestamp,
});

export const PaymentEvent = z.discriminatedUnion("type", [
  // First subscription on a (trialing) checkout — MT creates Rental + Payment and
  // enqueues a provision job. No money has moved yet if trialing.
  PaymentEventBase.extend({
    type: z.literal("subscription.created"),
    stripeSubscriptionId: z.string().min(1),
    /**
     * The subscription item (`si_…`) that bills this rental — the per-rental key once one
     * subscription carries several nodes (customer_subscription_plan.md). Absent from older
     * Coalitions; the hub then keys the rental on the subscription alone.
     */
    stripeSubscriptionItemId: z.string().min(1).optional(),
    stripeCustomerId: z.string().min(1),
    mtCustomerId: z.string().min(1),
    /** Echo of `CheckoutInitRequest.customer.mtIntentId` from the subscription metadata; absent from older Coalitions. */
    mtIntentId: z.string().min(1).optional(),
    email: z.string().email(),
    tier: TierKey,
    /**
     * The monthly price on the subscription's line. 0 is valid since Coalition 0.9.0: a 100 %
     * coupon is a $0 line (option H). Was `PriceCents` (positive), which made the Coalition
     * refuse its own relay of every $0 subscription (staging 2026-11-13, TESTFREE90).
     */
    priceCents: z.number().int().nonnegative(),
    currency: Currency,
    /** Set while in the free trial; absent once converted. */
    trialEndsAt: Timestamp.optional(),
    currentPeriodStart: Timestamp,
    currentPeriodEnd: Timestamp,
  }),
  // One more node added to an existing subscription (`/add-item`, phase 3). Same fields as
  // `subscription.created` so MT mints the rental the same way (D11); the item id is required.
  // No trial: `amountPaidCents` is what was charged now for the rest of the period.
  PaymentEventBase.extend({
    type: z.literal("subscription.item_added"),
    stripeSubscriptionId: z.string().min(1),
    stripeSubscriptionItemId: z.string().min(1),
    stripeCustomerId: z.string().min(1),
    mtCustomerId: z.string().min(1),
    mtIntentId: z.string().min(1),
    email: z.string().email(),
    tier: TierKey,
    priceCents: z.number().int().nonnegative(),
    amountPaidCents: z.number().int().nonnegative(),
    currency: Currency,
    currentPeriodStart: Timestamp,
    currentPeriodEnd: Timestamp,
  }),
  // Renewal (or first real charge at trial end) succeeded — MT extends the rental.
  PaymentEventBase.extend({
    type: z.literal("invoice.payment_succeeded"),
    stripeSubscriptionId: z.string().min(1),
    /** The invoice TOTAL — every node on the subscription together. */
    amountPaidCents: z.number().int().nonnegative(),
    currency: Currency,
    currentPeriodStart: Timestamp,
    currentPeriodEnd: Timestamp,
    /**
     * One entry per subscription-item line on the invoice: what each node was charged and
     * for which period (customer_subscription_plan.md phase 2). The hub credits each rental
     * by its item. Absent from older Coalitions; the hub then treats a one-rental
     * subscription's total as that rental's charge, as before.
     */
    lines: z
      .array(
        z.object({
          stripeSubscriptionItemId: z.string().min(1),
          amountCents: z.number().int(),
          periodStart: Timestamp,
          periodEnd: Timestamp,
        })
      )
      .optional(),
  }),
  PaymentEventBase.extend({
    type: z.literal("invoice.payment_failed"),
    stripeSubscriptionId: z.string().min(1),
  }),
  // Cancelled (customer, operator decline, or oversell loser). Always a cancel,
  // never a refund — no money moved during the trial.
  PaymentEventBase.extend({
    type: z.literal("subscription.cancelled"),
    stripeSubscriptionId: z.string().min(1),
  }),
  // A cancellation SCHEDULED (or un-scheduled) — Stripe's `cancel_at_period_end` /
  // `cancel_at`, the billing portal's default cancel. The subscription stays live and
  // `subscription.cancelled` still follows when the period ends; this only lets MT show
  // "cancels on <date>" in the meantime instead of a rental that reads un-cancelled for up
  // to a month (feedback_stripe_portal_cancel_period_end_dropped).
  PaymentEventBase.extend({
    type: z.literal("subscription.updated"),
    stripeSubscriptionId: z.string().min(1),
    /** True = a cancel is scheduled; false = it was revoked (the customer resumed). */
    cancelAtPeriodEnd: z.boolean(),
    /** When the cancel takes effect. Absent when `cancelAtPeriodEnd` is false. */
    cancelsAt: Timestamp.optional(),
  }),
  // Nodes' lines added to or removed from a subscription OUTSIDE the hub's own calls — the
  // operator editing the bill in their Stripe Dashboard, or the echo of the hub's `cancel_item`
  // (customer_subscription_plan.md phase 3b). Coalition 0.13.0+.
  //   removed: that rental stops renewing; it runs to `periodEnd` (what was paid for), then ends.
  //   added:   a line the hub did not create (no `mtIntentId` on it) — not a node; MT alerts the
  //            operator. Lines `/add-item` creates are left out: `subscription.item_added` covers them.
  PaymentEventBase.extend({
    type: z.literal("subscription.items_changed"),
    stripeSubscriptionId: z.string().min(1),
    removed: z.array(z.object({ stripeSubscriptionItemId: z.string().min(1), periodEnd: Timestamp.optional() })),
    added: z.array(z.object({ stripeSubscriptionItemId: z.string().min(1), amountCents: z.number().int().optional() })),
  }),
  // Operator-initiated refund/dispute reflected into MT's ledger (informational).
  PaymentEventBase.extend({
    type: z.literal("charge.refunded"),
    stripeSubscriptionId: z.string().optional(),
    stripeCustomerId: z.string().min(1),
    amountRefundedCents: z.number().int().nonnegative(),
  }),
]);
// Value + type share the name (zod pattern): use `PaymentEvent.parse(...)` for the
// schema and `Extract<PaymentEvent, { type: "..." }>` for a single variant.
export type PaymentEvent = z.infer<typeof PaymentEvent>;

/**
 * MT's 2xx answer to a relayed PaymentEvent. Until 2026-09-19 this contract lived only as a
 * prose comment on the hub route, and the Coalition read `res.ok` — so `{accepted:false}` was
 * indistinguishable from success (a renewal vanished, MT-0075) and `directive:"cancel"` was a
 * dead letter (operator #51). Both ends now share this shape.
 *
 *   accepted:true                      → MT processed it; ack Stripe.
 *   accepted:false, directive:"cancel" → terminal: MT will never take this subscription
 *                                        (no slot / unknown customer / not brokered to this
 *                                        operator). The Coalition cancels it at Stripe, THEN
 *                                        acks. Nothing was charged: it is still in trial.
 *   accepted:false, no directive       → MT declined; `reason` says whether that is benign.
 *
 * Non-2xx bodies (`{error}`) are transport failures and are not described here.
 */
export const PaymentRelayResponse = z.object({
  ok: z.literal(true),
  accepted: z.boolean(),
  /** On an accepted `subscription.created`: the rental code the hub minted. */
  rentalCode: z.string().min(1).optional(),
  directive: z.literal("cancel").optional(),
  reason: z.string().min(1).optional(),
});
export type PaymentRelayResponse = z.infer<typeof PaymentRelayResponse>;

// ───────────────────────────────────────────────────────────────────────────
// 3. job  —  MT → on-prem agent (claim response)
//    Provision/teardown instruction the agent PULLS. Carries NO hypervisor creds
//    (the agent injects its own local Proxmox token).
// ───────────────────────────────────────────────────────────────────────────
export const JobAction = z.enum(["provision", "delete", "reprovision", "move", "rename"]);
export type JobAction = z.infer<typeof JobAction>;

export const JobSlot = z.object({
  vmName: z.string().min(1),
  tier: TierKey,
  /** Proxmox node name on the operator side. */
  nodeName: z.string().min(1),
  ipAddress: z.string().min(1),
  lanIp: z.string().default(""),
  gateway: z.string().min(1),
  dns1: z.string().default("8.8.8.8"),
  dns2: z.string().default("1.1.1.1"),
  vlan: z.number().int().min(1).max(4094).nullable().default(null),
  apiPort: z.number().int().positive(),
  /** Proxmox bridge for this node's NIC (per-host fact; MT sends the slot's host bridge).
   *  null → the agent falls back to its global PROXMOX_NETWORK. */
  network: z.string().nullable().default(null),
  storagePool: z.string().nullable().default(null),
  vmId: z.number().int().positive().nullable().default(null),
  diskLimit: z.number().int().positive().nullable().default(null),
  cpuLimit: z.number().positive().nullable().default(null),
  networkLimit: z.number().int().positive().nullable().default(null),
  startupConfig: z.string().nullable().default(null), // e.g. "order=4,up=360"
  rateLimit: z.number().int().positive().nullable().default(null), // Mbps
  /** Descriptive Proxmox `tags` for this VM, e.g. "flux-hub;paid;cumulus".
   *
   *  NEVER branch on this field — it is MT's assertion arriving on a job, and the gates here
   *  exist to survive a compromised MT. `foundation` in this string does NOT substitute for the
   *  `fh-` VM-name prefix (see FOUNDATION_VM_PREFIX below): a marker for an UNSIGNED delete has
   *  to be bound to the target it authorizes, and a job field is bound to nothing.
   *
   *  The same tag read back FROM PROXMOX is the VM's own state and is a different question
   *  entirely — that one may gate. The rule in one line:
   *  **the job's `vmTags` never gates; the tag read back from Proxmox may.** */
  vmTags: z.string().nullable().default(null),
  /** Descriptive Proxmox `description` (the Notes panel): a `# flux-hub` header block, optionally
   *  followed by a `--- signed ---` delimiter and a verbatim signed record.
   *  The same no-gating rule as `vmTags` applies — see above. */
  vmDescription: z.string().nullable().default(null),
});
export type JobSlot = z.infer<typeof JobSlot>;

// ── Owner authorization (Phase C) ────────────────────────────────────────────
//
// Destructive/relocating actions carry the node owner's explicit consent as a
// Flux-wallet (secp256k1) signature the OPERATOR verifies against a self-pinned
// owner address — so even a fully compromised MT can't move or delete a node it
// merely relays the job for. Provision (a paid, customer-initiated create) is not
// privileged; delete / reprovision / move are.

const PRIVILEGED_ACTIONS = new Set<JobAction>(["delete", "reprovision", "move"]);

/** True for actions that require an owner-authorization signature to execute. */
export function isPrivilegedAction(action: JobAction): boolean {
  return PRIVILEGED_ACTIONS.has(action);
}

/**
 * VM-name prefix marking a node Flux Hub may DELETE without an owner signature.
 *
 * The one exemption to `isPrivilegedAction`, which is why it lives beside it. An eviction — a
 * customer buying a slot a free Foundation node occupies — is machine-initiated, so there is no
 * human to produce a signature, and no retry ever resolves that.
 *
 * The marking is the VM's own NAME rather than a flag on the job, because a flag is written by MT
 * and this gate exists to survive a compromised MT relaying jobs. A name is the identity of the
 * object on the hypervisor and is the same string `arcane-mage --vm-name` acts on, so a delete
 * permitted by this rule can destroy nothing except a VM actually named `fh-*`.
 *
 * 🔗 **This constant is why it is in `protocol` and not in either app.** MT decorates outbound
 * names with it and the agent gates on it, in two separate repos; if the two strings ever drifted,
 * MT would create VMs the agent refuses to delete and every eviction would fail exactly as it does
 * today. Operators may override the agent side via `FOUNDATION_VM_PREFIX` (empty disables the
 * exemption), but the DEFAULT must be this value.
 *
 * Lowercase, and compared case-insensitively: `vmName` becomes the guest hostname, and hostnames
 * are lowercased by convention — an agent asking Proxmox for `FH-x` when the VM is `fh-x` finds
 * nothing and reports the node missing.
 */
export const FOUNDATION_VM_PREFIX = "fh-";

/** The owner-signed fields that bind an authorization to one action on one node. */
export const OwnerAuthClaim = z.object({
  action: JobAction,
  providerSlug: ProviderSlug,
  vmName: z.string().min(1),
  nodeName: z.string().min(1),
  /** Single-use token; the operator rejects a repeated nonce (replay guard). */
  nonce: z.string().min(1),
  /** The operator refuses the authorization at/after this instant. */
  expiresAt: Timestamp,
});
export type OwnerAuthClaim = z.infer<typeof OwnerAuthClaim>;

/** A signed owner authorization: the bound claim + the Flux `signmessage` signature. */
export const OwnerAuth = OwnerAuthClaim.extend({
  /** 65-byte compact recoverable Flux `signmessage` signature over `ownerAuthMessage`, base64. */
  signature: z.string().min(1),
});
export type OwnerAuth = z.infer<typeof OwnerAuth>;

/**
 * The exact, human-readable string the owner signs in their wallet. Deterministic
 * so the owner signer and the operator verifier derive identical bytes;
 * readable so the owner can review the action in-wallet before signing.
 */
export function ownerAuthMessage(c: OwnerAuthClaim): string {
  return [
    "Flux Hub owner authorization",
    `action: ${c.action}`,
    `provider: ${c.providerSlug}`,
    `vm: ${c.vmName}@${c.nodeName}`,
    `nonce: ${c.nonce}`,
    `expires: ${c.expiresAt}`,
  ].join("\n");
}

export const Job = Envelope.extend({
  jobId: z.string().min(1),
  providerSlug: ProviderSlug,
  action: JobAction,
  /** Atomic lease: agent must report a result before this, else MT reclaims the job. */
  leaseExpiresAt: Timestamp,
  slot: JobSlot,
  /**
   * Customer Flux node identity — a secret, delivered over TLS to the authenticated
   * agent (same secret class a host receives today). Absent for delete jobs.
   */
  nodeConfig: z
    .object({
      // No control chars (newlines/CR/etc.): these values are written into the
      // provision YAML, so a newline would let a crafted value inject sibling keys.
      // Defense in depth — MT validates format at ingestion; the agent refuses
      // anything malformed at its own trust boundary too.
      fluxId: NoCtrl.min(1),
      fluxIdentityKey: NoCtrl.min(1),
      collateralTxid: NoCtrl.min(1),
      collateralVout: z.number().int().nonnegative(),
      // Optional customer node-level alerts (passed through to the node's config).
      discordUserId: NoCtrl.nullable().default(null),
      discordWebhook: NoCtrl.nullable().default(null),
      telegramBotToken: NoCtrl.nullable().default(null),
      telegramChatId: NoCtrl.nullable().default(null),
    })
    .optional(),
  /**
   * Owner (Flux-wallet) authorization. REQUIRED for privileged actions
   * (delete / reprovision / move) — the agent refuses to execute them without a
   * valid signature. MT only relays this; it cannot forge it. See `OwnerAuth`.
   */
  ownerAuth: OwnerAuth.optional(),
  /**
   * `rename` only: the existing VM being adopted and the name it has now. The new name is
   * `slot.vmName`. The agent renames only when BOTH match the slot's `existingVm` in its own
   * inventory.json — MT asking is not enough (fence 3: only VMs the operator declared).
   */
  rename: z
    .object({
      vmid: z.number().int().positive(),
      from: z.string().min(1),
    })
    .optional(),
});
export type Job = z.infer<typeof Job>;

// ───────────────────────────────────────────────────────────────────────────
// 4. result  —  agent → MT
// ───────────────────────────────────────────────────────────────────────────
/**
 * How a failed job should be treated by MT's retry queue.
 *
 * - `transient` — the run failed before touching anything, for a reason that may
 *   well be gone on the next attempt (cluster lost quorum, node offline, Proxmox
 *   API unreachable). Safe to retry automatically.
 * - `permanent` — retrying cannot help (VM name already taken, unusable config).
 * - `unknown`   — genuinely undetermined. Never auto-retried.
 *
 * `unknown` is also what MT infers when the field is absent, so an agent built
 * before this field existed keeps today's behaviour exactly.
 */
export const FailureClass = z.enum(["transient", "permanent", "unknown"]);
export type FailureClass = z.infer<typeof FailureClass>;

export const JobResult = Envelope.extend({
  jobId: z.string().min(1),
  status: z.enum(["success", "failed"]),
  message: z.string().optional(),
  /** Proxmox VMID actually assigned (for traceability). */
  vmId: z.number().int().positive().optional(),
  /**
   * Structured failure cause, set by the agent at the point where the real cause
   * is still in scope. Free-text `message` is NOT a reliable substitute — see
   * MT-0010, where the stored output held only pydantic warnings and the actual
   * Proxmox 595 never left the agent's docker logs.
   *
   * OPTIONAL ON PURPOSE, and `SCHEMA_VERSION` deliberately does NOT change:
   * the Envelope pins `schemaVersion` with `z.literal()`, so a bump would be a
   * flag day that 400s every deployed agent the moment MT redeploys. Zod strips
   * unknown keys by default, so both mixed-version directions stay safe —
   * a new agent talking to an old MT has the field dropped, and an old agent
   * talking to a new MT simply omits it and is treated as `unknown`.
   */
  failureClass: FailureClass.optional(),
});
export type JobResult = z.infer<typeof JobResult>;

// ───────────────────────────────────────────────────────────────────────────
// 5. listing  —  agent → MT  (desired-state re-assert, on heartbeat + on change)
//    The operator's SELLING intent: price, and how much of the tier to offer. MT
//    enforces priceCents >= floor and retains last-known-good if a re-assert is
//    missed (never resets to zero).
//
//    How much hardware EXISTS is not declared here — it comes from the inventory
//    assert below, which is the source of truth for hosts and slots. MT derives
//    capacity and in-service node counts from those Slot rows, so the listing only
//    says what the operator is willing to sell, not what they own.
// ───────────────────────────────────────────────────────────────────────────
export const ListingTier = z.object({
  tier: TierKey,
  /** Operator's declared price (>= platform floor). MT materializes/mirrors this. */
  priceCents: PriceCents,
  /**
   * How many slots of this tier to offer for sale. A deliberate throttle, not a
   * capacity claim — MT clamps it to the live count of `available` Slot rows, so an
   * operator can offer fewer than they have but never more.
   */
  availableSlots: z.number().int().nonnegative(),
});
export type ListingTier = z.infer<typeof ListingTier>;

export const ListingAssert = Envelope.extend({
  providerSlug: ProviderSlug,
  assertedAt: Timestamp,
  tiers: z.array(ListingTier).min(1),
});
export type ListingAssert = z.infer<typeof ListingAssert>;

// ───────────────────────────────────────────────────────────────────────────
//    inventory-assert  —  operator agent → MT
//    The operator DECLARES its agent-managed hosts + slots (the physical facts
//    only the operator knows) so MT materializes the ProxmoxHost/Slot rows from
//    the operator side, instead of an admin hand-inserting them. Provider-scoped
//    by the agent signature; upsert-only (MT never hard-deletes rented slots).
// ───────────────────────────────────────────────────────────────────────────
/** An existing node VM on a slot (see `InventorySlot.existingVm`). */
export const ExistingVm = z.object({
  vmid: z.number().int().positive(),
  /** The VM's Proxmox name when it was marked — the rename's `from`. */
  name: z.string().min(1),
  /** The node's collateral outpoint, when the scan could read it from FluxOS. */
  collateral: z
    .object({
      txid: z.string().regex(/^[0-9a-f]{64}$/i),
      vout: z.number().int().nonnegative(),
    })
    .optional(),
});
export type ExistingVm = z.infer<typeof ExistingVm>;

/** One agent-managed slot the operator offers (maps to a Slot row). */
export const InventorySlot = z.object({
  tier: TierKey,
  vmName: z.string().min(1),
  ipAddress: z.string().min(1),
  lanIp: z.string().default(""),
  gateway: z.string().min(1),
  dns1: z.string().default("8.8.8.8"),
  dns2: z.string().default("1.1.1.1"),
  apiPort: z.number().int().positive(),
  vlan: z.number().int().min(1).max(4094).optional(),
  rateLimit: z.number().int().positive().optional(),
  /** Proxmox bridge for THIS slot's NIC; null/absent → the host's default network.
   *  Per-slot (like storagePool) so one machine can host slots on multiple bridges. */
  network: z.string().min(1).optional(),
  storagePool: z.string().min(1).optional(),
  vmId: z.number().int().positive().optional(),
  startupConfig: z.string().min(1).optional(),
  diskLimit: z.number().int().positive().optional(),
  cpuLimit: z.number().positive().optional(),
  networkLimit: z.number().int().positive().optional(),
  /** Operator price for this slot's tier (>= platform floor); null = floor. */
  priceCents: PriceCents.optional(),
  /**
   * A Flux node VM that ALREADY runs on this slot, found by the toolkit's Proxmox scan and
   * marked by the operator. The hub holds such a slot out of every sale/grant/idle-fill until
   * the operator clicks Adopt, which renames the VM to `vmName` (a `rename` job) and makes it
   * the operator's own free rental. Nothing is provisioned.
   *
   * The agent refuses provision/reprovision/move onto this slot while `vmid` is still on the
   * host, so an old hub can never build over the running node. Must stay in this schema: the
   * agent strips unknown inventory fields.
   */
  existingVm: ExistingVm.optional(),
});
export type InventorySlot = z.infer<typeof InventorySlot>;

export const VmMemoryMb = z
  .object({
    cumulus: z.number().int().positive().optional(),
    nimbus: z.number().int().positive().optional(),
    stratus: z.number().int().positive().optional(),
  })
  .strict();
export type VmMemoryMb = z.infer<typeof VmMemoryMb>;

/** Outcome of the agent's most recent FluxLive ISO refresh on one host (`InventoryHost.isoRefresh`). */
export const IsoRefreshStatus = z.object({
  ok: z.boolean(),
  /** When that refresh finished. */
  at: Timestamp,
  /** Failed refreshes IN A ROW on this host; 0 once one succeeds. */
  failures: z.number().int().nonnegative(),
  /** The failure, trimmed (absent when `ok`). */
  error: z.string().max(500).optional(),
  /** The ISO the host now holds (only when `ok`). */
  iso: z.string().min(1).optional(),
});
export type IsoRefreshStatus = z.infer<typeof IsoRefreshStatus>;

/** One agent-managed Proxmox host + the slots it carries (maps to a ProxmoxHost row). */
export const InventoryHost = z.object({
  /** Globally-unique host label (ProxmoxHost.name). */
  name: z.string().min(1),
  /** Proxmox node name the agent provisions on. */
  nodeName: z.string().min(1),
  /** Reference API URL (agent injects its own creds; MT never calls it for agent hosts). */
  apiUrl: z.string().min(1).optional(),
  /** Proxmox bridge the node NICs attach to on this host (e.g. vmbr0 / vmbr184). */
  network: z.string().min(1).optional(),
  storageImages: z.string().min(1).optional(),
  storageIso: z.string().min(1).optional(),
  /**
   * Per-tier VM RAM (MB) for NEW VMs on this host, overriding arcane-mage's tier default
   * (8192 / 32768 / 65536). Opt-in: omitted = the default. For hosts that would otherwise
   * overcommit RAM and swap — a guest sees ~3 % less than it is given, so cumulus 7680
   * (reports 7.3, gate 7) and nimbus 32000 (~30.25, gate 30) pass FluxOS's benchmark.
   * Read by the agent from its own inventory at provision time; a running VM keeps its size.
   */
  vmMemoryMb: VmMemoryMb.optional(),
  /**
   * The agent's last FluxLive ISO refresh on this host (protocol 0.6.25). Until this field, a
   * failed refresh was one log line in the agent: the hub never saw it, which is how a missing
   * `ca-certificates` left every refresh failing with nobody told. The hub alerts on
   * `failures` in a row; the count lives HERE so it survives a hub redeploy without a sweep.
   *
   * OPTIONAL and `SCHEMA_VERSION` deliberately does NOT change (see `JobResult.failureClass`):
   * an older agent omits it, an older hub strips it. Absent also means "no refresh has run on
   * this host since the agent started" — an offline host is skipped and keeps its last value.
   */
  isoRefresh: IsoRefreshStatus.optional(),
  slots: z.array(InventorySlot),
});
export type InventoryHost = z.infer<typeof InventoryHost>;

export const InventoryAssert = Envelope.extend({
  providerSlug: ProviderSlug,
  assertedAt: Timestamp,
  hosts: z.array(InventoryHost),
});
export type InventoryAssert = z.infer<typeof InventoryAssert>;

// ───────────────────────────────────────────────────────────────────────────
//    owner-authorization courier  —  agent ⇄ operator Coalition console
//    The agent fetches the provider's pending privileged actions from MT and
//    PUSHES them to the coalition console (so the operator can sign them); the
//    coalition returns the operator-signed authorizations for the agent to relay
//    to MT. Keeps the key-holding agent outbound-only; the coalition holds no keys.
// ───────────────────────────────────────────────────────────────────────────
/** A privileged action awaiting the owner's signature (mirrors GET /api/agent/pending-auth). */
export const PendingAuthItem = z.object({
  slotId: z.string().min(1),
  action: JobAction,
  providerSlug: ProviderSlug,
  vmName: z.string().min(1),
  nodeName: z.string().min(1),
  rentalCode: z.string().nullable(),
  /**
   * WHICH shape of the action this is, when the action alone is ambiguous.
   *
   * `delete` has three meanings and the console badged all of them identically red: the end of
   * a cancelled rental, a move's source teardown, and — since prudent-bouncing-knuth — a
   * REJECT, where the VM is destroyed but the rental survives and the customer re-enters their
   * configuration onto the same slot. An operator asked to sign a bare "delete" for that has
   * been told the opposite of what is about to happen.
   *
   * Optional, so an older hub that does not send it still validates; the console falls back to
   * badging on `action`.
   */
  kind: z.enum(["cancel_delete", "move_delete", "reprovision", "reject_delete"]).optional(),
});
export type PendingAuthItem = z.infer<typeof PendingAuthItem>;

/**
 * Agent → coalition: the current pending list to present for signing.
 *
 * `priceChanges` (protocol 0.6.41, Coalition 0.10.0): coupon after-period price changes
 * awaiting the operator's signature (`price-change.ts`). Optional both ways: an older agent
 * sends none, an older Coalition strips them.
 */
export const PendingAuthPush = z.object({
  items: z.array(PendingAuthItem),
  priceChanges: z.array(PriceChangeClaim).optional(),
});
export type PendingAuthPush = z.infer<typeof PendingAuthPush>;

/** One operator-signed authorization, bound to the slot it authorizes. */
export const SignedAuthorization = z.object({ slotId: z.string().min(1), ownerAuth: OwnerAuth });
export type SignedAuthorization = z.infer<typeof SignedAuthorization>;

/** Coalition → agent: the signed authorizations (and price changes) queued since the last poll. */
export const AuthorizationList = z.object({
  items: z.array(SignedAuthorization),
  priceChanges: z.array(SignedPriceChange).optional(),
});
export type AuthorizationList = z.infer<typeof AuthorizationList>;

/**
 * One slot's live state for the operator console dashboard (CV2). The agent reads
 * it from MT (GET /api/agent/state) and PUSHES the snapshot to the coalition, which
 * renders it. Read-only operational state; no secrets.
 */
export const NodeStateItem = z.object({
  nodeName: z.string().min(1),
  vmName: z.string().min(1),
  tier: TierKey,
  /** Slot lifecycle status (available/active/maintenance/pending_delete/…). */
  status: z.string().min(1),
  /** Present when the slot is rented (the customer's rental code); null when free. */
  rentalCode: z.string().nullable(),
  /** Public IP:port surface, informational. */
  ipAddress: z.string().nullable().default(null),
  apiPort: z.number().int().positive().nullable().default(null),
});
export type NodeStateItem = z.infer<typeof NodeStateItem>;

/** MT → agent response AND agent → coalition push: the provider's slot state snapshot. */
export const NodeStateList = z.object({ items: z.array(NodeStateItem) });
export type NodeStateList = z.infer<typeof NodeStateList>;

// ───────────────────────────────────────────────────────────────────────────
// 6. stats  —  published by the Coalition's external collector; MT PULLS it.
//    Hairpin-proof (polled from outside the operator LAN). No secrets.
// ───────────────────────────────────────────────────────────────────────────
export const StatsTier = z.object({
  tier: TierKey,
  meanEpsPerCore: z.number().nullable().default(null),
  meanDdwrite: z.number().nullable().default(null),
  uptimePct: z.number().min(0).max(100).nullable().default(null),
  nodeCount: z.number().int().nonnegative().default(0),
  pnrEligiblePct: z.number().min(0).max(100).nullable().default(null),
  arcaneOsPct: z.number().min(0).max(100).nullable().default(null),
  responseTimeHours: z.number().nonnegative().nullable().default(null),
});
export type StatsTier = z.infer<typeof StatsTier>;

/** Slot lifecycle status MT tracks for a provisioned-but-not-yet-active node. */
export const SlotLifecycleStatus = z.enum(["bootstrap", "benchmark", "awaiting_start", "active"]);
export type SlotLifecycleStatus = z.infer<typeof SlotLifecycleStatus>;

// A live node the Coalition's collector should poll (public host:apiPort). MT is
// the authoritative source (it knows the provider's slots); the Coalition fetches
// this list via GET /api/agent/nodes, then polls each node's Flux API externally.
// `status`/`collateralTxid`/`collateralVout` carry the fields the Coalition's collateral
// lifecycle collector needs to measure + key its LifecycleNodeStatus reports by `vmName`.
// They are present for EVERY status including `active` — an active node still has to be
// checked for a lapsed registration (MT's relist reaper), and stripping its collateral
// txid is what previously made that impossible. Still optional: a slot with no active
// rental has no NodeConfig to read them from.
export const AgentNode = z.object({
  vmName: z.string().min(1),
  tier: TierKey,
  host: z.string().min(1),
  apiPort: z.number().int().positive(),
  status: SlotLifecycleStatus.optional(),
  collateralTxid: z.string().min(1).optional(),
  collateralVout: z.number().int().nonnegative().optional(),
});
export type AgentNode = z.infer<typeof AgentNode>;

// ───────────────────────────────────────────────────────────────────────────
// 8. lifecycle  —  operator Coalition → MT  (agent-managed collateral guard)
//    The Coalition polls each non-active node's benchmark endpoint + the public
//    Flux blockchain API (collateral confirmations, deterministic-list membership)
//    and reports the raw measurements here; MT alone decides Slot transitions and
//    fires customer notifications, mirroring apps/provisioner/index.js's
//    checkBenchmarks() but for agent-managed slots. Coalition makes no decisions —
//    same relay-raw-facts pattern as PaymentEvent. Auth: per-provider agent key.
// ───────────────────────────────────────────────────────────────────────────
export const LifecycleNodeStatus = z.object({
  vmName: z.string().min(1),
  /** Node self-reported a supported tier via its benchmark API this poll. */
  benchmarkPassed: z.boolean(),
  /** Collateral UTXO confirmations (getblockcount - tx.height + 1); null = unreadable (fail-closed upstream). */
  collateralConfs: z.number().int().nonnegative().nullable(),
  /**
   * Is the collateral on the Flux deterministic node list, AT the endpoint MT assigned
   * this slot?
   *
   * true  — listed and serving where we expect
   * false — genuinely absent from the list
   * null  — UNREADABLE (Flux API error), or listed at some OTHER endpoint (a move in
   *         flight).
   *
   * WIDENED to nullable for the relist reaper (lib/listing-lapse.ts), which demotes a
   * lapsed ACTIVE node off `false` — so "we could not measure" has to be sayable and
   * distinct, or one bad Flux API response demotes a whole healthy fleet. The forward
   * lifecycle guard treats null exactly as it treats false (hold), which is what it
   * already did before this widened.
   *
   * `SCHEMA_VERSION` deliberately does NOT change, same reasoning as `failureClass`
   * above. Widening is safe in the old-agent direction (a boolean still parses). The
   * NEW-agent-to-OLD-MT direction is not: an old MT 400s a `null`. That is a DEPLOY
   * ORDER constraint, not a protocol one — ship MT before publishing the agent image.
   * The blast radius if it is got wrong is one lifecycle report rejected and retried
   * next tick, and only in the case where the Flux API was already unreadable.
   */
  onDeterministicList: z.boolean().nullable(),
  /**
   * Lifecycle GATES (hub `project_slot_lifecycle_syncing_state`, 2026-09-19). All optional
   * and all read from ONE public `GET host:apiPort/flux/info` per node, so an old hub
   * strips them (this object is not `.strict()`) and an old Coalition simply never sends
   * them — the hub shows the gate as "unknown". No `SCHEMA_VERSION` bump.
   *
   * `apiReachable`  — the node's API port answered. false = still installing/downloading
   *                   (the bootstrap image only opens the port once FluxOS is up).
   * `benchStatus`   — raw `benchmark.bench.status` word: `running` | tier | `failed`.
   *                   `benchmarkPassed` is derived from it; the raw word is what tells a
   *                   mid-run bench from a failing one.
   * `nodeStatus`    — raw `node.status.status` from getfluxnodestatus: `expired` →
   *                   `STARTED` → `CONFIRMED`. The Started gate.
   * `scanHeight` / `chainHeight` — FluxOS explorer scan vs daemon tip. NOT a gate (a node
   *                   CONFIRMS long before the scan catches up); a progress readout only.
   * All null when the API is unreachable.
   */
  apiReachable: z.boolean().optional(),
  benchStatus: z.string().nullable().optional(),
  nodeStatus: z.string().nullable().optional(),
  scanHeight: z.number().int().nonnegative().nullable().optional(),
  chainHeight: z.number().int().nonnegative().nullable().optional(),
});
export type LifecycleNodeStatus = z.infer<typeof LifecycleNodeStatus>;

export const LifecycleReport = Envelope.extend({
  providerSlug: ProviderSlug,
  reportedAt: Timestamp,
  nodes: z.array(LifecycleNodeStatus),
});
export type LifecycleReport = z.infer<typeof LifecycleReport>;

/**
 * One node's raw `getbenchmarks` reading from the Coalition's stats pass — the sample that
 * used to be averaged into `StatsTier` and thrown away (protocol/TELEMETRY.md, Decision 2).
 *
 * RAW, NOT DERIVED: `epsPerCore`/`thresholdPass` are hub derivations (the tier thresholds
 * live in the hub), so the Coalition ships exactly what the node said, field for field as
 * the hub's own `collect` reads them. Every measurement is optional because an unreachable
 * node has none; `reachable` is the only fact always present.
 */
export const NodeSample = z.object({
  vmName: z.string().min(1),
  /** The Coalition reached the node's benchmark API this pass. */
  reachable: z.boolean(),
  /** `data.status` — the node's own tier-pass string. */
  status: z.string().min(1).optional(),
  /** `data.eps_multithread ?? data.eps`. */
  epsMultithread: z.number().optional(),
  cores: z.number().int().positive().optional(),
  /** `data.ddwrite`, MB/s. */
  ddwrite: z.number().optional(),
  /** `data.time` — unix seconds of the node's last benchmark run. */
  benchmarkTime: z.number().int().optional(),
  /** Mbit/s. */
  downloadSpeed: z.number().optional(),
  /** Mbit/s. */
  uploadSpeed: z.number().optional(),
  /** ms. */
  ping: z.number().optional(),
});
export type NodeSample = z.infer<typeof NodeSample>;

export const StatsSnapshot = Envelope.extend({
  providerSlug: ProviderSlug,
  collectedAt: Timestamp,
  windowDays: z.number().int().positive().default(90),
  tiers: z.array(StatsTier),
  /**
   * Per-node samples behind `tiers[]`. OPTIONAL and `SCHEMA_VERSION` deliberately does NOT
   * change (same reasoning as `failureClass`): a pre-Phase-7 Coalition omits it and the hub
   * keeps polling that provider's nodes itself; an old hub strips it as an unknown key.
   * `reachable` here is operator-asserted and feeds a public uptime number, so the hub keeps
   * an independent audit sample — see TELEMETRY.md.
   */
  nodes: z.array(NodeSample).optional(),
});
export type StatsSnapshot = z.infer<typeof StatsSnapshot>;

// ───────────────────────────────────────────────────────────────────────────
// 7. manage  —  MT → operator Coalition  (customer self-service)
//    Open the operator-account billing portal, or cancel a subscription.
//    Auth: MT-issued key.
// ───────────────────────────────────────────────────────────────────────────
export const ManageRequest = Envelope.extend({
  providerSlug: ProviderSlug,
  /**
   * `cancel_at_period_end` (Coalition 0.9.0+): stop at the end of the current period, no
   * charge after it — how the hub ends a coupon that says "then: end the rental". An older
   * Coalition rejects it as invalid; the hub checks the Coalition version first.
   */
  /**
   * `cancel_item` (Coalition 0.13.0+, customer_subscription_plan.md phase 3b): end ONE node on a
   * shared bill — its subscription item is removed, no proration (D3). When it is the bill's only
   * node the whole subscription is cancelled instead (Stripe refuses to remove the last item);
   * `ManageResponse.subscriptionCancelled` says which happened.
   */
  /**
   * `balance` (Coalition 0.18.1, upgrade_subscription_plan.md "Credit left after a cancel"):
   * read-only — the bill's customer's Stripe credit, so the hub's cancel confirm can say it
   * stays on the account. Changes nothing.
   */
  action: z.enum(["open_portal", "cancel", "cancel_at_period_end", "cancel_item", "balance"]),
  stripeSubscriptionId: z.string().min(1),
  /** The node's line (`si_…`). Required for `cancel_item`. */
  stripeSubscriptionItemId: z.string().regex(/^si_[A-Za-z0-9]+$/).optional(),
  /** Where the billing portal returns the customer (for open_portal). */
  returnUrl: z.string().url().optional(),
}).refine((r) => r.action !== "cancel_item" || !!r.stripeSubscriptionItemId, {
  message: "cancel_item needs stripeSubscriptionItemId",
  path: ["stripeSubscriptionItemId"],
});
export type ManageRequest = z.infer<typeof ManageRequest>;

export const ManageResponse = Envelope.extend({
  /** Present for open_portal; absent for a completed cancel. */
  portalUrl: z.string().url().optional(),
  ok: z.boolean(),
  /** `cancel_item` only: true when the node was the bill's last, so the subscription was cancelled. */
  subscriptionCancelled: z.boolean().optional(),
  /** `balance` only: the customer's unused credit in cents (Stripe's negative balance, as a positive number; 0 when none). */
  creditCents: z.number().int().nonnegative().optional(),
});
export type ManageResponse = z.infer<typeof ManageResponse>;

// ───────────────────────────────────────────────────────────────────────────
// 7. health  —  agent → MT  (periodic per-node VM liveness from local Proxmox)
//    The agent can see its own hypervisor; MT cannot (operator hosts live outside
//    MT's cluster API). So the operator reports each owned VM's running state and
//    MT raises node_down from it — plus a staleness check when the agent goes
//    silent. Auth: per-provider agent key (provider-scoped).
// ───────────────────────────────────────────────────────────────────────────
export const NodeHealth = z.object({
  vmName: z.string().min(1),
  running: z.boolean(),
  /** Raw Proxmox status (running|stopped|paused|…) or "missing" if not found. */
  status: z.string().min(1),
  /**
   * Bytes the VM has received since it started — Proxmox's own `netin` counter, from the same
   * qemu listing that gives `status`. A running total, not a rate: the hub divides the change
   * between two reports by the time between them, so the agent keeps no state. It resets when
   * the VM restarts. Absent from agents before 0.11.67, and for a VM that is not running.
   */
  netIn: z.number().int().nonnegative().optional(),
});
export type NodeHealth = z.infer<typeof NodeHealth>;

export const HealthReport = Envelope.extend({
  providerSlug: ProviderSlug,
  reportedAt: Timestamp,
  nodes: z.array(NodeHealth),
});
export type HealthReport = z.infer<typeof HealthReport>;

// ───────────────────────────────────────────────────────────────────────────
// 9. events  —  operator Coalition → MT  (edge-triggered hints)
//    The Coalition already measures every node every couple of minutes and sees a
//    transition (expired, stopped passing, went dark, came back) long before the hub's
//    periodic sweep does. It reports the TRANSITION here. Events are hints, never facts:
//    the hub's only response is to schedule its own verification and record the verdict.
//    Nothing broadcasts, demotes or emails on an event alone. Best-effort delivery — a
//    failed POST is logged and dropped; the hub sweep remains authoritative.
//    Auth: per-provider agent key or the Coalition signing identity (like /lifecycle).
//    See protocol/TELEMETRY.md, Decision 3.
// ───────────────────────────────────────────────────────────────────────────
export const AgentEventKind = z.enum([
  /** `onDeterministicList` true → false between two lifecycle passes. */
  "node_expired",
  /** false → true on the det-list, or unreachable → reachable. */
  "node_recovered",
  /** `benchmarkPassed` true → false. */
  "benchmark_failed",
  /** `reachable` true → false between two stats passes. */
  "node_unreachable",
]);
export type AgentEventKind = z.infer<typeof AgentEventKind>;

export const AgentEvent = z.object({
  kind: AgentEventKind,
  vmName: z.string().min(1),
  observedAt: Timestamp,
  /** One line of operator-side context; the hub displays it and never parses it. */
  detail: NoCtrl.pipe(z.string().max(200)).optional(),
});
export type AgentEvent = z.infer<typeof AgentEvent>;

export const EventReport = Envelope.extend({
  providerSlug: ProviderSlug,
  reportedAt: Timestamp,
  events: z.array(AgentEvent).min(1).max(200),
});
export type EventReport = z.infer<typeof EventReport>;
