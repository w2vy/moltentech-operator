/**
 * `/manage` `balance` (Coalition 0.18.1): the customer's Stripe credit, read-only, so the hub's
 * cancel confirm can say it stays on the account (upgrade_subscription_plan.md, tom 2026-11-29).
 */
import test from "node:test";
import assert from "node:assert/strict";
import { ManageRequest } from "@moltentech/protocol";
import { handleManage } from "./payments.js";
import type { StripeLike } from "./stripe.js";

function fake(balance: unknown, customer: unknown = "cus_1") {
  const calls = { writes: 0, retrieved: [] as string[] };
  const stripe = {
    subscriptions: {
      retrieve: async () => ({ id: "sub_1", customer }),
      cancel: async () => void calls.writes++,
      update: async () => void calls.writes++,
    },
    customers: {
      retrieve: async (id: string) => (calls.retrieved.push(id), { id, balance }),
      update: async () => void calls.writes++,
      createBalanceTransaction: async () => (calls.writes++, {}),
    },
  } as unknown as StripeLike;
  return { stripe, calls };
}
const req = { schemaVersion: 2, providerSlug: "moltentech-test1", action: "balance", stripeSubscriptionId: "sub_1" } as const;

test("protocol: balance is a manage action", () => {
  assert.equal(ManageRequest.safeParse(req).success, true);
});

test("a negative Stripe balance is credit, answered as positive cents; nothing written", async () => {
  const { stripe, calls } = fake(-5004);
  const res = await handleManage(stripe, req as any);
  assert.deepEqual([res.ok, res.creditCents], [true, 5004]);
  assert.deepEqual(calls.retrieved, ["cus_1"]);
  assert.equal(calls.writes, 0);
});

test("no credit: zero or an amount owed both answer 0", async () => {
  assert.equal((await handleManage(fake(0).stripe, req as any)).creditCents, 0);
  assert.equal((await handleManage(fake(1200).stripe, req as any)).creditCents, 0);
  assert.equal((await handleManage(fake(undefined).stripe, req as any)).creditCents, 0);
});

test("an expanded customer object on the subscription still reads its id", async () => {
  const { stripe, calls } = fake(-100, { id: "cus_9" });
  assert.equal((await handleManage(stripe, req as any)).creditCents, 100);
  assert.deepEqual(calls.retrieved, ["cus_9"]);
});
