# @moltentech/operator-coalition

The operator's **inbound** leg, deployed on Flux (ArcaneOS). Stateless; holds the
operator's restricted Stripe key + webhook secret. Three jobs:

1. **Manifest** — serves the offline-signed `mt-provider.json` (MT pulls it).
2. **Stats** — publishes a `StatsSnapshot` at `/stats` (MT pulls it); the collector
   polls nodes' public apiPorts from an external vantage (hairpin-proof).
3. **Payments** — `/checkout` + `/manage` (called by MT with the MT-issued key) mint
   sessions / open the portal on the operator's Stripe; `/webhook` verifies Stripe
   events and **relays** them outbound to MT (`/api/agent/payment`). It only acks
   Stripe once MT accepts — Stripe's retry is the durable queue, so no DB is needed.

```
MT ──pull──▶ GET /.well-known/mt-provider.json , GET /stats
MT ──key───▶ POST /checkout , POST /manage
Stripe ────▶ POST /webhook ──relay(Bearer agentKey)──▶ MT /api/agent/payment
```

## Endpoints
| Method | Path | Auth | Purpose |
|---|---|---|---|
| GET | `/.well-known/mt-provider.json` | none | signed manifest |
| GET | `/stats` | none | StatsSnapshot |
| POST | `/checkout` | Flux Hub signature (`x-mt-signature`) | mint Checkout Session (trial) |
| POST | `/manage` | Flux Hub signature (`x-mt-signature`) | billing portal / cancel |
| POST | `/price` | Flux Hub signature + the operator's wallet signature on the change and the coupon | coupon after-period price change (0.10.0) |
| POST | `/webhook` | Stripe signature | verify + relay to MT |

## Run
```sh
npm install
PROVIDER_SLUG=my-op MT_BASE_URL=https://fluxhub.moltentech.us \
COALITION_SIGNING_KEY=<ed25519 seed or PKCS#8, from /onboard> MT_PUBKEY=<Flux Hub's pubkey> \
STRIPE_SECRET_KEY=rk_live_<restricted> STRIPE_WEBHOOK_SECRET=whsec_... \
TIER_PRICES_JSON='{"nimbus":2200,"cumulus":700}' TRIAL_DAYS=1 \
MANIFEST_PATH=./manifest.json npm start
```

The **restricted** Stripe key needs exactly these (the "Recurring subscriptions" preset sets
them all; `fh-toolkit doctor --check-stripe` checks them).
**No Refunds / Balance / Payouts**: the trial model means every failure is a cancel, not a
refund.

| Permission | Level | The Coalition uses it for |
|---|---|---|
| Checkout Sessions | Write | card checkout |
| Subscriptions | Write | subscriptions and each node's line on a bill (add a node, end a node, coupon price changes) |
| Prices | Write | tier and coupon prices |
| Products | Write | the product behind a coupon price |
| Customer portal | Write | the customer's card + invoices page |
| Customers | Write | keeping one saved copy of each card; an upgrade's waiting credit (Coalition 0.18.0); reading the credit for the cancel confirm (0.18.1) |
| Payment Methods | Write | keeping one saved copy of each card |
| Invoices | Read | "join my monthly bill": reads back what moving a node onto another bill charged |
| Webhook Endpoints | Read | `fh-toolkit doctor --check-stripe` only |

## Status
`v0.2.6` — adds the Console v2 P3 dashboard (`/agent/state` ingest + a Nodes table),
wallet-brand sign buttons, and a served favicon. Verified end-to-end on
`coalition-test1`: agent state-push, wallet login, dashboard render.
⚠️ **Set `SESSION_SECRET`.** Without it the console has no login gate, so the node
dashboard is withheld rather than published to anyone with the URL — the same gate
now also hides the rental code in the pending-actions table. The Nodes section needs
an agent new enough to push state (`/agent/state`); an older agent simply leaves it
empty.
`v0.2.5` — manifest/stats serving + payments (checkout/manage/webhook→relay)
complete and verified with an injected Stripe + mock MT. Remaining integration
point: the real external **stats collector** (Flux-API polling). Sign the manifest
with `@moltentech/protocol/signing` (operator CLI). To be extracted to the public
`moltentech-operator` repo.
