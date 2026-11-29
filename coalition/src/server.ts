import http from "node:http";
import { AddItemRequest, JoinBillRequest, UpgradeRequest, CheckoutInitRequest, ManageRequest, PriceChangeRequest, HEADER_COALITION_VERSION, HEADER_CARD_PAYMENTS } from "@moltentech/protocol";
import { readManifest, type CoalitionConfig } from "./config";
import type { StripeLike } from "./stripe";
import { handleCheckout, handleManage, handleWebhook } from "./payments";
import { handleAddItem } from "./add-item";
import { handleJoinBill } from "./join-bill";
import { handleUpgrade } from "./upgrade";
import { handlePriceChange, PriceChangeRefused } from "./price-change";
import { getStatsSnapshot } from "./stats";
import { verifyMtRequest } from "./auth";
import {
  handleAgentPending,
  handleAgentState,
  handleAgentAuthorizations,
  handleConsoleIndex,
  handleConsoleSign,
  handleConsoleAuthorize,
  handleSignStatus,
  handleZelcoreCallback,
  handleConsoleSignPrice,
  handleConsoleAuthorizePrice,
  handleZelcorePriceCallback,
  handlePriceStatus,
  handleLoginPage,
  handleLoginSubmit,
  handleLoginCallback,
  handleLoginStatus,
  type ConsoleResult,
} from "./console";
import { verifySession } from "./session";
import { getStaticAsset } from "./assets";
import { COALITION_VERSION } from "./version";
import { stripeLiveMode } from "./stripe-mode";

function readBody(req: http.IncomingMessage): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => resolve(Buffer.concat(chunks)));
    req.on("error", reject);
  });
}

/**
 * The inbound Coalition server. Public: the signed manifest + stats. Authenticated
 * (a Flux Hub signature — the MT-issued `coalitionKey` bearer was removed in Phase E
 * step 4, 2026-09-07): /checkout + /manage. Stripe-signed: /webhook (raw body).
 */
/**
 * `stripe` is null when the operator offers nothing for sale. The payment routes then
 * answer 503 instead of throwing: a Coalition that only ever serves operator-assigned
 * rentals is a valid deployment, and an unreachable checkout is better than a process
 * that will not boot.
 *
 * ⚠️ Unrelated to a "free rental", which is an ADMIN-ASSIGNED rental (it carries the
 * synthetic `free-<slotId>-<ts>` subscription id) and has nothing to do with price.
 */
