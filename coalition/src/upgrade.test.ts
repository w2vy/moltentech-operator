/**
 * `/upgrade` (upgrade_subscription_plan.md phase 2): nodes waiting for a collateral become one
 * bigger node with the same operator. The target bill gets the new line and loses its picked lines
 * in one prorated update; the other bills lose theirs (credits only); the half waiting credit goes
 * on the customer's balance once.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { handleUpgrade, MD_UPGRADE } from "./upgrade.js";
import { normalizeEvent, UPGRADED_TO } from "./payments.js";
import type { StripeEvent, StripeLike } from "./stripe.js";

const SLUG = "moltentech-test1";
const cfg = { providerSlug: SLUG, tierPrices: { cumulus: 800, nimbus: 2500 }, trialDays: 1, mtBaseUrl: "https://mt.test" } as any;
const RENEWAL = 1_800_000_000;

const req = (over: Record<string, unknown> = {}) =>
  ({
    schemaVersion: 2,
    providerSlug: SLUG,
    tier: "nimbus",
    targetSubscriptionId: "sub_main",
    customer: { mtCustomerId: "cust_1", email: "c@example.com", mtIntentId: "ci_up", stripeCustomerId: "cus_1" },
    remove: [
      { rentalCode: "MT-0101", stripeSubscriptionId: "sub_main", stripeSubscriptionItemId: "si_a" },
      { rentalCode: "MT-0102", stripeSubscriptionId: "sub_two", stripeSubscriptionItemId: "si_b" },
    ],
    waitCreditCents: 300,
    idempotencyKey: "up1",
    ...over,
  }) as any;

type Opts = {
  subs?: Record<string, Record<string, unknown>>;
  items?: Record<string, Record<string, any>[]>;
  updateError?: (id: string) => unknown;
  probeError?: unknown;
  balance?: Record<string, any>[];
  relay?: { delivered: boolean; accepted: boolean; rentalCode?: string; reason?: string };
  refuseIntent?: string;
};

function fake(opts: Opts = {}) {
  const calls = {
    updated: [] as [string, any, any][],
    cancelled: [] as [string, any][],
    credits: [] as [string, any, any][],
    deleted: [] as [string, any][],
    stamped: [] as [string, any][],
    relayed: [] as any[],
  };
  const subs: Record<string, Record<string, any>> = {
    sub_main: { id: "sub_main", customer: "cus_1", status: "active", metadata: { mtCustomerId: "cust_1" }, current_period_end: RENEWAL },
    sub_two: { id: "sub_two", customer: "cus_1", status: "active", metadata: { mtCustomerId: "cust_1" } },
    ...(opts.subs ?? {}),
  };
  const items: Record<string, Record<string, any>[]> = opts.items ?? {
    sub_main: [
      { id: "si_a", price: { unit_amount: 800 }, metadata: { rentalCode: "MT-0101" } },
      { id: "si_keep", price: { unit_amount: 800 }, metadata: { rentalCode: "MT-0100" } },
    ],
    sub_two: [
      { id: "si_b", price: { unit_amount: 800 }, metadata: { rentalCode: "MT-0102" } },
      { id: "si_c", price: { unit_amount: 800 }, metadata: { rentalCode: "MT-0103" } },
    ],
  };
  const latest: Record<string, Record<string, any>> = {};
  const stripe = {
    subscriptions: {
      retrieve: async (id: string) => ({ ...subs[id], latest_invoice: latest[id] ?? null }),
      update: async (id: string, args: Record<string, any>, o: any) => {
        const err = opts.updateError?.(id);
        if (err) throw err;
        calls.updated.push([id, args, o]);
        if (Array.isArray(args.items)) {
          const gone = new Set(args.items.filter((i: any) => i.deleted).map((i: any) => i.id));
          items[id] = (items[id] ?? []).filter((i) => !gone.has(i.id));
          args.items
            .filter((i: any) => !i.deleted)
            .forEach((i: any, n: number) => {
              items[id]!.push({ id: n === 0 ? "si_new" : `si_new${n + 1}`, price: { unit_amount: i.price_data.unit_amount }, metadata: { ...i.metadata }, current_period_end: RENEWAL });
            });
          latest[id] = { total: id === "sub_main" ? 1200 : -500, amount_paid: id === "sub_main" ? 1200 : 0 };
        }
      },
      cancel: async (id: string, args: any) => {
        calls.cancelled.push([id, args]);
        subs[id] = { ...subs[id], status: "canceled" };
        latest[id] = { total: -650, amount_paid: 0 };
      },
    },
    subscriptionItems: {
      list: async (a: { subscription: string }) => ({ data: items[a.subscription] ?? [] }),
      del: async (id: string, a: any) => void calls.deleted.push([id, a]),
      update: async (id: string, a: any) => void calls.stamped.push([id, a]),
    },
    prices: {
      list: async () => ({ data: [{ id: "price_n", product: "prod_nimbus" }] }),
      create: async () => ({ id: "price_n", product: "prod_nimbus" }),
    },
    products: { create: async () => ({ id: "prod_nimbus" }) },
    invoices: {
      list: async (a: { subscription: string }) => ({
        data:
          a.subscription === "sub_main" && latest.sub_main
            ? [
                {
                  id: "in_up",
                  amount_paid: latest.sub_main.amount_paid,
                  total: latest.sub_main.total,
                  lines: {
                    data: [
                      { subscription_item: "si_new", proration: true, amount: 400 },
                      { subscription_item: "si_new2", proration: true, amount: 400 },
                      { subscription_item: "si_new3", proration: true, amount: 400 },
                      { subscription_item: "si_a", proration: true, amount: -400 },
                    ],
                  },
                },
              ]
            : [],
      }),
    },
    customers: {
      createBalanceTransaction: async (id: string, args: any, o: any) => {
        if (id === "cus_fhprobe0") throw opts.probeError ?? Object.assign(new Error("No such customer"), { statusCode: 404, code: "resource_missing" });
        calls.credits.push([id, args, o]);
        return { id: "cbtxn_1" };
      },
      listBalanceTransactions: async () => ({ data: opts.balance ?? [] }),
    },
  } as unknown as StripeLike;
  const relay = async (_c: unknown, ev: any) => {
    calls.relayed.push(ev);
    if (opts.refuseIntent && ev.mtIntentId === opts.refuseIntent) return { delivered: true, accepted: false, reason: "no_slot" };
    if (opts.relay) return opts.relay;
    const n = calls.relayed.length;
    return { delivered: true, accepted: true, rentalCode: `MT-02${String(n - 1).padStart(2, "0")}` };
  };
  return { stripe, calls, relay, items, subs };
}

test("upgrades: one target update (new line in, its picked line out), other bill credited, waiting credit capped and given once", async () => {
  const f = fake();
  const res = await handleUpgrade(f.stripe, cfg, req({ waitCreditCents: 5000 }), f.relay);

  const [id, args, o] = f.calls.updated[0]!;
  assert.equal(id, "sub_main");
  assert.equal(args.proration_behavior, "always_invoice");
  assert.equal(args.payment_behavior, "error_if_incomplete");
  assert.deepEqual(args.items[0].price_data, { currency: "usd", product: "prod_nimbus", unit_amount: 2500, recurring: { interval: "month" } });
  assert.equal(args.items[0].metadata.mtIntentId, "ci_up");
  assert.equal(args.items[0].metadata[MD_UPGRADE], "up1");
  assert.deepEqual(args.items[1], { id: "si_a", deleted: true });
  assert.equal(o.idempotencyKey, "upgrade:up1:target");

  assert.equal(f.calls.relayed[0].type, "subscription.item_added");
  assert.equal(f.calls.relayed[0].mtIntentId, "ci_up");
  assert.deepEqual(f.calls.stamped[0], ["si_new", { metadata: { rentalCode: "MT-0200" } }]);

  const [bill, other] = f.calls.updated[1]!;
  assert.equal(bill, "sub_two");
  assert.deepEqual(other.items, [{ id: "si_b", deleted: true }]);
  assert.equal(f.calls.cancelled.length, 0);

  // Capped at half a month of the new node.
  assert.equal(f.calls.credits.length, 1);
  assert.equal(f.calls.credits[0]![1].amount, -1250);
  assert.equal(f.calls.credits[0]![1].metadata[MD_UPGRADE], "up1");

  assert.equal(res.upgraded, true);
  assert.equal(res.rentalCode, "MT-0200");
  assert.equal(res.chargedCents, 1200);
  assert.equal(res.waitCreditCents, 1250);
  assert.equal(res.creditedCents, 500 + 1250);
  assert.deepEqual(res.removed, ["si_a", "si_b"]);
  assert.equal(res.pending, undefined);
});

test("a bill left with no line is cancelled, prorated, and stamped so its delete isn't relayed", async () => {
  const f = fake({
    items: {
      sub_main: [{ id: "si_a", metadata: { rentalCode: "MT-0101" } }, { id: "si_keep", metadata: { rentalCode: "MT-0100" } }],
      sub_two: [{ id: "si_b", metadata: { rentalCode: "MT-0102" } }],
    },
  });
  const res = await handleUpgrade(f.stripe, cfg, req({ waitCreditCents: 0 }), f.relay);
  assert.deepEqual(f.calls.updated[1], ["sub_two", { metadata: { [UPGRADED_TO]: "sub_main" } }, undefined]);
  assert.deepEqual(f.calls.cancelled, [["sub_two", { prorate: true, invoice_now: true }]]);
  assert.equal(res.creditedCents, 650);
  assert.equal(f.calls.credits.length, 0);
});

test("declined card: nothing else happens", async () => {
  const f = fake({ updateError: (id) => (id === "sub_main" ? Object.assign(new Error("Your card was declined."), { type: "StripeCardError", code: "card_declined" }) : null) });
  const res = await handleUpgrade(f.stripe, cfg, req(), f.relay);
  assert.equal(res.upgraded, false);
  assert.equal(res.reason, "card_failed");
  assert.equal(f.calls.relayed.length, 0);
  assert.equal(f.calls.updated.length, 0);
  assert.equal(f.calls.credits.length, 0);
});

test("a bill that isn't the customer's, a line not on its bill, a wrong rental code, an ending bill: refused before any change", async () => {
  for (const [opts, r] of [
    [{ subs: { sub_two: { id: "sub_two", customer: "cus_other", status: "active", metadata: { mtCustomerId: "cust_1" } } } }, req()],
    [{}, req({ remove: [{ rentalCode: "MT-0101", stripeSubscriptionId: "sub_main", stripeSubscriptionItemId: "si_gone" }] })],
    [{}, req({ remove: [{ rentalCode: "MT-9999", stripeSubscriptionId: "sub_main", stripeSubscriptionItemId: "si_a" }] })],
    [{ subs: { sub_two: { id: "sub_two", customer: "cus_1", status: "active", cancel_at_period_end: true, metadata: { mtCustomerId: "cust_1" } } } }, req()],
    [{ subs: { sub_main: { id: "sub_main", customer: "cus_1", status: "active", discount: { id: "di_1" }, metadata: { mtCustomerId: "cust_1" } } } }, req()],
  ] as [Opts, any][]) {
    const f = fake(opts);
    const res = await handleUpgrade(f.stripe, cfg, r, f.relay);
    assert.equal(res.reason, "not_eligible", res.message);
    assert.equal(f.calls.updated.length, 0);
    assert.equal(f.calls.relayed.length, 0);
  }
});

test("a key without Customers: Write is refused before any change when there is a waiting credit", async () => {
  const f = fake({ probeError: Object.assign(new Error("needs permissions"), { statusCode: 403, code: "more_permissions_required" }) });
  const res = await handleUpgrade(f.stripe, cfg, req(), f.relay);
  assert.equal(res.reason, "not_eligible");
  assert.match(res.message!, /Customers: Write/);
  assert.equal(f.calls.updated.length, 0);

  // No waiting credit: the permission doesn't matter.
  const g = fake({ probeError: Object.assign(new Error("needs permissions"), { statusCode: 403 }) });
  assert.equal((await handleUpgrade(g.stripe, cfg, req({ waitCreditCents: 0 }), g.relay)).upgraded, true);
});

test("MT refuses the new node: its line comes off with no proration, the other bills are left alone", async () => {
  const f = fake({ relay: { delivered: true, accepted: false, reason: "no_slot" } });
  const res = await handleUpgrade(f.stripe, cfg, req(), f.relay);
  assert.equal(res.reason, "refused");
  assert.equal(res.chargedCents, 1200);
  assert.deepEqual(f.calls.deleted, [["si_new", { proration_behavior: "none" }]]);
  assert.equal(f.calls.updated.length, 1);
  assert.deepEqual(res.removed, ["si_a"]);
  assert.equal(f.calls.credits.length, 0);
});

test("a Stripe error on another bill leaves its line pending and holds the waiting credit; the retry finishes", async () => {
  let fail = true;
  const f = fake({ updateError: (id) => (id === "sub_two" && fail ? new Error("Stripe API error") : null) });
  const first = await handleUpgrade(f.stripe, cfg, req(), f.relay);
  assert.equal(first.upgraded, true);
  assert.deepEqual(first.pending, ["si_b"]);
  assert.equal(f.calls.credits.length, 0);

  fail = false;
  // The new line now carries its rental code (stamped on the first try).
  f.items.sub_main!.find((i) => i.id === "si_new")!.metadata.rentalCode = "MT-0200";
  const second = await handleUpgrade(f.stripe, cfg, req(), f.relay);
  assert.equal(second.upgraded, true);
  assert.equal(second.rentalCode, "MT-0200");
  assert.equal(f.calls.updated.filter(([id]) => id === "sub_main").length, 1, "the target is not updated twice");
  assert.equal(f.calls.relayed.length, 1, "the new node is not minted twice");
  assert.deepEqual(second.removed, ["si_a", "si_b"]);
  assert.equal(second.chargedCents, 1200, "the retry reports the real charge");
  assert.equal(f.calls.credits.length, 1);
  assert.equal(second.waitCreditCents, 300);
});

test("the waiting credit already given is not given again", async () => {
  const f = fake({ balance: [{ id: "cbtxn_old", amount: -300, metadata: { [MD_UPGRADE]: "up1" } }] });
  const res = await handleUpgrade(f.stripe, cfg, req(), f.relay);
  assert.equal(f.calls.credits.length, 0);
  assert.equal(res.waitCreditCents, 300);
});

const ev = (type: string, object: Record<string, unknown>) => ({ id: "evt_1", type, data: { object } }) as unknown as StripeEvent;

test("a bill cancelled for an upgrade, and its credit-only invoice, are not relayed", () => {
  assert.equal(normalizeEvent(ev("customer.subscription.deleted", { id: "sub_two", metadata: { [UPGRADED_TO]: "sub_main" } }), SLUG), null);
  const credit = { billing_reason: "subscription_cycle", amount_paid: 0, lines: { data: [{ proration: true }] }, subscription: "sub_two" };
  assert.equal(normalizeEvent(ev("invoice.payment_succeeded", credit), SLUG), null);
  // A plain cancel still relays.
  assert.equal(normalizeEvent(ev("customer.subscription.deleted", { id: "sub_two", metadata: {} }), SLUG)?.type, "subscription.cancelled");
});

test("a split: several new lines in the ONE target update, one relay each, every rental code back", async () => {
  const f = fake();
  const res = await handleUpgrade(
    f.stripe,
    { ...cfg, tierPrices: { cumulus: 800, nimbus: 2500 } },
    req({ tier: "cumulus", extraIntentIds: ["ci_2", "ci_3"], remove: [{ rentalCode: "MT-0101", stripeSubscriptionId: "sub_main", stripeSubscriptionItemId: "si_a" }], waitCreditCents: 0 }),
    f.relay
  );
  assert.equal(f.calls.updated.length, 1);
  const [, args] = f.calls.updated[0]!;
  assert.deepEqual(args.items.filter((i: any) => !i.deleted).map((i: any) => i.metadata.mtIntentId), ["ci_up", "ci_2", "ci_3"]);
  assert.deepEqual(args.items.filter((i: any) => i.deleted), [{ id: "si_a", deleted: true }]);
  assert.deepEqual(f.calls.relayed.map((e) => [e.mtIntentId, e.stripeSubscriptionItemId, e.amountPaidCents]), [
    ["ci_up", "si_new", 400],
    ["ci_2", "si_new2", 400],
    ["ci_3", "si_new3", 400],
  ]);
  assert.equal(res.upgraded, true);
  assert.deepEqual(res.rentalCodes, ["MT-0200", "MT-0201", "MT-0202"]);
  assert.equal(res.rentalCode, "MT-0200");
  assert.equal(res.refused, undefined);
});

test("a split where MT refuses one new node: only that line comes off, its share to refund; the rest stand", async () => {
  const f = fake({ refuseIntent: "ci_2" });
  const res = await handleUpgrade(
    f.stripe,
    cfg,
    req({ tier: "cumulus", extraIntentIds: ["ci_2", "ci_3"], remove: [{ rentalCode: "MT-0101", stripeSubscriptionId: "sub_main", stripeSubscriptionItemId: "si_a" }], waitCreditCents: 0 }),
    f.relay
  );
  assert.equal(res.upgraded, true);
  assert.deepEqual(f.calls.deleted, [["si_new2", { proration_behavior: "none" }]]);
  assert.deepEqual(res.refused, [{ mtIntentId: "ci_2", chargedCents: 400 }]);
  assert.equal(res.rentalCodes?.length, 2);
});

test("a split retried after it went through: no second update, no second relay", async () => {
  const f = fake();
  const r = req({ tier: "cumulus", extraIntentIds: ["ci_2"], remove: [{ rentalCode: "MT-0101", stripeSubscriptionId: "sub_main", stripeSubscriptionItemId: "si_a" }], waitCreditCents: 0 });
  await handleUpgrade(f.stripe, cfg, r, f.relay);
  for (const i of f.items.sub_main!) if (i.metadata?.mtIntentId) i.metadata.rentalCode = i.id === "si_new" ? "MT-0200" : "MT-0201";
  const again = await handleUpgrade(f.stripe, cfg, r, f.relay);
  assert.equal(f.calls.updated.length, 1);
  assert.equal(f.calls.relayed.length, 2);
  assert.deepEqual(again.rentalCodes, ["MT-0200", "MT-0201"]);
});