export function createServer(stripe: StripeLike | null, cfg: CoalitionConfig): http.Server {
  return http.createServer(async (req, res) => {
    // Stamp every response with the running code version so MT (which pulls the
    // manifest + stats) can detect providers on an outdated coalition. setHeader
    // persists across whichever writeHead runs below.
    res.setHeader(HEADER_COALITION_VERSION, COALITION_VERSION);
    // Same idea for the Stripe MODE this Coalition charges in, so MT can mark a
    // marketplace listing that is wired to a test key. Omitted entirely when the key
    // is absent or unrecognised — see stripeLiveMode(); an absent header must never
    // be read as "live".
    const liveMode = stripeLiveMode(cfg.stripeSecretKey);
    if (liveMode !== null) res.setHeader("X-Stripe-Livemode", liveMode ? "true" : "false");
    // ALWAYS present, unlike the livemode header: the hub keys the card button on it, and
    // "absent" must be able to mean "no" once an operator drops their Stripe key.
    res.setHeader(HEADER_CARD_PAYMENTS, stripe !== null ? "true" : "false");
    const send = (status: number, obj: unknown) => {
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify(obj));
    };
    const sendResult = (r: ConsoleResult) => {
      res.writeHead(r.status, { "content-type": r.contentType, ...(r.headers ?? {}) });
      res.end(r.body);
    };
    try {
      const fullUrl = req.url ?? "/";
      const url = fullUrl.split("?")[0];
      const query = new URLSearchParams(fullUrl.split("?")[1] ?? "");
      const method = req.method ?? "GET";
      // The public origin this request came in on (through Caddy/Flux ingress), used
      // to build wallet callback URLs that point back to wherever the operator loaded
      // the page — not a hard-coded manifest field.
      // Flux's ingress doesn't set X-Forwarded-Proto (confirmed via debug logging,
      // 2026-07-10) — default to https, not http: Coalition is always meant to sit
      // behind a TLS-terminating proxy (Caddy locally, Flux ingress in prod), so an
      // absent header means "the outer edge terminated TLS and didn't tell us,"
      // never "this is genuinely plaintext." Defaulting to http here silently built
      // Zelcore wallet-callback URLs as http://..., which Zelcore then failed to
      // reach (Flux's public ingress has no plaintext :80) — "Failed to send signed
      // message" with no further detail client-side.
      const fProto = (String(req.headers["x-forwarded-proto"] ?? "https").split(",")[0] ?? "https").trim();
      const fHost = (String(req.headers["x-forwarded-host"] ?? req.headers["host"] ?? "").split(",")[0] ?? "").trim();
      const reqOrigin = fHost ? `${fProto}://${fHost}` : undefined;

      if (method === "GET" && url === "/.well-known/mt-provider.json") {
        try {
          const body = readManifest(cfg);
          res.writeHead(200, { "content-type": "application/json" });
          res.end(body);
        } catch {
          send(503, { error: "manifest not available" });
        }
        return;
      }
      // Public branding assets (favicon.ico/.svg, icon-512.png) — the same files the
      // FluxHub web app publishes, so the console tab carries the FluxHub icon.
      if (method === "GET" && (url?.startsWith("/favicon") || url === "/icon-512.png")) {
        const asset = getStaticAsset(url ?? "");
        if (asset) {
          res.writeHead(200, {
            "content-type": asset.contentType,
            "content-length": String(asset.body.length),
            "cache-control": "public, max-age=86400",
          });
          return res.end(asset.body);
        }
        return send(404, { error: "not found" });
      }
      if (method === "GET" && url === "/stats") {
        const snap = getStatsSnapshot();
        return snap ? send(200, snap) : send(503, { error: "stats not ready" });
      }
      if (method === "GET" && (url === "/health" || url === "/")) {
        return send(200, {
          ok: true,
          provider: cfg.providerSlug,
          coalitionVersion: COALITION_VERSION,
          ...(liveMode !== null ? { stripeLiveMode: liveMode } : {}),
          cardPayments: stripe !== null,
          fluxPayments: cfg.fluxPayments,
        });
      }

      // Stripe webhook — verify on the RAW body (no JSON parse before signature check).
      if (method === "POST" && url === "/webhook") {
        if (!stripe) return send(503, { error: "payments disabled — this operator offers nothing for sale" });
        const sig = (req.headers["stripe-signature"] as string) ?? "";
        const raw = await readBody(req);
        const status = await handleWebhook(stripe, cfg, raw, sig);
        return send(status, { received: status === 200 });
      }

      // MT -> Coalition: signature-authenticated (dual-accept legacy bearer). Read the
      // raw body first — the signature covers its hash, and we reject before parsing.
      if (method === "POST" && (url === "/checkout" || url === "/manage" || url === "/price" || url === "/add-item" || url === "/join-bill" || url === "/upgrade")) {
        const raw = await readBody(req);
        const authz = verifyMtRequest(cfg, "POST", url, raw, req.headers);
        if (!authz.ok) {
          return send(authz.status, { error: authz.error });
        }
        // Positive auth trace: the runbook's "confirm via:signature" needs a log line
        // on the success path (previously only failures were logged).
        console.log(`[coalition] POST ${url} authorized via=${authz.via}`);
        let json: unknown;
        try {
          json = JSON.parse(raw.toString() || "{}");
        } catch {
          return send(400, { error: "Invalid JSON" });
        }
        try {
          if (url === "/price") {
            const p = PriceChangeRequest.safeParse(json);
            if (!p.success) return send(400, { error: "Invalid price change request" });
            if (!stripe) return send(503, { error: "payments disabled — this operator offers nothing for sale" });
            try {
              return send(200, await handlePriceChange(stripe, cfg, p.data));
            } catch (err) {
              // A refusal is a correct answer the hub must not retry; anything else is a 502.
              if (err instanceof PriceChangeRefused) {
                console.warn(`[coalition] POST /price refused: ${err.message}`);
                return send(409, { error: err.message, refused: true });
              }
              throw err;
            }
          }
          if (url === "/add-item") {
            const p = AddItemRequest.safeParse(json);
            if (!p.success) return send(400, { error: "Invalid add-item request" });
            if (!stripe) return send(503, { error: "payments disabled — this operator offers nothing for sale" });
            return send(200, await handleAddItem(stripe, cfg, p.data));
          }
          if (url === "/join-bill") {
            const p = JoinBillRequest.safeParse(json);
            if (!p.success) return send(400, { error: "Invalid join-bill request" });
            if (!stripe) return send(503, { error: "payments disabled — this operator offers nothing for sale" });
            return send(200, await handleJoinBill(stripe, cfg, p.data));
          }
          if (url === "/upgrade") {
            const p = UpgradeRequest.safeParse(json);
            if (!p.success) return send(400, { error: "Invalid upgrade request" });
            if (!stripe) return send(503, { error: "payments disabled — this operator offers nothing for sale" });
            return send(200, await handleUpgrade(stripe, cfg, p.data));
          }
          if (url === "/checkout") {
            const p = CheckoutInitRequest.safeParse(json);
            if (!p.success) return send(400, { error: "Invalid checkout request" });
            if (!stripe) return send(503, { error: "payments disabled — this operator offers nothing for sale" });
            return send(200, await handleCheckout(stripe, cfg, p.data));
          } else {
            const p = ManageRequest.safeParse(json);
            if (!p.success) return send(400, { error: "Invalid manage request" });
            if (!stripe) return send(503, { error: "payments disabled — this operator offers nothing for sale" });
            return send(200, await handleManage(stripe, p.data));
          }
        } catch (err) {
          console.error(`[coalition] POST ${url} failed:`, (err as Error).message);
          return send(502, { error: (err as Error).message });
        }
      }

      // ── Owner-authorization courier (agent ⇄ console). ──
      // agent → coalition (manifest-signed): push pending / pull signed blobs.
      if (method === "POST" && url === "/agent/pending") {
        const raw = await readBody(req);
        return sendResult(handleAgentPending(cfg, raw, req.headers));
      }
      if (method === "POST" && url === "/agent/state") {
        const raw = await readBody(req);
        return sendResult(handleAgentState(cfg, raw, req.headers));
      }
      if (method === "GET" && url === "/agent/authorizations") {
        return sendResult(handleAgentAuthorizations(cfg, Buffer.alloc(0), req.headers));
      }
      // ── CV6 wallet-login (read-gate). Public: /console/login*. Gated (when
      // SESSION_SECRET set): the browser read/submit routes. NOT gated: the Zelcore
      // sign-callback (wallet-posted, no cookie — stays per-action-signature-gated)
      // and /agent/* (manifest-signed). ──
      if (method === "GET" && url === "/console/login") {
        return sendResult(handleLoginPage(cfg, reqOrigin));
      }
      if (method === "POST" && url === "/console/login") {
        const raw = await readBody(req);
        return sendResult(handleLoginSubmit(cfg, new URLSearchParams(raw.toString())));
      }
      if (method === "POST" && url === "/console/login-callback") {
        const raw = await readBody(req);
        return sendResult(handleLoginCallback(cfg, query, raw, String(req.headers["content-type"] ?? "")));
      }
      if (method === "GET" && url === "/console/login-status") {
        return sendResult(handleLoginStatus(cfg, query));
      }

      // Zelcore posts a price-change signature back here (wallet-posted, no cookie; the
      // signature over the pending change is the auth).
      if (method === "POST" && url === "/console/zelcore-price-callback") {
        const raw = await readBody(req);
        return sendResult(handleZelcorePriceCallback(cfg, query, raw, String(req.headers["content-type"] ?? "")));
      }

      // Read-gate: when SESSION_SECRET is set, require a valid session for the
      // browser read/submit routes. Unset = open console (LAN/dev).
      const gated =
        (method === "GET" &&
          (url === "/console" || url === "/console/sign" || url === "/console/sign-status" ||
            url === "/console/sign-price" || url === "/console/price-status")) ||
        (method === "POST" && (url === "/console/authorize" || url === "/console/authorize-price"));
      // The session (when login is on) also carries the login wallet, which the sign
      // pages use to show only that wallet's button.
      const consoleSession = cfg.sessionSecret ? verifySession(cfg.sessionSecret, req.headers) : null;
      if (cfg.sessionSecret && gated && !consoleSession) {
        // HTML pages → bounce to the login page; JSON/submit → 401.
        if (method === "GET" && (url === "/console" || url === "/console/sign" || url === "/console/sign-price")) {
          res.writeHead(302, { location: "/console/login" });
          return res.end();
        }
        return send(401, { error: "login required" });
      }

      // operator (browser): the console (read-gated above when login is enabled).
      if (method === "GET" && url === "/console") {
        return sendResult(handleConsoleIndex(cfg));
      }
      if (method === "GET" && url === "/console/sign") {
        return sendResult(handleConsoleSign(cfg, query, reqOrigin, consoleSession?.wallet));
      }
      // Sign page polls this to detect the Zelcore-callback (server-side) success.
      if (method === "GET" && url === "/console/sign-status") {
        return sendResult(handleSignStatus(query));
      }
      if (method === "POST" && url === "/console/authorize") {
        const raw = await readBody(req);
        return sendResult(handleConsoleAuthorize(cfg, new URLSearchParams(raw.toString())));
      }
      if (method === "GET" && url === "/console/sign-price") {
        return sendResult(handleConsoleSignPrice(cfg, query, reqOrigin, consoleSession?.wallet));
      }
      if (method === "GET" && url === "/console/price-status") {
        return sendResult(handlePriceStatus(query));
      }
      if (method === "POST" && url === "/console/authorize-price") {
        const raw = await readBody(req);
        return sendResult(handleConsoleAuthorizePrice(cfg, new URLSearchParams(raw.toString())));
      }
      // Zelcore posts the signature back here automatically (deep-link callback).
      if (method === "POST" && url === "/console/zelcore-callback") {
        const raw = await readBody(req);
        return sendResult(handleZelcoreCallback(cfg, query, raw, String(req.headers["content-type"] ?? "")));
      }

      send(404, { error: "not found" });
    } catch (err) {
      console.error("[coalition] handler error:", (err as Error).message);
      send(500, { error: "internal" });
    }
  });
}
