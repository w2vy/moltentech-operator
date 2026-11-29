#!/usr/bin/env -S npx tsx
/**
 * fh-toolkit — operator tooling to generate a signing key and produce a SIGNED
 * Provider Manifest for MoltenTech onboarding. Uses the same canonicalization +
 * ed25519 as MT's verifier (./signing), so a manifest this signs always verifies.
 *
 *   keygen [--out <dir>] [--force]      generate manifest-key.pem (KEEP SECRET) + print pubkey.
 *                                       Refuses to overwrite an existing key: MT pins its public
 *                                       half at first ingest, so replacing it means re-onboarding.
 *   init   [--out <dir>] [--answers <answers.json>] [--force]
 *                                       ~8 questions -> config.env, secrets.env (skeleton),
 *                                       .env.operator, inventory.json and the Flux app spec.
 *                                       --answers runs the SAME generator non-interactively.
 *   doctor [--dir <dir>] [--check-stripe] [--check-proxmox] [--check-hub]
 *   diagnose [--dir <dir>] [--vm <name>] [--note <text>] [--dry-run]   support file + AI answer, secrets removed
 *                                       check that the generated files agree with each other.
 *                                       File-level and offline unless a --check-* flag asks
 *                                       otherwise: --check-stripe proves the webhook is on
 *                                       YOUR account, --check-proxmox proves the token works
 *                                       and the image storage does not spin, --check-hub proves
 *                                       the issued keys are still accepted by Flux Hub and by
 *                                       the DEPLOYED Coalition. All three read-only.
 *   sign   [--dir <dir>] [--key <pem>] [--from-config <config.env>] [--in <body.json>]
 *          [--out <manifest.json>] [--stdout]
 *                                       every path defaults to the file `init` wrote in <dir>,
 *                                       so re-signing after a config edit is `fh-toolkit sign`.
 *                                       render body (from config.env) or read body.json,
 *                                       fill pubkey + publishedAt, sign, emit full manifest
 *   env    [--dir <dir>] [--from-config <config.env>] [--secrets <secrets.env>]
 *          [--manifest <manifest.json>] [--out <env.json>] [--stdout]
 *                                       every path defaults to the file `init` wrote in <dir>,
 *                                       so a finished scaffold needs no arguments at all.
 *                                       assemble the Flux "Import Environment Variables" blob (JSON array of
 *                                       "KEY=value"): non-secret config + secrets + the signed manifest as
 *                                       MANIFEST_JSON; passes TIER_PRICES_JSON through from config.env. --manifest may
 *                                       be a bare manifest OR an owner-signed wrapper (shipped
 *                                       whole so MT ingests it owner-verified). Verifies the manifest (and any
 *                                       owner) signature first. Output contains SECRETS — never commit it.
 *   console-auth [--dir <dir>] [--ssh-key <key|file>] [--console-password] [--console-hash <h>] [--clear]
 *                                       OPERATOR_SSH_PUBKEY + CONSOLE_PASSWORD_HASH in .env.operator:
 *                                       your login on nodes provisioned after the next agent restart.
 *   level  [--dir <dir>]                show PROVIDER_LEVEL, tiers and Stripe state
 *   level  --set <supporter|operator>   change it surgically — config.env + secrets.env
 *                                        only, never manifest.json/SESSION_SECRET/inventory.
 *                                        Prints the re-sign + re-ingest steps; signs nothing.
 *   verify --in <manifest.json>         re-verify a signed manifest — accepts a bare manifest OR an
 *                                        owner-signed wrapper (whose owner signature is checked too)
 *
 * There is no `authorize` subcommand. It produced the owner-signed
 * SignedProviderManifest wrapper; the /onboard web flow signs in the browser and Flux Hub
 * builds the wrapper itself. Reading a wrapper is still fully supported — see `env` and
 * `verify` above, which accept either shape.
 */
import { isFluxTAddress, looksLikeZelId } from "./flux-address";
import { readFileSync, writeFileSync, existsSync, mkdirSync, unlinkSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { randomBytes } from "node:crypto";
import { join, resolve } from "node:path";
import { createInterface, type Interface } from "node:readline/promises";
import { ProviderManifest, ProviderManifestBody, unwrapManifest } from "./manifest";
import {
  planLevelChange,
  planSellingChange,
  readLevel,
  readTierPrices,
  readEnvValue,
  upsertEnvLine,
  readListing,
  mergeListing,
  type Level,
  type LevelChange,
} from "./level-change";
import { renderManifestBodyFromConfig, parseConfigEnv, facilitiesFromEnv } from "./manifest-config";
import { checkNames, describeNameFindings, type NameCheckRequest, type NameCheckResponse } from "./name-check";
import { VM_NAME_PREFIX_RULE } from "./common";
import {
  runDoctor,
  formatReport,
  fetchTierMinimums,
  lintManifestFreshness,
  normalizeInventory,
  nodesToJudge,
  TIER_FLOORS_CENTS,
  type DoctorReport,
} from "./config-lint";
import { probeStripeWiring } from "./stripe-wiring";
import { probeHub } from "./hub-probe";
import { readBuildInfo, formatBuildInfo } from "./build-info";
import { wrapperScript, wrapperStatus, WRAPPER_VERSION } from "./wrapper";
import {
  mergeSurveys,
  probeProxmox,
  type ProxmoxCreds,
  roleAppendCommand,
  formatProbe,
  ssdImageStorages,
  isoStorages,
  storageContentProblem,
  describeStorage,
  type ProxmoxSurvey,
  type ProbeResult,
  type QemuVm,
  existingNodeCandidates,
  slotCanTakeExistingVm,
  tierForVm,
} from "./proxmox-probe";
import { credsComplete, hostEnvKeys, hostEnvSuffix, parseHostEndpoints } from "./proxmox-hosts";
import {
  AGENT_ROLE,
  AGENT_TOKEN_ID,
  addAgentRolePrivs,
  createAgentToken,
  proxmoxAlive,
  tokenSetupCommands,
} from "./proxmox-token";
import { planVmMemory, TIER_DEFAULT_MB, vmMemoryAdvice } from "./vm-memory";
import { buildBundle, bundleFileName, bundleSummary, LOGS_FILE_RE } from "./diagnose";
import { answerPath, sendBundle } from "./diagnose-send";
import { hostCheckScript } from "./host-check";
import { burnScript, parseBurnPlan } from "./burn";
import { describeVm, nodeOf, parseKeepList, retireAdoptedMarks } from "./existing-nodes";
import { fetchFluxNodeStatus, type FluxNodeStatus } from "./flux-node-status";
import { ExistingVm, VmMemoryMb } from "./messages";
import {
  DEFAULT_API_PORT,
  MAX_API_PORT,
  API_PORT_STRIDE,
  API_PORTS_PER_WAN,
  isFluxApiPort,
  parseLanNetwork,
  slotLanIp,
  isIPv4,
  vmNameProblem,
  slugProblem,
  renderConfigEnv,
  vmNamePrefixProblem,
  suggestVmNamePrefix,
  composeVmName,
  defaultVmNameSuffix,
  type LanNetwork,
  generateAll,
  GENERATED_PATHS,
  fillManifestPubkey,
  needsMtPubkey,
  slotCountsByTier,
  validateAnswers,
  validateHosts,
  renderEnvOperator,
  renderSecretsEnv,
  renderInventoryJson,
  resolvedPrices,
  hasPaidTier,
  coalitionUrlFor,
  suggestFluxAppName,
  agentImageFor,
  STAGING_BASE_URL,
  PRODUCTION_BASE_URL,
  type Answers,
  type Facilities,
  type HostAnswer,
  type SlotAnswer,
} from "./scaffold";
import { verifyManifestOwnerSignature } from "./wallet";
import { resolveInventorySource } from "./inventory-source";
import {
  isConsoleHash,
  normalizeSshPubkey,
  quoteEnvValue,
  sha512Crypt,
  sshPubkeyProblem,
  unquoteEnvValue,
} from "./console-auth";
import {
  generateEd25519,
  exportPrivateKeyPem,
  importPrivateKeyPem,
  publicKeyBase64FromPrivate,
  signManifestBody,
  verifyManifestObject,
} from "./signing";

function flag(args: string[], name: string): string | undefined {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
}

/**
 * The directory a from-zero command works in.
 *
 * ⚠️ `--out` means two different things across this CLI: on `sign` and `env` it is an
 * output FILE, and on `keygen`/`init` it was the only spelling of the directory. So an
 * operator who learned `--dir` from `doctor` got it SILENTLY IGNORED by `keygen`, which
 * then wrote a permanent identity key into whatever directory they happened to be
 * standing in — the one file in the scaffold that cannot be regenerated. Both spellings
 * are accepted here, and disagreeing spellings are refused rather than one winning.
 */
function dirFlag(args: string[]): string {
  const dir = flag(args, "--dir");
  const out = flag(args, "--out");
  if (dir !== undefined && out !== undefined && dir !== out) {
    die(`--dir ${dir} and --out ${out} disagree. Pass one: they name the same directory here.`);
  }
  return dir ?? out ?? ".";
}

/**
 * Refuse a flag this command does not know.
 *
 * Applied to the from-zero commands only. Everywhere else an ignored flag costs a re-run;
 * here it decides where your identity key lands, and the failure is silent — the command
 * reports success, in the wrong directory. (Found on 2026-09-10 by passing `--dir` to
 * `keygen`, which took it as a bare argument and wrote to the cwd.)
 */
function rejectUnknownFlags(cmd: string, args: string[], takesValue: string[], boolean: string[] = []): void {
  const known = [...takesValue, ...boolean];
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (!a.startsWith("--")) continue;
    const name = a.includes("=") ? a.slice(0, a.indexOf("=")) : a;
    if (!known.includes(name)) {
      die(`${cmd}: unknown option ${name}. Accepts: ${known.join(", ")}`);
    }
    // Skip a value-taking flag's value, so a value that itself starts with `--` is not
    // read as a flag. Booleans must NOT skip: `level --yes --bogus` would swallow the
    // typo as `--yes`'s value and let it through.
    if (!a.includes("=") && takesValue.includes(name)) i++;
  }
}


/**
 * Fill `.env.operator`'s MANIFEST_PUBKEY with the key just generated. Returns what
 * happened so `keygen` can report it — including "no-file", which is the normal case
 * for an operator who runs keygen before init.
 */
function backfillManifestPubkey(path: string, pubkey: string): "filled" | "already-set" | "no-file" {
  if (!existsSync(path)) return "no-file";
  const { text, result } = fillManifestPubkey(readFileSync(path, "utf8"), pubkey);
  if (result === "filled") writeFileSync(path, text, { mode: 0o600 });
  return result;
}

/**
 * A probe check that came back `skip` ran and proved nothing — unreachable, or answered
 * by something that was not the target. Carry those names into the summary so a report
 * that ends `0 error(s), 0 warning(s)` cannot also read as a clean bill of health for a
 * Coalition that is not deployed (measured 2026-08-24).
 *
 * A skip is not a failure: the exit code is unchanged, because nothing is known to be
 * wrong. What changes is that the report says so out loud.
 */
function noteUnproven(report: DoctorReport, scope: string, checks: ProbeResult[]): void {
  const skipped = checks.filter((c) => c.status === "skip").map((c) => `${scope}: ${c.name}`);
  if (skipped.length === 0) return;
  report.unproven = [...(report.unproven ?? []), ...skipped];
}


/**
 * A command that could not do its job. Thrown rather than exited, because the
 * interactive session has to survive one bad command and keep its state: an
 * exit(1) inside a case would take the whole session down with it. The one-shot
 * entry point turns it back into exit(1), so nothing changes for scripts and CI.
 */
export class CliError extends Error {}

function die(msg: string): never {
  throw new CliError(msg);
}

/**
 * What a session carries between commands. In one-shot mode it is built fresh for
 * the single command and thrown away, so both modes run the same code path.
 *
 * `dir` is the pinned operator directory. A session resolves it once at start and
 * every command's `--dir`/`--out` default resolves to it; a session cannot `cd`,
 * because the mount is the directory and pretending otherwise invites paths that
 * work at the prompt and not in the container.
 */
export type Ctx = {
  dir: string;
  interactive: boolean;
  /**
   * The session's readline, when there is one.
   *
   * ⚠️ A command that asks questions must REUSE it rather than opening a second
   * interface on the same stdin. Two interfaces on one TTY both echo, so every keystroke
   * appears twice, and the inner one's `close()` leaves stdin in a state the outer one
   * has to recover from. Go through `withPrompts`.
   */
  rl?: Interface;
  /**
   * `fetchTierMinimums` is a network call `init` and `doctor` each make — and they do
   * NOT agree on the base URL (`init` reads the environment, `doctor` reads the
   * operator's own config.env), so the cache is keyed by URL rather than shared blind.
   * Only successes are cached: a hub that was down for the first command should not be
   * assumed down for the rest of the session.
   */
  tierMinimums?: Map<string, Record<string, number>>;
  /**
   * The fetch every hub call goes through. Injected by tests that drive `runCommand`
   * in-process with a fake hub; production leaves it unset and uses the global.
   */
  fetch?: typeof fetch;
};

/**
 * Which build is answering. Shared by `version` and the session banner: a session lasts
 * long enough that "which image is this?" stops being obvious, and it is the first thing
 * a bug report needs.
 */
function pkgVersion(): string {
  try {
    const pkg = JSON.parse(readFileSync(join(import.meta.dirname, "..", "package.json"), "utf8"));
    return typeof pkg.version === "string" ? pkg.version : "unknown";
  } catch {
    return "unknown";
  }
}

function buildLine(): string {
  return formatBuildInfo(readBuildInfo(process.env, pkgVersion()));
}

/**
 * Run `fn` with a question-asker, using the session's readline when there is one and a
 * throwaway interface otherwise — and closing only what it opened.
 */
async function withPrompts<T>(
  ctx: Ctx,
  fn: (ask: Ask, askUntil: AskUntil, askHidden: AskHidden) => Promise<T>
): Promise<T> {
  // ⚠️ Refuse a non-terminal stdin rather than reading from it. Piping answers in LOOKS
  // like it works: readline resolves the first question, then stdin hits EOF and every
  // later `question()` promise simply never settles — node runs out of work and exits
  // **0**, having written nothing. A success exit code on a wizard that produced no files
  // is the worst shape a failure can take, and it cost an afternoon on 2026-09-10.
  // `--answers` is the scripted path and takes the same answers as a file.
  if (!ctx.rl && !process.stdin.isTTY) {
    die(
      "this command asks questions and stdin is not a terminal.\n" +
        "  Piped answers are NOT read: the first is consumed, the rest never arrive, and\n" +
        "  the command would exit 0 having written nothing.\n" +
        "  Scripted runs: fh-toolkit init --answers answers.json\n" +
        "  Interactive:   make sure your wrapper passes `-it` (fh-toolkit --update-wrapper)"
    );
  }
  const own = ctx.rl ? undefined : createInterface({ input: process.stdin, output: process.stdout });
  const rl = ctx.rl ?? own!;
  // A terminal can still go away mid-run (^D, a closed ssh session). Racing `close`
  // turns that into an error instead of the same silent exit-0.
  let closed = false;
  const onClose = (): void => void (closed = true);
  rl.on("close", onClose);
  const ask: Ask = async (q, def) => {
    if (closed) die("stdin closed before the questions were finished — nothing was written.");
    // The `close` half of the race loses on every answered question, and a `once` that
    // never fires is never removed — eleven questions in, Node printed
    // MaxListenersExceededWarning into the middle of a live `init` (2026-09-10). Detach it.
    let onClosed: (() => void) | undefined;
    const answer = await Promise.race([
      rl.question(def ? `${q} [${def}]: ` : `${q}: `),
      new Promise<null>((resolve) => rl.once("close", (onClosed = () => resolve(null)))),
    ]).finally(() => onClosed && rl.off("close", onClosed));
    if (answer === null) die("stdin closed before the questions were finished — nothing was written.");
    const a = answer.trim();
    return a || def || "";
  };
  /**
   * Ask until the answer is usable, printing WHY each time.
   *
   * Every rule here also exists in `validateAnswers`, which runs after the last question
   * and `die()`s — so a mistyped tier used to cost the whole wizard, thirty answers back.
   * Checking at the prompt is the same rule applied where the mistake is made, while the
   * operator is still looking at the question that caused it.
   */
  const askUntil: AskUntil = async (q, problem, def) => {
    for (;;) {
      const answer = await ask(q, def);
      const why = await problem(answer);
      if (!why) return answer;
      console.log(`    ${why}`);
    }
  };
  /**
   * `ask` with the typed answer NOT echoed — for a password or a token secret. Readline has no
   * mute switch, so for this one question every write to the terminal is swallowed except the
   * line break. Returns null when the input cannot be hidden (not a terminal); the caller then
   * decides — a password is never asked for visibly.
   *
   * ⚠️ 0.6.1 swapped readline's `_writeToOutput`, which this Node no longer has, and silently
   * fell back to a visible prompt: a root password was echoed on the first live run (09-26).
   */
  const askHidden: AskHidden = async (q) => {
    if (closed) die("stdin closed before the questions were finished — nothing was written.");
    const out = (rl as unknown as { output?: NodeJS.WriteStream }).output;
    if (!out || typeof out.write !== "function" || !out.isTTY) return null;
    const write = out.write;
    out.write(`${q}: `);
    out.write = ((chunk: unknown, ...rest: unknown[]) => {
      const s = typeof chunk === "string" ? chunk : Buffer.isBuffer(chunk) ? chunk.toString() : "";
      const cb = rest.find((r) => typeof r === "function") as (() => void) | undefined;
      if (s.includes("\n")) return write.call(out, "\n", cb as never);
      cb?.();
      return true;
    }) as typeof out.write;
    let onClosed: (() => void) | undefined;
    try {
      const answer = await Promise.race([
        rl.question(""),
        new Promise<null>((resolve) => rl.once("close", (onClosed = () => resolve(null)))),
      ]);
      if (answer === null) die("stdin closed before the questions were finished — nothing was written.");
      return answer.trim();
    } finally {
      out.write = write;
      if (onClosed) rl.off("close", onClosed);
    }
  };
  try {
    return await fn(ask, askUntil, askHidden);
  } finally {
    rl.off("close", onClose);
    own?.close();
  }
}

async function cachedTierMinimums(ctx: Ctx, baseUrl: string): Promise<Record<string, number> | null> {
  const hit = ctx.tierMinimums?.get(baseUrl);
  if (hit) return hit;
  const fetched = await fetchTierMinimums(baseUrl, ctx.fetch ?? fetch);
  if (fetched) (ctx.tierMinimums ??= new Map()).set(baseUrl, fetched);
  return fetched;
}

/**
 * The answers. Everything else in the five generated files is derived from these — in
 * particular COALITION_URL, which is asked for as a Flux APP NAME and derived, because
 * the URL is deterministic (`https://<app>.app.runonflux.io`) and asking for it
 * directly is what created the chicken-and-egg in the old runbook.
 *
 * ⚠️ Every value asked for here must also be readable from `--answers`, or the
 * scripted path writes a file the interactive path would have filled. That is exactly
 * how `MT_PUBKEY=` shipped empty to every non-interactive onboarding (operator#54).
 */
/**
 * MT's global signing pubkey, which the Coalition pins as `MT_PUBKEY` to verify that
 * inbound /checkout + /manage calls are really from MT.
 *
 * Returns "" when MT has signing disabled (503) or is unreachable, and SAYS SO — the
 * generated config.env still carries the key with an empty value, so the gap is visible
 * in the file rather than being an absent line nobody can notice. It is per-MT: a
 * Coalition moved between instances needs this changed as well as MT_BASE_URL.
 */
async function fetchMtPubkey(mtBaseUrl: string, fetchImpl: typeof fetch = fetch): Promise<string> {
  const url = `${mtBaseUrl.replace(/\/$/, "")}/api/mt-pubkey`;
  try {
    const res = await fetchImpl(url, { signal: AbortSignal.timeout(10_000) });
    if (res.status === 503) {
      console.log(`  → MT_PUBKEY: ${mtBaseUrl} has signing disabled (503) — leaving it blank.`);
      return "";
    }
    if (!res.ok) {
      console.log(`  ⚠ MT_PUBKEY: ${url} responded ${res.status} — leaving it blank, fill it in by hand.`);
      return "";
    }
    const pubkey = ((await res.json()) as { pubkey?: unknown } | null)?.pubkey;
    if (typeof pubkey !== "string" || !pubkey) {
      console.log(`  ⚠ MT_PUBKEY: ${url} returned no pubkey — leaving it blank, fill it in by hand.`);
      return "";
    }
    console.log(`  → MT_PUBKEY pinned from ${url}`);
    return pubkey;
  } catch (err) {
    console.log(`  ⚠ MT_PUBKEY: could not reach ${url} (${(err as Error).message}) — leaving it blank.`);
    return "";
  }
}

export type Ask = (q: string, def?: string) => Promise<string>;
/** A question whose answer is not echoed; null when this terminal cannot hide it. */
export type AskHidden = (q: string) => Promise<string | null>;
/**
 * `problem` may go to the network (the hub's name check), so it may return a promise.
 * A sync validator is the common case and needs no wrapping.
 */
export type AskUntil = (
  q: string,
  problem: (answer: string) => string | undefined | Promise<string | undefined>,
  def?: string
) => Promise<string>;

export interface SellingAnswers {
  tierPricesCents: Record<string, number>;
  stripeSecretKey: string;
  stripeWebhookSecret: string;
  /** Pay-by-Flux payout address (t1…/t3…); "" = card payments only. */
  fluxPayoutAddress: string;
}

/**
 * What you sell and who takes the money — the questions that only exist for an Operator.
 *
 * ⭐ Extracted so `init` and `level --set operator` ask them with the SAME words. The
 * upgrade is documented as being line-for-line this block; sharing the code is what makes
 * that true rather than a claim someone has to re-check whenever a prompt changes.
 */
export async function askSellingAnswers(
  ask: Ask,
  askUntil: AskUntil,
  minimums: Record<string, number>
): Promise<SellingAnswers> {
  const tierPricesCents: Record<string, number> = {};
  const known = Object.keys(minimums);
  const offered = (
    await askUntil(
      `Which tiers will you offer? (${known.join("/")}, comma-separated)`,
      (v) => {
        const picked = v.split(",").map((t) => t.trim()).filter(Boolean);
        if (picked.length === 0) return "name at least one tier.";
        const bad = picked.filter((t) => !known.includes(t));
        return bad.length > 0 ? `unknown tier(s): ${bad.join(", ")}. FH knows ${known.join(", ")}.` : undefined;
      },
      "cumulus"
    )
  )
    .split(",")
    .map((t) => t.trim())
    .filter(Boolean);
  // Prices in DOLLARS, then multiplied — which deletes the extra-zero class of bug
  // rather than validating against it.
  for (const tier of offered) {
    const floor = minimums[tier] ?? 0;
    const dollars = await askUntil(
      `  monthly price for ${tier} in DOLLARS (floor $${(floor / 100).toFixed(2)})`,
      (v) => {
        const cents = Math.round(Number(v) * 100);
        if (!/^\$?\d+(\.\d{1,2})?$/.test(v.trim())) return `"${v}" is not an amount in dollars.`;
        // FH 422s anything under the floor, so accepting it here only moves the
        // failure to a place with less context.
        return cents < floor ? `$${(cents / 100).toFixed(2)} is below the $${(floor / 100).toFixed(2)} floor FH enforces.` : undefined;
      },
      (floor / 100).toFixed(2)
    );
    tierPricesCents[tier] = Math.round(Number(dollars.replace("$", "")) * 100);
  }

  // The secret key exists already (dashboard → API keys); the WEBHOOK secret does not —
  // it is minted when the endpoint is created against the Coalition URL, which is a real
  // wait. Offer it, accept empty, and let `doctor` keep naming it.
  let stripeSecretKey = "";
  let stripeWebhookSecret = "";
  let fluxPayoutAddress = "";
  if (Object.keys(tierPricesCents).length > 0) {
    // Pay-by-Flux first: with a payout address set, Stripe becomes optional, and the
    // Stripe prompts below say so. The wallet's LOGIN address is the mistake to catch here
    // — it decodes fine and is not a chain address.
    console.log("\nPay by Flux — customers send FLUX straight to a chain address of yours; Flux Hub takes no cut.");
    fluxPayoutAddress = await askUntil(
      "  Flux payout address (t1…/t3… from your wallet's Flux chain), blank for card payments only",
      (v) => {
        const t = v.trim();
        if (t === "" || isFluxTAddress(t)) return undefined;
        return looksLikeZelId(t)
          ? "that is a ZelID/SSP LOGIN address — open the wallet's Flux chain and copy its receive address (t1…)."
          : `"${t}" is not a Flux t1…/t3… address.`;
      },
      ""
    );
    console.log(
      fluxPayoutAddress
        ? "\nStripe — optional for you (FLUX is on). Fill these in to take cards as well."
        : "\nStripe — you are merchant of record; Flux Hub never holds these."
    );
    stripeSecretKey = await ask("  STRIPE_SECRET_KEY (rk_… / sk_…), blank to fill in later", "");
    stripeWebhookSecret = await ask("  STRIPE_WEBHOOK_SECRET (whsec_…), blank if the endpoint does not exist yet", "");
  }
  return { tierPricesCents, stripeSecretKey, stripeWebhookSecret, fluxPayoutAddress: fluxPayoutAddress.trim() };
}

/**
 * One hub, one "could not reach" line per run.
 *
 * Every hub check in the wizard is ADVISORY — ingest re-checks and wins — so an
 * unreachable hub must not stop a scaffold. It also must not print the same warning at
 * every prompt: the first `null` says "names unchecked" once, and the rest are silent.
 */
interface HubNames {
  /** The raw verdicts, or null when the hub could not be asked. */
  check(req: NameCheckRequest): Promise<NameCheckResponse | null>;
  /** The first BLOCKING finding as prompt text, or undefined (available, or unreachable). */
  blocking(req: NameCheckRequest): Promise<string | undefined>;
  /** Print the advisory findings, if any. */
  advise(resp: NameCheckResponse | null): void;
}

function hubNames(ctx: Ctx, mtBaseUrl: string, self?: string): HubNames {
  let warned = false;
  const check = async (req: NameCheckRequest): Promise<NameCheckResponse | null> => {
    const resp = await checkNames(mtBaseUrl, self ? { self, ...req } : req, ctx.fetch ?? fetch);
    if (resp === null && !warned) {
      warned = true;
      console.log(`    note: could not reach ${mtBaseUrl} to check names — they are checked again at ingest.`);
    }
    return resp;
  };
  return {
    check,
    blocking: async (req) => {
      const resp = await check(req);
      return resp ? describeNameFindings(resp).blocking[0] : undefined;
    },
    advise: (resp) => {
      if (!resp) return;
      for (const line of describeNameFindings(resp).advisory) console.log(`    ⚠ ${line}`);
    },
  };
}

/** The one request that covers a whole answers file / scaffold. Pure. */
export function nameCheckRequestFor(a: Answers): NameCheckRequest {
  return {
    slug: a.providerSlug,
    name: a.providerName,
    vmNamePrefix: a.vmNamePrefix,
    hostNames: a.hosts.map((h) => h.name),
    vmNames: a.hosts.flatMap((h) => h.slots.map((s) => s.vmName)),
  };
}

/**
 * The same request for a scaffolded directory: config.env (+ inventory.json when it is
 * there), with `self` set so the hub excludes this provider's own rows.
 */
export function nameCheckRequestForConfig(configText: string, inventoryText?: string): NameCheckRequest {
  const env = parseConfigEnv(configText);
  const req: NameCheckRequest = { self: env.PROVIDER_SLUG || undefined };
  if (env.PROVIDER_SLUG) req.slug = env.PROVIDER_SLUG;
  if (env.PROVIDER_NAME) req.name = env.PROVIDER_NAME;
  if (env.PROVIDER_VM_PREFIX) req.vmNamePrefix = env.PROVIDER_VM_PREFIX;
  const hosts = (env.HOSTS ?? "").split(",").map((h) => h.trim()).filter(Boolean);
  if (hosts.length > 0) req.hostNames = hosts;
  if (inventoryText) {
    try {
      const inv = normalizeInventory(JSON.parse(inventoryText));
      const vmNames = (inv ?? []).flatMap((h) => (h.slots ?? []).map((s) => s.vmName).filter((v): v is string => !!v));
      if (vmNames.length > 0) req.vmNames = vmNames;
    } catch {
      // A malformed inventory is INVENTORY_MALFORMED's finding; nothing to ask about.
    }
  }
  return req;
}

/** Everything `slug` and `init` have in common: who you are and which hub you are on. */
export interface IdentityAnswers {
  level: "supporter" | "operator";
  providerSlug: string;
  vmNamePrefix: string;
  providerName: string;
  providerLocation: string;
  providerContact: string;
  ownerAddress: string;
  mtBaseUrl: string;
  fluxAppName: string;
}

/**
 * What `slug` already knows when it runs in a scaffolded directory. Every value present
 * becomes the prompt's default, and the questions that are not the command's business
 * (location, contact, owner, app name) are skipped when config.env already has them.
 */
export interface IdentityDefaults {
  /**
   * The slug in config.env is this provider's identity on the hub: a different one is a
   * NEW provider, not a rename. `slug` locks it unless --force says that is the intent.
   */
  slugLocked?: boolean;
  mtBaseUrl?: string;
  level?: "supporter" | "operator";
  providerSlug?: string;
  vmNamePrefix?: string;
  providerName?: string;
  providerLocation?: string;
  providerContact?: string;
  ownerAddress?: string;
  fluxAppName?: string;
}

/**
 * The facilities block: what the marketplace card may say about the premises. Asked of
 * OPERATORS only — a Supporter has no card. Every answer is optional and "no" is the same
 * as "not asked": the card shows a chip for what is declared and nothing for the rest, so
 * an operator who skips the whole block loses nothing but the chips.
 *
 * ⚠️ These are the operator's word under the Operator Terms (B4) and go in the SIGNED
 * manifest. The hub never checks them, which is why the prompt says so out loud.
 */
export async function askFacilities(ask: Ask, askUntil: AskUntil, defaults: Facilities = {}): Promise<Facilities> {
  console.log("\nFacilities — shown as chips on your marketplace card. Your word under the Operator");
  console.log("Terms; Flux Hub does not verify them. Enter skips a question (the card just omits it).");
  const yn = async (q: string, def: boolean | undefined): Promise<boolean> =>
    (await ask(`  ${q} (y/N)`, def ? "y" : "N")).trim().toLowerCase().startsWith("y");
  const speedAnswer = await askUntil(
    "  uplink speed in Mbps (e.g. 1000 for gigabit; blank to skip)",
    (v) => (v.trim() === "" || (/^\d+$/.test(v.trim()) && Number(v) > 0) ? undefined : `"${v}" is not a whole number of Mbps.`),
    defaults.ispSpeedMbps ? String(defaults.ispSpeedMbps) : ""
  );
  const out: Facilities = {};
  if (speedAnswer.trim()) out.ispSpeedMbps = Number(speedAnswer.trim());
  if (await yn("fiber uplink?", defaults.fiber)) out.fiber = true;
  if (await yn("hosts on a UPS?", defaults.ups)) out.ups = true;
  if (await yn("backup generator?", defaults.generator)) out.generator = true;
  if (await yn("hosted in a data center (not a home/office)?", defaults.dataCenter)) out.dataCenter = true;
  return out;
}

/**
 * The identity block of the wizard. Extracted so `init` and `slug` ask it with the SAME
 * words; the two other blocks (`askProxmox`, `askHosts`) and `askSellingAnswers` are cut
 * along the same lines, and `init` is their composition.
 *
 * ⭐ The hub environment is the FIRST question. Everything that goes to the network from
 * here on — the tier floors, the slug and prefix checks — has to know which registry it is
 * asking, and prod and staging are separate ones. It used to be asked seventh, after the
 * floors had already been fetched from wherever `MT_BASE_URL` happened to point, which
 * quoted production's floors to every staging operator.
 */
export async function askIdentity(
  ctx: Ctx,
  ask: Ask,
  askUntil: AskUntil,
  defaults: IdentityDefaults = {}
): Promise<IdentityAnswers> {
  // Offered as a choice, never free text by default: free-typing this is what put
  // half a deployment on staging and half on prod.
  const which = await ask(
    "Flux Hub environment — 1) production  2) staging",
    defaults.mtBaseUrl === STAGING_BASE_URL ? "2" : "1"
  );
  const mtBaseUrl = which.startsWith("2") ? STAGING_BASE_URL : PRODUCTION_BASE_URL;
  // The compose file follows this answer: staging gets `:staging`, production `:latest`.
  console.log(`  → ${mtBaseUrl}; the agent will run ${agentImageFor(mtBaseUrl)}\n`);

  // Asked before the slug because it decides which of the later questions exist at all.
  // A Supporter is not a degenerate operator — it is the level most participants will
  // hold, and it has no Stripe account to ask about, no prices to set, and nothing
  // listed for sale.
  let level: "supporter" | "operator";
  if (defaults.level) {
    level = defaults.level;
  } else {
    console.log("Which are you?");
    console.log("  1) Flux Hub Supporter — your own nodes, plus Foundation nodes on your idle");
    console.log("     capacity. Nothing for sale, no Stripe account needed.");
    console.log("  2) Flux Hub Operator  — the above, plus hardware rented out through the");
    console.log("     marketplace. Customers pay by card on your own Stripe account (you are");
    console.log("     merchant of record) and/or in FLUX straight to your wallet.");
    const levelAnswer = await ask("  choose 1 or 2", "2");
    level = levelAnswer.startsWith("1") ? "supporter" : "operator";
    console.log(`  → Flux Hub ${level === "supporter" ? "Supporter" : "Operator"}\n`);
  }

  // The slug the operator already IS excludes their own rows from every "taken", so a
  // re-run in a scaffolded directory does not report the operator's own name back at them.
  const hub = hubNames(ctx, mtBaseUrl, defaults.providerSlug);
  // A prefix the hub already holds sends the operator back to the SLUG (Enter keeps it):
  // the prefix default is derived from the slug, so a different slug is the usual way to a
  // free prefix. A malformed prefix is just asked again. (tom, 2026-09-26 — `ms-` was held by
  // a retired provider, and the only way on was to invent a prefix unrelated to the slug.)
  let providerSlug = defaults.providerSlug ?? "";
  let vmNamePrefix = "";
  for (;;) {
    providerSlug = await askUntil(
      "Provider slug (lowercase, PERMANENT once ingested)",
      async (v) => {
        if (defaults.slugLocked && defaults.providerSlug && v !== defaults.providerSlug) {
          return (
            `config.env says PROVIDER_SLUG=${defaults.providerSlug}. The slug is your identity on the hub — ` +
            "a different one is a NEW provider, not a rename. Keep it (Enter), or re-run with --force if a new provider is what you mean."
          );
        }
        return slugProblem(v) ?? (await hub.blocking({ slug: v }));
      },
      providerSlug || undefined
    );
    // The namespace every VM name lives in. Pinned by the hub at first ingest, like the
    // slug — so it is checked against the hub at the one moment it is still free to change.
    let taken: string | undefined;
    vmNamePrefix = await askUntil(
      `VM name prefix (${VM_NAME_PREFIX_RULE}; PERMANENT once ingested)`,
      async (v) => {
        const shape = vmNamePrefixProblem(v);
        if (shape) return shape;
        taken = await hub.blocking({ vmNamePrefix: v });
        return undefined;
      },
      defaults.vmNamePrefix ?? suggestVmNamePrefix(providerSlug)
    );
    if (!taken) break;
    console.log(`    ${taken}`);
    console.log("    → back to the slug (Enter keeps it); the prefix is asked again after it.");
  }
  const providerName = await ask("Display name", defaults.providerName ?? providerSlug);
  // A look-alike display name is advisory: the hub accepts it and flags it for an admin.
  hub.advise(await hub.check({ name: providerName }));

  const providerLocation =
    defaults.providerLocation ?? (await ask("Location (shown on your marketplace card)", ""));
  const providerContact = defaults.providerContact ?? (await ask("Contact email", ""));

  // Echoed back and confirmed: this address is baked into the bytes signed at
  // /onboard, so a typo means re-signing everything downstream.
  let ownerAddress = defaults.ownerAddress ?? "";
  while (!ownerAddress) {
    ownerAddress = await ask("Owner wallet address (ZelID 1… or Flux t1…)");
    const yes = (await ask(`Confirm owner address is exactly "${ownerAddress}"? (y/N)`, "N")).toLowerCase();
    if (yes !== "y" && yes !== "yes") ownerAddress = "";
  }

  let fluxAppName = defaults.fluxAppName ?? "";
  if (!fluxAppName) {
    fluxAppName = await ask("Flux app name for your Coalition", suggestFluxAppName(providerSlug));
    console.log(`  → COALITION_URL will be ${coalitionUrlFor(fluxAppName)}`);
  }
  return { level, providerSlug, vmNamePrefix, providerName, providerLocation, providerContact, ownerAddress, mtBaseUrl, fluxAppName };
}

export interface ProxmoxAnswers {
  proxmoxUrl: string;
  proxmoxTokenId: string;
  proxmoxTokenSecret: string;
  /** What the cluster reported when the token verified; the defaults for `askHosts`. */
  survey: ProxmoxSurvey | undefined;
}

/** The Proxmox token block: asked, verified against the cluster, `skip`-able. */
export interface ProxmoxDefaults {
  url?: string;
  tokenId?: string;
  /** The current secret, when re-running over an existing .env.operator. Never echoed. */
  tokenSecret?: string;
}

/** Network-touching steps of `askProxmox`, injectable so the flow can be tested offline. */
export interface ProxmoxSetupDeps {
  alive: typeof proxmoxAlive;
  create: typeof createAgentToken;
}

export async function askProxmox(
  ask: Ask,
  defaults: ProxmoxDefaults = {},
  askHidden: AskHidden = async () => null,
  deps: ProxmoxSetupDeps = { alive: proxmoxAlive, create: createAgentToken }
): Promise<ProxmoxAnswers> {
  // Step 0.1 has already produced these by the time init runs, and leaving them for
  // later meant the agent could not make a single Proxmox call until the operator
  // hand-edited .env.operator. Asked, not derived — init holds no cluster to ask.
  // Prompts are labelled with the ENVIRONMENT VARIABLE each answer becomes, not with a
  // prose description of it. The operator is holding the output of Step 0.1 — two values
  // the runbook names as PROXMOX_TOKEN_ID and PROXMOX_TOKEN_SECRET — and matching those
  // names here removes the guess about which half goes where.
  // ⭐ Proved HERE, not five steps later in `fh-agent doctor`. A mistyped secret, a
  // path-scoped token, a URL the container cannot resolve — all of them used to
  // surface long after the step that caused them, in a different tool.
  //
  // The probe is not only validation: a PASS fills `survey`, and `survey` supplies the
  // defaults for the node names and storage ids asked further down. A failed probe
  // used to print a warning and carry on, which quietly demoted the rest of the wizard
  // to hand-typing exactly the two answers that fail SILENTLY later — a node name that
  // does not exist, and `local-lvm` on a spinning disk. So we now ask again instead of
  // accepting the failure by default.
  //
  // Still escapable: this is a scaffolder, and an operator whose hypervisor is behind a
  // VPN or momentarily down must be able to generate their files. `skip` is spelled out
  // at the retry prompt, so going on without a verified token is a decision rather than
  // the path of least resistance.
  console.log("\nProxmox API token (onboarding Step 0.1):");
  let proxmoxUrl = defaults.url ?? "";
  let proxmoxTokenId = defaults.tokenId ?? "";
  let proxmoxTokenSecret = defaults.tokenSecret ?? "";
  let survey: ProxmoxSurvey | undefined;
  // Only an operator with NO token configured is asked whether they have one. A re-run over
  // an existing .env.operator already has the answer.
  let askedHaveToken = Boolean(defaults.tokenSecret);
  for (;;) {
    proxmoxUrl = await ask(
      "  Proxmox URL (an IP always works; a name must resolve INSIDE the container) — or `skip`",
      proxmoxUrl || "https://192.168.1.10:8006"
    );
    if (proxmoxUrl.toLowerCase() === "skip") {
      proxmoxUrl = "";
      console.log("  → skipped. Fill PROXMOX_* in .env.operator, then `fh-toolkit doctor --check-proxmox`.");
      break;
    }
    // Set when this pass created the token: its id and secret are already in hand, so the
    // two prompts below are skipped once, and a later retry asks them as usual.
    let justCreated = false;
    if (!askedHaveToken) {
      // Prove the URL before asking anything that depends on it. Unauthenticated, so it
      // works before a token exists — a 401 is Proxmox answering.
      const alive = await deps.alive(proxmoxUrl);
      if (!alive.ok) {
        console.log(`    ✗ ${alive.detail}`);
        continue;
      }
      console.log("    ✓ Proxmox answers there.");
      askedHaveToken = true;
      const have = (await ask("  Do you already have a Proxmox API token for the agent? (y/N)", "N")).toLowerCase();
      if (!have.startsWith("y")) {
        const created = await createTokenOrExplain(ask, askHidden, deps, proxmoxUrl);
        if (created) {
          ({ tokenId: proxmoxTokenId, tokenSecret: proxmoxTokenSecret } = created);
          justCreated = true;
        }
      }
    }
    if (!justCreated) {
      proxmoxTokenId = await ask("  PROXMOX_TOKEN_ID", proxmoxTokenId || AGENT_TOKEN_ID);
      // The captured secret is deliberately NOT offered back as a default: `ask` echoes
      // defaults in brackets, and a retry loop would then print the token secret to the
      // terminal on every round. Enter re-uses it without showing it.
      const secretPrompt = proxmoxTokenSecret
        ? defaults.tokenSecret && proxmoxTokenSecret === defaults.tokenSecret
          ? "  PROXMOX_TOKEN_SECRET (Enter keeps the current one)"
          : "  PROXMOX_TOKEN_SECRET (Enter keeps the one you typed)"
        : "  PROXMOX_TOKEN_SECRET (printed once when you created it)";
      // Hidden where the terminal allows it; a secret (unlike a password) may still be typed
      // visibly on one that doesn't, as it always was.
      const hidden = await askHidden(secretPrompt);
      proxmoxTokenSecret = (hidden ?? (await ask(secretPrompt))) || proxmoxTokenSecret;
    }

    if (!proxmoxUrl || !proxmoxTokenId || !proxmoxTokenSecret) {
      console.log("    all three are needed to verify the token.");
      continue;
    }

    // Several seconds of silence with no cursor is indistinguishable from a hang, and
    // this is the one prompt that goes to the network before answering.
    console.log("  Wait while the token is verified…");
    const probe = await probeProxmox({
      url: proxmoxUrl,
      tokenId: proxmoxTokenId,
      tokenSecret: proxmoxTokenSecret,
    });
    console.log(formatProbe(probe.checks));
    if (probe.ok) {
      survey = probe.survey;
      break;
    }
    const again = await ask("  → fix the above and retry, or `skip` to go on unverified", "retry");
    if (again.toLowerCase().startsWith("s")) {
      console.log("  → going on unverified; re-run `fh-toolkit doctor --check-proxmox` once it is fixed.");
      break;
    }
  }

  return { proxmoxUrl, proxmoxTokenId, proxmoxTokenSecret, survey };
}

/**
 * Offer the follow-up prompts only to a person at a terminal: the session, or a one-shot
 * with a TTY. Never to a scripted run (--answers) or a test's scripted readline.
 */
function canOffer(ctx: Ctx, answersPath: string | undefined): boolean {
  return !answersPath && (ctx.interactive === true || (Boolean(process.stdin.isTTY) && !ctx.rl));
}

/** The value from either paste: the bare key, or the whole `COALITION_SIGNING_KEY=…` line. */
export function parseSigningKeyPaste(s: string): string {
  let v = s.trim();
  const eq = v.match(/^(?:export\s+)?COALITION_SIGNING_KEY\s*=\s*/);
  if (eq) v = v.slice(eq[0].length);
  if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) v = v.slice(1, -1);
  return v.trim();
}

/**
 * Step 1 of "Next, in order", done from here: print manifest.json to paste at /onboard, then
 * take the COALITION_SIGNING_KEY that /onboard shows ONCE and write it into secrets.env.
 * Each is skippable — editing secrets.env in another terminal works just as well.
 */
async function offerOnboardSteps(ctx: Ctx, dir: string, mtBaseUrl: string): Promise<void> {
  await withPrompts(ctx, async (ask, _askUntil, askHidden) => {
    const show = await ask(`\nShow manifest.json now, to paste at ${mtBaseUrl}/onboard? (Y/n)`, "Y");
    if (!show.toLowerCase().startsWith("n")) {
      console.log("\n" + readFileSync(join(dir, "manifest.json"), "utf8").trimEnd() + "\n");
      console.log(`  → paste it at ${mtBaseUrl}/onboard and sign; it shows COALITION_SIGNING_KEY once.`);
    }
    const q =
      "Paste COALITION_SIGNING_KEY here (the value, or the whole COALITION_SIGNING_KEY=… line) — " +
      "Enter to skip and edit secrets.env yourself";
    const pasted = (await askHidden(q)) ?? (await ask(q));
    const key = parseSigningKeyPaste(pasted);
    if (!key) {
      console.log("  → skipped. Put it in secrets.env as COALITION_SIGNING_KEY=… before `env`.");
      return;
    }
    const path = join(dir, "secrets.env");
    writeFileSync(path, upsertEnvLine(readFileSync(path, "utf8"), "COALITION_SIGNING_KEY", key), { mode: 0o600 });
    console.log("  ✓ COALITION_SIGNING_KEY written to secrets.env. Next: `fh-toolkit doctor`, then `fh-toolkit env`.");
  });
}

/**
 * The operator has no token. Offer to create it through the API (root@pam password, used for
 * this one login and never stored); otherwise, or when that fails, print the four `pveum`
 * lines to paste as root. Returns the new token, or undefined when the operator will create it
 * by hand and type what `user token add` printed.
 */
async function createTokenOrExplain(
  ask: Ask,
  askHidden: AskHidden,
  deps: ProxmoxSetupDeps,
  url: string
): Promise<{ tokenId: string; tokenSecret: string } | undefined> {
  const create = (
    await ask(
      `  Create ${AGENT_TOKEN_ID} now? Uses the root@pam password once — not saved anywhere (y/N)`,
      "N"
    )
  ).toLowerCase();
  if (create.startsWith("y")) {
    const password = await askHidden("  root@pam password (not shown as you type)");
    if (password === null) {
      console.log("    ✗ this terminal cannot hide what you type, so the root password is not asked for here.");
    } else if (password) {
      try {
        const made = await deps.create(url, { username: "root@pam", password });
        console.log(`    ✓ created ${made.tokenId} (role ${AGENT_ROLE} at /). Secret captured — it is not shown.`);
        return made;
      } catch (e) {
        console.log(`    ✗ ${(e as Error).message}`);
      }
    }
  }
  console.log(
    "\n  Run these as root on the Proxmox host (paste into an ssh session). The last line prints the\n" +
      "  secret ONCE — copy it, then enter the two values below.\n"
  );
  for (const line of tokenSetupCommands()) console.log(`    ${line}`);
  console.log("");
  return undefined;
}

/**
 * A VM name is typed as the part AFTER the prefix, so this validates the suffix on its
 * own (no leading hyphen — the prefix already ends in one) and the composed name as a
 * hostname, against every slot already placed.
 */
function vmSuffixProblemFor(prefix: string) {
  return (suffix: string, slots: SlotAnswer[], hosts: HostAnswer[]): string | undefined => {
    if (!suffix) return "a VM name is required.";
    if (suffix.startsWith("-")) return `the prefix "${prefix}" already ends in "-" — type only what comes after it.`;
    const full = composeVmName(prefix, suffix);
    if (slots.some((s) => s.vmName === full) || hosts.some((h) => h.slots.some((s) => s.vmName === full))) {
      return `"${full}" is already used by another slot.`;
    }
    return vmNameProblem(full);
  };
}

/**
 * The inventory block: hosts, their storage, and the slots on each — one host at a time.
 *
 * `tiers` is the priced list when the operator is selling (so a slot picks from what is
 * for sale) and empty for a Supporter, where every tier the hub knows is allowed.
 */
export async function askHosts(
  ask: Ask,
  askUntil: AskUntil,
  input: {
    prefix: string;
    tiers: string[];
    minimums: Record<string, number>;
    survey: ProxmoxSurvey | undefined;
    hub: HubNames;
    /**
     * The inventory as it stands, when `fh-toolkit inventory` re-runs over an existing
     * file: every prompt defaults to the current answer, in order, so an unchanged
     * stock-take is Enter all the way through and a one-host change is one typed line.
     */
    current?: HostAnswer[];
    /** FluxOS status probe for an existing node, injected for tests. */
    nodeStatus?: (ip: string, apiPort: number) => Promise<FluxNodeStatus | null>;
    /** Does a Flux node already answer at ip:port? Injected for tests. */
    portInUse?: (ip: string, apiPort: number) => Promise<boolean>;
  }
): Promise<HostAnswer[]> {
  const { prefix, tiers, minimums, survey, hub, current = [] } = input;
  const nodeStatus = input.nodeStatus ?? ((ip: string, port: number) => fetchFluxNodeStatus(ip, port));
  // Short timeout: this runs on the default for every NEW slot, and a filtered port only ever
  // times out. A starting daemon answers an error and reads as free, which is a miss, not a
  // false alarm.
  const portInUse =
    input.portInUse ?? (async (ip: string, port: number) => (await fetchFluxNodeStatus(ip, port, fetch, 2000)) !== null);
  const vmSuffixProblem = vmSuffixProblemFor(prefix);
  console.log("\nNow your hardware. Everything above was about you; this is a stock-take.");
  const hosts: HostAnswer[] = [];
  // Defaulted to what the cluster actually reports, so the names cannot be mistyped
  // and an operator who forgot a node sees it listed. A file being re-run wins over the
  // survey: its names are the ones the hub already knows.
  const hostNames = (await ask(
    "Proxmox host name(s), comma-separated",
    current.length > 0 ? current.map((h) => h.name).join(",") : survey?.nodes.join(",")
  ))
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  // A host name is unique per PROVIDER on the hub, so "taken" here can only mean this
  // operator already registered it — worth a line, not a re-prompt.
  if (hostNames.length > 0) hub.advise(await hub.check({ hostNames }));

  // Ports are a property of the WAN IP, not of the host — one public address can front
  // slots on two different hypervisors, and those slots share the one block. Tracked
  // across the whole scaffold so a WAN IP reused on a second host resumes where it left
  // off instead of handing out 16127 twice.
  const usedPorts = new Map<string, Set<number>>();

  // Asked once and carried forward: hosts usually share a LAN, and re-typing it per
  // host is how one of them ends up on a different prefix by accident.
  let lastNetwork: string | undefined;

  for (const name of hostNames) {
    console.log(`\n— host ${name} —`);
    // Re-run defaults: this host's current entry; its slots are consumed in order below.
    const was = current.find((h) => h.name === name);
    const wasSlots = was?.slots ?? [];
    // The highest-value question in the list: a spinning-disk default wastes an entire
    // provision + benchmark cycle and reports NO cause. When the probe answered, the
    // safe options are printed and the default is one of them — the operator has to go
    // out of their way to pick a spinning disk instead of having to know not to.
    const options = survey?.storages[name] ?? [];
    const ssd = ssdImageStorages(options);
    const iso = isoStorages(options);
    if (options.length > 0) {
      // Only what this host can actually use is listed as a choice. A cluster defines
      // storages globally, so every host's storage list also carries the per-host VGs of
      // every OTHER host — printing those as "?" made the useful two lines hard to find.
      const here = options.filter((o) => o.active);
      const elsewhere = options.filter((o) => !o.active);
      console.log(`  storages on ${name}: ` + here.map((o) => `${o.id}(${describeStorage(o)})`).join(" "));
      if (elsewhere.length > 0) {
        console.log(`    (${elsewhere.length} more defined in the cluster but not usable here: ` +
          `${elsewhere.map((o) => o.id).join(", ")})`);
      }
      if (ssd.length === 0) {
        console.log("  ⚠ no storage on this host resolved to solid state — check the answer you give below.");
      }
    }
    // `askUntil` rather than `ask`: when the probe answered, a storage that cannot hold the
    // content it is being named for is PROVABLY wrong, and the prompt is the only place the
    // operator is still holding the context to fix it. With no survey the rule is inert and
    // this behaves exactly as `ask` did — silence means "not disproved", never "checked".
    const storageImages = await askUntil(
      `  storage pool for VM images on ${name} (must be SSD)`,
      (v) => storageContentProblem(v, options, "images"),
      was?.storageImages ?? ssd[0]?.id
    );
    const chosen = options.find((o) => o.id === storageImages);
    if (chosen?.rotational === true) {
      console.log(`  ⚠ ${storageImages} is ROTATIONAL: ${chosen.why}`);
      console.log("    Nodes on it provision fine and then fail every benchmark, with no visible cause.");
    }
    // Shared is the recommendation, and it is worth one line of why: the agent refreshes
    // the ArcaneOS ISO onto whatever each host names, so a shared target is staged ONCE
    // for the cluster while per-host storage is a copy per host to keep current.
    if (iso[0]?.shared) {
      console.log(`  ${iso[0].id} is shared — one ISO for the whole cluster, refreshed in one place.`);
    }
    // The default is `iso[0]` when the probe answered. The bare fallback is deliberately NOT
    // a storage name any more: `pve55-shared` was one operator's NFS mount, meaningless to
    // everyone else, and it read as a recommendation. With no survey there is no honest
    // default, so ask for one rather than suggest a stranger's.
    const storageIso = await askUntil(
      `  storage holding the ArcaneOS ISO on ${name}`,
      (v) => (v ? storageContentProblem(v, options, "iso") : "name the storage that holds the ArcaneOS ISO."),
      was?.storageIso ?? iso[0]?.id
    );

    // ── Existing Flux nodes ─────────────────────────────────────────────────────
    // Nodes the operator already runs here. Each one becomes a slot marked `existingVm`:
    // the hub never sells it and the agent never builds over it, until the operator clicks
    // Adopt on /operator/fleet (which renames the VM to the slot name). No teardown asked.
    const nodeVms: QemuVm[] | undefined = survey?.vms?.[nodeOf(was ?? { name })];
    // Every VM the listing saw, on any node: a slot's VM may live on another cluster member.
    const clusterVms: QemuVm[] | undefined = survey?.vms ? Object.values(survey.vms).flat() : undefined;
    const marked = wasSlots.flatMap((w) => (w.existingVm ? [w.existingVm.vmid] : []));
    let keep: QemuVm[] = [];
    if (nodeVms) {
      const declared = new Set([...current, ...hosts].flatMap((h) => h.slots.map((sl) => sl.vmName)));
      const candidates = existingNodeCandidates(nodeVms, declared);
      const markedVms = nodeVms.filter((v) => marked.includes(v.vmid) && !candidates.some((c) => c.vm === v));
      const offer = [...markedVms, ...candidates.map((c) => c.vm)];
      if (offer.length > 0) {
        console.log(`  VMs on ${name} sized like a Flux node (or already marked):`);
        for (const vm of offer) console.log(`    ${describeVm(vm)}`);
        const answer = await askUntil(
          `  which are Flux nodes you run and want to keep? VMIDs, comma-separated ('none' for none)`,
          (v) => {
            const r = parseKeepList(v, nodeVms);
            return typeof r === "string" ? r : undefined;
          },
          marked.length > 0 ? marked.join(",") : "none"
        );
        keep = parseKeepList(answer, nodeVms) as QemuVm[];
        if (keep.length > 0) {
          console.log(
            "  Each one gets a slot below: give it the WAN IP and API port it already answers on.\n" +
              "  It stays untouched and unsold until you click Adopt on /operator/fleet."
          );
        }
      }
    }
    // Without a listing, marks from the file are kept as they are — the slot prompts below
    // carry them — but nothing new can be picked.
    const unplaced = new Map<number, QemuVm>(keep.map((v) => [v.vmid, v]));

    const capacity = Math.max(
      1,
      keep.length,
      Math.trunc(
        Number(
          await ask(`  how many node slots does ${name} support?`, String(Math.max(wasSlots.length, keep.length) || 1))
        )
      ) || 1
    );

    // ── Slots, grouped by WAN IP ────────────────────────────────────────────────
    // A host is not one public address. pve40 fronts several, and each WAN IP carries
    // its own LAN — so WAN IP is the OUTER loop and the LAN network is asked once per
    // WAN IP, not once per host and not once per slot. Asked per slot (the old shape),
    // the same address got retyped for every node on it, and Flux refuses a duplicated
    // WAN IP + port pair with an error that names neither.
    const slots: SlotAnswer[] = [];
    const nextWas = (): SlotAnswer | undefined => wasSlots[slots.length];
    while (slots.length < capacity) {
      // ⚠️ `ask` returns the default for an empty answer, so "blank = done" needs an
      // explicit word once a default is offered. `done` is accepted either way.
      const wasWan = nextWas()?.ipAddress;
      const ipAddress = await askUntil(
        wasWan
          ? `  WAN IP (\`done\` when finished — ${slots.length}/${capacity} placed)`
          : `  WAN IP (blank when done — ${slots.length}/${capacity} placed)`,
        (v) => (v === "" || v === "done" || isIPv4(v) ? undefined : `"${v}" is not an IPv4 address. Flux needs the address itself, not a hostname.`),
        wasWan ?? ""
      ).then((v) => (v === "done" ? "" : v));
      if (!ipAddress) break;

      // ⭐ ONE answer for the whole LAN: gateway AND prefix. Asked separately, the prefix
      // is what gets left off a lanIp — and a bare lanIp silently becomes /32, so the
      // node boots with no route out and is reachable by nobody.
      let net: LanNetwork | undefined;
      const wasNet = ((): string | undefined => {
        const w = nextWas();
        if (!w?.gateway || !/\/\d{1,2}$/.test(w.lanIp)) return undefined;
        return `${w.gateway}${w.lanIp.slice(w.lanIp.lastIndexOf("/"))}`;
      })();
      while (!net) {
        const answer = await ask("    LAN gateway WITH prefix, e.g. 192.168.87.1/24", wasNet ?? lastNetwork);
        try {
          net = parseLanNetwork(answer);
          lastNetwork = answer;
        } catch (e) {
          console.log(`      ${(e as Error).message}`);
        }
      }
      console.log(`    → VMs on ${net.base}x/${net.prefix}, gateway ${net.gateway}`);

      // ⭐ Ports restart at 16127 for every WAN IP. Two nodes on 16127 collide only when
      // they share a public address.
      const used = usedPorts.get(ipAddress) ?? new Set<number>();
      usedPorts.set(ipAddress, used);
      // Ports where a Flux node already answers, found while picking a default. They only
      // move the DEFAULT, never block: an operator declaring their own running nodes finds
      // every one of them live, and must still be able to type each node's port.
      const live = new Set<number>();
      const firstFree = (): number => {
        let p = DEFAULT_API_PORT;
        while (used.has(p)) p += API_PORT_STRIDE;
        return p;
      };
      let nextPort = firstFree();

      while (slots.length < capacity) {
        // The block runs out at 16197 — that is WHY a WAN IP carries at most eight
        // slots. Rather than let the operator type a ninth port that Flux will not
        // serve, the loop moves itself on to the next WAN IP and says so.
        if (nextPort > MAX_API_PORT) {
          console.log(
            `    no port left on ${ipAddress}: ${DEFAULT_API_PORT}–${MAX_API_PORT} is the whole ` +
              `block (${API_PORTS_PER_WAN} slots). More capacity needs another WAN IP.`
          );
          break;
        }
        // The port prompt doubles as the "another node behind this WAN IP?" question, so
        // the common answer — Enter, take the next port — costs one keystroke, and moving
        // on costs one word.
        // Re-run: the current slot's port when it is still on this WAN IP and free; `next`
        // when the current file moves to another WAN IP here.
        const w = nextWas();
        const wasPort =
          w === undefined ? undefined : w.ipAddress === ipAddress && !used.has(w.apiPort) ? String(w.apiPort) : "next";
        // A NEW slot's default skips ports where a Flux node already answers. `used` only knows
        // this file; the same WAN IP can front nodes this operator's inventory never mentions
        // (on 2026-09-23 the default 16157 on .186 was a live prod node). Existing slots keep
        // their own port — their node answering there is the point.
        let freshPort = nextPort;
        if (wasPort === undefined) {
          // From `nextPort` up, then wrapping to the block start: slots entered out of order can
          // leave `nextPort` on a port this file already uses, which was offered as the default
          // and then refused as taken.
          const order: number[] = [];
          for (let p = nextPort; p <= MAX_API_PORT; p += API_PORT_STRIDE) order.push(p);
          for (let p = DEFAULT_API_PORT; p < nextPort; p += API_PORT_STRIDE) order.push(p);
          const free = order.filter((p) => !used.has(p));
          let pick: number | undefined;
          for (const p of free) {
            if (live.has(p)) continue;
            if (await portInUse(ipAddress, p)) {
              console.log(`    ${ipAddress}:${p} already answers as a Flux node — not offering it.`);
              live.add(p);
              continue;
            }
            pick = p;
            break;
          }
          // Every free port is live: offer the first free one and let the warning below speak.
          freshPort = pick ?? free[0] ?? nextPort;
        }
        const portAnswer = await ask(`    Flux API port (Enter, or 'next' for the next WAN IP)`, wasPort ?? String(freshPort));
        if (portAnswer.toLowerCase() === "next") break;
        const apiPort = Number(portAnswer);
        if (!isFluxApiPort(apiPort)) {
          // Named precisely, because both halves are load-bearing and neither is
          // guessable: Flux serves this block only, and a port off the stride overlaps
          // the previous node's ports — which surfaces as THAT node going unreachable.
          console.log(
            `      ${portAnswer} is not usable: Flux API ports run ${DEFAULT_API_PORT}–${MAX_API_PORT} ` +
              `in steps of ${API_PORT_STRIDE}, so they all end in ${DEFAULT_API_PORT % 10}.`
          );
          continue;
        }
        if (used.has(apiPort)) {
          console.log(`      ${apiPort} is already taken on ${ipAddress}.`);
          continue;
        }

        console.log(`    · slot ${slots.length + 1} of ${capacity}`);
        // An existing node on this slot? Asked only when there is one to place (or the file
        // already marks this slot and no listing could confirm it).
        let existingVm: ExistingVm | undefined;
        let status: FluxNodeStatus | null = null;
        const carried = !nodeVms && w?.existingVm ? w.existingVm : undefined;
        // A NEW slot, one the file already marks, or an existing slot nothing was ever built on
        // (operator#197) can hold an existing VM. A slot the hub already runs a node on is not
        // being adopted, and asking there is how the wrong slot gets marked (staging, 2026-09-23).
        if ((unplaced.size > 0 || carried) && slotCanTakeExistingVm(w, clusterVms)) {
          const choices = carried ? [String(carried.vmid)] : [...unplaced.keys()].map(String);
          const dflt =
            w?.existingVm && (carried || unplaced.has(w.existingVm.vmid))
              ? String(w.existingVm.vmid)
              : w
                ? "none"
                : choices[0]!;
          const pick = await askUntil(
            `      existing VM on this slot? (${choices.join("/")}, or 'none' for a new node)`,
            (v) => (v === "none" || choices.includes(v) ? undefined : `"${v}" is not one of: ${choices.join(", ")}, none.`),
            dflt
          );
          if (pick !== "none") {
            const vm = unplaced.get(Number(pick));
            unplaced.delete(Number(pick));
            existingVm = carried ?? { vmid: vm!.vmid, name: vm!.name };
            status = await nodeStatus(ipAddress, apiPort);
            if (status) {
              console.log(
                `      FluxOS on ${ipAddress}:${apiPort}: ${status.status}, ${status.tier ?? "no tier"}` +
                  (status.collateral ? `, collateral ${status.collateral.txid.slice(0, 8)}…:${status.collateral.vout}` : "")
              );
              if (status.ip !== ipAddress || status.apiPort !== apiPort) {
                console.log(
                  `      ⚠ the chain has this node at ${status.ip}:${status.apiPort}, not ${ipAddress}:${apiPort} — ` +
                    "check the WAN IP and port before adopting."
                );
              }
              const collateral = status.collateral ?? w?.existingVm?.collateral;
              if (collateral) existingVm = { ...existingVm, collateral };
            } else {
              console.log(
                `      FluxOS did not answer on ${ipAddress}:${apiPort} — fine; the tier and collateral are yours to confirm.`
              );
              if (w?.existingVm?.collateral && !existingVm.collateral) {
                existingVm = { ...existingVm, collateral: w.existingVm.collateral };
              }
            }
          }
        }
        if (!existingVm && !w && (live.has(apiPort) || (await portInUse(ipAddress, apiPort)))) {
          console.log(
            `      ⚠ a Flux node already answers on ${ipAddress}:${apiPort}. A new node here collides with it; ` +
              "if it is yours, mark it as an existing VM instead."
          );
        }
        // Offered tiers when the operator priced some; otherwise every tier FH knows.
        // A tier that is not on the list is not a tier — it used to be accepted here and
        // rejected by validateAnswers after the last question.
        const allowed = tiers.length > 0 ? tiers : Object.keys(minimums);
        // An existing node defaults to the tier FluxOS reports, else the one its size fits.
        const existingVmRow = existingVm ? nodeVms?.find((v) => v.vmid === existingVm!.vmid) : undefined;
        const existingTier = status?.tier ?? (existingVmRow ? tierForVm(existingVmRow) : undefined);
        const tier = await askUntil(
          `      tier (${allowed.join("/")})`,
          (v) => (allowed.includes(v) ? undefined : `"${v}" is not one of: ${allowed.join(", ")}.`),
          existingTier && allowed.includes(existingTier) ? existingTier : w && allowed.includes(w.tier) ? w.tier : allowed[0]
        );
        // Only the part after the prefix is typed: the namespace is fixed, so a name
        // outside it is not a mistake the prompt can make. Validated on the WHOLE name.
        const vmName = await askUntil(
          `      VM name suffix (after "${prefix}")`,
          (v) => vmSuffixProblem(v, slots, hosts),
          w && w.vmName.toLowerCase().startsWith(prefix) ? w.vmName.slice(prefix.length) : defaultVmNameSuffix(name, slots.length + 1)
        ).then((v) => composeVmName(prefix, v));
        let lanIp = "";
        while (!lanIp) {
          const answer = await ask(
            `      LAN address — host number (e.g. 5 for ${net.base}5) or a full IP`,
            w?.lanIp.split("/")[0]
          );
          try {
            lanIp = slotLanIp(answer, net);
          } catch (e) {
            console.log(`        ${(e as Error).message}`);
          }
        }
        // Per slot, defaulted to the host's pool. Almost always the default — but a host
        // with two SSD pools has no other way to say which node lands where, and the
        // agent already honours `slot.storagePool ?? host.storageImages`.
        const storagePool = await ask("      storage pool (SSD)", w?.storagePool ?? storageImages);
        console.log(
          `    → ${lanIp}, gateway ${net.gateway}, WAN ${ipAddress}, API port ${apiPort}, storage ${storagePool}`
        );
        slots.push({
          tier,
          vmName,
          ipAddress,
          lanIp,
          gateway: net.gateway,
          apiPort,
          ...(storagePool && storagePool !== storageImages ? { storagePool } : {}),
          // Not asked, but kept: a re-run that drops a per-slot bridge leaves the slot on the
          // host's (or vmbr0), and its next provision fails "Network not present on
          // hypervisor" (prod 2026-10-04 → MT-0158 10-07: mt-185-c* lost vmbr185).
          ...(w?.network ? { network: w.network } : {}),
          ...(existingVm ? { existingVm } : {}),
        });
        // Advance from the port that was USED, not from a running count: an operator who
        // types 16157 to leave room for something else gets 16167 next, still on stride
        // and still inside the block.
        used.add(apiPort);
        nextPort = Math.max(apiPort + API_PORT_STRIDE, firstFree());
      }
    }
    for (const vm of unplaced.values()) {
      console.log(`  ⚠ ${vm.vmid} ${vm.name} was not given a slot — it is not marked, and the hub knows nothing about it.`);
    }
    let vmMemoryMb = was?.vmMemoryMb;
    const hostMb = survey?.memoryMb?.[name];
    const plan = !vmMemoryMb && hostMb ? planVmMemory(hostMb, slots.map((s) => s.tier)) : undefined;
    if (plan && hostMb) {
      // Asked, not silently applied: it changes what gets built, and an operator adding RAM
      // next week should be able to say no.
      const advice = vmMemoryAdvice(name, hostMb, plan, slots.length);
      for (const line of advice.lines) console.log(`  ${line}`);
      const answer = (await ask(`  ${advice.question}`, advice.defaultYes ? "Y" : "N")).toLowerCase();
      if (answer.startsWith("y")) vmMemoryMb = plan.vmMemoryMb as VmMemoryMb;
    }
    // The host bridge and node name are likewise never asked — carry them, or Enter-through
    // resets the bridge to vmbr0.
    hosts.push({
      name,
      ...(was?.nodeName ? { nodeName: was.nodeName } : {}),
      ...(was?.network ? { network: was.network } : {}),
      storageImages,
      storageIso,
      ...(vmMemoryMb ? { vmMemoryMb } : {}),
      slots,
    });
  }

  // Printed as WAN IP → ports, because that is the shape of the port-forward the
  // operator has to go and create. A flat range is not actionable when the slots sit
  // behind more than one public address.
  const byWan = new Map<string, number[]>();
  for (const h of hosts) for (const s of h.slots) byWan.set(s.ipAddress, [...(byWan.get(s.ipAddress) ?? []), s.apiPort]);
  if (byWan.size > 0) {
    console.log("\nThese must be reachable from outside your LAN, or Flux Hub cannot pull stats:");
    for (const [wan, ports] of byWan) console.log(`  ${wan} → ${ports.join(", ")}`);
  }

  // One round trip for every VM name at once, then only the taken ones are re-asked.
  // A name is taken when ANOTHER provider's slot has it — the hub's names are global —
  // which the prefix makes rare, but a prefix is only pinned at ingest and two wizards
  // can be running at once.
  const resp = await hub.check({ vmNames: hosts.flatMap((h) => h.slots.map((s) => s.vmName)) });
  for (const verdict of resp?.vmNames ?? []) {
    if (verdict.available) continue;
    for (const h of hosts) {
      const slot = h.slots.find((s) => s.vmName === verdict.value);
      if (!slot) continue;
      console.log(`  ${describeNameFindings({ advisory: true, vmNames: [verdict] }).blocking[0]}`);
      slot.vmName = await askUntil(
        `    new VM name suffix for the slot on ${h.name} (after "${prefix}")`,
        async (v) =>
          vmSuffixProblem(v, [], hosts) ?? (await hub.blocking({ vmNames: [composeVmName(prefix, v)] }))
      ).then((v) => composeVmName(prefix, v));
    }
  }
  hub.advise(resp);
  return hosts;
}

async function askAnswers(ctx: Ctx): Promise<Answers> {
  return withPrompts(ctx, async (ask, askUntil, askHidden) => {
    console.log("fh-toolkit init — this writes every onboarding file from your answers.\n");

    const id = await askIdentity(ctx, ask, askUntil);
    const { level, mtBaseUrl } = id;

    // Same rule as doctor: ask the hub for the live minimums, fall back to the bundled
    // table. AFTER the environment answer, so the wizard quotes the floors of the hub it
    // will onboard against.
    const liveMinimums = await cachedTierMinimums(ctx, mtBaseUrl);
    if (!liveMinimums) {
      console.log("  note: could not reach Flux Hub for live tier minimums — using this tool's bundled copy.");
    }
    const minimums = liveMinimums ?? TIER_FLOORS_CENTS;

    const proxmox = await askProxmox(ask, {}, askHidden);

    // ── Pricing, before inventory ────────────────────────────────────────────────
    // What you SELL is a business decision; what hardware you have is a stock-take.
    // Asking them in that order means the tier list exists before the slots do, so each
    // slot picks from it instead of inventing tier names the price map then has to chase.
    let tierPricesCents: Record<string, number> = {};
    let stripeSecretKey = "";
    let stripeWebhookSecret = "";
    let fluxPayoutAddress = "";
    if (level === "operator") {
      ({ tierPricesCents, stripeSecretKey, stripeWebhookSecret, fluxPayoutAddress } = await askSellingAnswers(
        ask,
        askUntil,
        minimums
      ));
    } else {
      // Said out loud, not silently skipped: a Supporter who sees nothing here cannot tell
      // whether the tool forgot to ask or decided they do not need one.
      console.log("\nStripe — skipped: a Supporter sells nothing and needs no Stripe account.");
    }
    // Foundation rewards — every level: a Supporter hosts Foundation nodes too.
    console.log("\nFoundation rewards — the Flux Foundation pays your share of node rewards to a Flux chain address of yours.");
    const rewardAddress = (
      await askUntil(
        fluxPayoutAddress
          ? "  Reward address (t1…/t3…), blank to use your Flux payout address"
          : "  Reward address (t1…/t3… from your wallet's Flux chain), blank to add later",
        (v) => {
          const t = v.trim();
          if (t === "" || isFluxTAddress(t)) return undefined;
          return looksLikeZelId(t)
            ? "that is a ZelID/SSP LOGIN address — open the wallet's Flux chain and copy its receive address (t1…)."
            : `"${t}" is not a Flux t1…/t3… address.`;
        },
        ""
      )
    ).trim();
    // Card chips are an operator thing: a Supporter has no card to put them on.
    const facilities: Facilities = level === "operator" ? await askFacilities(ask, askUntil) : {};
    const tiers = Object.keys(tierPricesCents);

    // ── Inventory, last, one host at a time ──────────────────────────────────────
    const hosts = await askHosts(ask, askUntil, {
      prefix: id.vmNamePrefix,
      tiers,
      minimums,
      survey: proxmox.survey,
      hub: hubNames(ctx, mtBaseUrl),
    });

    // A Supporter lists nothing, so `tiers` is empty above and no price was asked.
    // Selling nothing is an EMPTY price list, never a tier priced at zero: FH enforces a
    // per-tier minimum and 422s anything under it, so a 0 is not even expressible.
    const draft: Answers = {
      providerSlug: id.providerSlug,
      vmNamePrefix: id.vmNamePrefix,
      providerName: id.providerName,
      ownerAddress: id.ownerAddress,
      mtBaseUrl,
      fluxAppName: id.fluxAppName,
      hosts,
      level,
    };

    // DERIVED from the level, not asked. An Operator offers everything they declared; a
    // Supporter offers nothing. Holding slots back is a real thing to want, but it is a
    // later edit to config.env by someone who already knows why — not a question worth
    // putting in front of every first-time onboarding, where the honest default was the
    // answer every time. FH also clamps this to the live available count, so the number
    // here can never oversell.
    const counts = slotCountsByTier(draft);
    const availableSlots: Record<string, number> = {};
    for (const tier of tiers) availableSlots[tier] = counts[tier] ?? 0;
    if (tiers.length > 0) {
      console.log(
        `\nOffered for sale: ${tiers.map((t) => `${availableSlots[t]} ${t}`).join(", ")} ` +
          `(all of them — edit AGENT_LISTING_JSON in .env.operator to hold any back).`
      );
    }

    return {
      ...draft,
      providerLocation: id.providerLocation || undefined,
      providerContact: id.providerContact || undefined,
      facilities,
      selling: level === "operator",
      tierPricesCents,
      availableSlots,
      proxmoxUrl: proxmox.proxmoxUrl || undefined,
      proxmoxTokenId: proxmox.proxmoxTokenId || undefined,
      proxmoxTokenSecret: proxmox.proxmoxTokenSecret || undefined,
      stripeSecretKey: stripeSecretKey || undefined,
      stripeWebhookSecret: stripeWebhookSecret || undefined,
      fluxPayoutAddress: fluxPayoutAddress || undefined,
      rewardAddress: rewardAddress || undefined,
    };
  });
}


/**
 * Render + sign a manifest from config.env. Shared by `sign` and by `init`, which now
 * finishes the job rather than leaving the operator one undocumented command short of the
 * artifact its own closing steps told them to paste at /onboard.
 */
function signManifestFromConfig(configText: string, keyPem: string): Record<string, unknown> {
  const priv = importPrivateKeyPem(keyPem);
  let body: Record<string, unknown>;
  try {
    body = renderManifestBodyFromConfig(configText);
  } catch (e) {
    die((e as Error).message);
  }
  // The key is the source of truth for pubkey; stamp a fresh publishedAt.
  body.pubkey = publicKeyBase64FromPrivate(priv);
  body.publishedAt = new Date().toISOString();

  const parsed = ProviderManifestBody.safeParse(body);
  if (!parsed.success) die(`manifest body invalid:\n${parsed.error.message}`);

  const manifest = { ...body, signature: signManifestBody(body, priv) };
  if (!verifyManifestObject(manifest)) die("self-verification failed (internal)");
  return manifest;
}

const BODY_TEMPLATE = {
  schemaVersion: 2,
  provider: {
    slug: "your-slug",
    name: "Your Operator Name",
    location: "City, Country",
    description: "Short description shown on the marketplace card.",
    contact: "ops@example.com",
  },
  coalitionUrl: "https://your-coalition.example",
  hardware: [{ name: "pve-01" }],
  trialDays: 1,
  manualApproval: false,
  serviceFlags: {
    delegationAvailable: false,
    autoRenew: true,
    whiteLabel: false,
    sla: "99.5%",
    languages: ["en"],
    supportChannels: "email",
    dataCenters: "City, Country",
    ispSpeedMbps: 1000,
    fiber: true,
    ups: true,
    generator: false,
    dataCenter: false,
  },
  trustedSelfClaim: false,
};


// ── Shared by the per-file commands (proxmox / stripe / inventory) and `level` ──────────

/** Everything the per-file commands read from an operator directory. */
interface OperatorDir {
  dir: string;
  configPath: string;
  configText: string;
  env: Record<string, string>;
  secretsPath: string;
  secretsText: string | undefined;
  operatorPath: string;
  operatorText: string | undefined;
  inventoryPath: string;
  /** What to call the inventory file in output — its path relative to the dir, plus how it was found. */
  inventoryLabel: string;
  inventoryText: string | undefined;
  /** Declared slots per tier from the inventory; `availableSlots` derives from it. */
  slotCounts: Record<string, number>;
  /** data/inventory.json as `HostAnswer`s, for re-run defaults. Empty when absent or unreadable. */
  currentHosts: HostAnswer[];
}

/**
 * The stock-take as the file on disk has it. Tolerant of the fields the agent ignores
 * and of an older hand-written layout: a row the wizard cannot re-offer as a default is
 * simply not offered, never a refusal — `doctor` is the linter.
 */
export function hostsFromInventory(inventoryText: string): HostAnswer[] {
  let raw: unknown;
  try {
    raw = JSON.parse(inventoryText);
  } catch {
    return [];
  }
  const rows = normalizeInventory(raw) ?? [];
  const hosts: HostAnswer[] = [];
  for (const r of rows as Array<Record<string, unknown>>) {
    if (typeof r.name !== "string") continue;
    const slots: SlotAnswer[] = [];
    for (const sl of (Array.isArray(r.slots) ? r.slots : []) as Array<Record<string, unknown>>) {
      if (typeof sl.vmName !== "string" || typeof sl.tier !== "string") continue;
      slots.push({
        tier: sl.tier,
        vmName: sl.vmName,
        ipAddress: typeof sl.ipAddress === "string" ? sl.ipAddress : "",
        lanIp: typeof sl.lanIp === "string" ? sl.lanIp : "",
        gateway: typeof sl.gateway === "string" ? sl.gateway : "",
        apiPort: typeof sl.apiPort === "number" ? sl.apiPort : 0,
        ...(typeof sl.network === "string" && sl.network !== r.network ? { network: sl.network } : {}),
        ...(typeof sl.storagePool === "string" && sl.storagePool !== r.storageImages ? { storagePool: sl.storagePool } : {}),
        ...((): { existingVm?: ExistingVm } => {
          const ev = ExistingVm.safeParse(sl.existingVm);
          return ev.success ? { existingVm: ev.data } : {};
        })(),
      });
    }
    hosts.push({
      name: r.name,
      ...(typeof r.nodeName === "string" && r.nodeName !== r.name ? { nodeName: r.nodeName } : {}),
      ...(typeof r.network === "string" ? { network: r.network } : {}),
      storageImages: typeof r.storageImages === "string" ? r.storageImages : "",
      storageIso: typeof r.storageIso === "string" ? r.storageIso : "",
      ...((): { vmMemoryMb?: VmMemoryMb } => {
        const vm = VmMemoryMb.safeParse(r.vmMemoryMb);
        return vm.success && r.vmMemoryMb !== undefined ? { vmMemoryMb: vm.data } : {};
      })(),
      slots,
    });
  }
  return hosts;
}

/**
 * The inventory file the AGENT reads, resolved from `.env.operator` + compose.yaml — see
 * `inventory-source.ts`. `label` is what to print; `relPath` is where to read/write.
 */
function locateInventory(dir: string): { relPath: string; label: string; inlineText?: string } {
  const operatorPath = join(dir, ".env.operator");
  const operator = existsSync(operatorPath) ? parseConfigEnv(readFileSync(operatorPath, "utf8")) : undefined;
  const composePath = ["compose.yaml", "compose.yml", "docker-compose.yml"].map((f) => join(dir, f)).find((p) => existsSync(p));
  const compose = composePath ? readFileSync(composePath, "utf8") : undefined;
  const src = resolveInventorySource(operator, compose, (rel) => existsSync(join(dir, rel)));
  if (src.kind === "inline") return { relPath: "data/inventory.json", label: src.label, inlineText: src.text };
  return { relPath: src.relPath, label: src.label };
}

function readOperatorDir(cmd: string, dir: string): OperatorDir {
  const configPath = join(dir, "config.env");
  if (!existsSync(configPath)) {
    die(`${configPath} not found — run \`fh-toolkit slug\` first (or \`init\`), or pass --dir.`);
  }
  const configText = readFileSync(configPath, "utf8");
  const secretsPath = join(dir, "secrets.env");
  const operatorPath = join(dir, ".env.operator");
  const inv = locateInventory(dir);
  const inventoryPath = join(dir, inv.relPath);
  const inventoryText = inv.inlineText ?? (existsSync(inventoryPath) ? readFileSync(inventoryPath, "utf8") : undefined);
  const currentHosts = inventoryText !== undefined ? hostsFromInventory(inventoryText) : [];
  const slotCounts: Record<string, number> = {};
  for (const h of currentHosts) for (const sl of h.slots) slotCounts[sl.tier] = (slotCounts[sl.tier] ?? 0) + 1;
  void cmd;
  return {
    dir,
    configPath,
    configText,
    env: parseConfigEnv(configText),
    secretsPath,
    secretsText: existsSync(secretsPath) ? readFileSync(secretsPath, "utf8") : undefined,
    operatorPath,
    operatorText: existsSync(operatorPath) ? readFileSync(operatorPath, "utf8") : undefined,
    inventoryPath,
    inventoryLabel: inv.relPath,
    inventoryText,
    slotCounts,
    currentHosts,
  };
}

/**
 * The identity half of `Answers`, read back out of config.env — what the per-file
 * renderers need when they run without the wizard's answers in hand.
 */
/** `facilitiesFromEnv`, with a malformed value reported the way every config.env fault is. */
function readFacilities(env: Record<string, string>): Facilities {
  try {
    return facilitiesFromEnv(env);
  } catch (e) {
    die((e as Error).message);
  }
}

function answersFromConfig(od: OperatorDir, hosts: HostAnswer[] = []): Answers {
  const env = od.env;
  const appName = env.COALITION_URL?.match(/^https:\/\/([^./]+)\.app\.runonflux\.io\/?$/)?.[1];
  return {
    providerSlug: env.PROVIDER_SLUG ?? "",
    vmNamePrefix: env.PROVIDER_VM_PREFIX ?? "",
    providerName: env.PROVIDER_NAME ?? "",
    providerLocation: env.PROVIDER_LOCATION || undefined,
    providerContact: env.PROVIDER_CONTACT || undefined,
    facilities: readFacilities(env),
    ownerAddress: env.OWNER_ADDRESS ?? "",
    mtBaseUrl: env.MT_BASE_URL ?? "",
    fluxAppName: appName ?? "",
    mtPubkey: env.MT_PUBKEY || undefined,
    hosts,
    level: readLevel(od.configText),
    tierPricesCents: readTierPrices(od.configText),
  };
}

/** Write `after` over `path`, keeping the previous bytes as `.bak`. Returns whether anything changed. */
function writeWithBackup(path: string, before: string | undefined, after: string, mode = 0o600): boolean {
  if (before === after) return false;
  if (before !== undefined) writeFileSync(`${path}.bak`, before, { mode });
  writeFileSync(path, after, { mode });
  return true;
}

/**
 * Re-sign manifest.json in place after a manifest FIELD changed in config.env, when the
 * key is here; otherwise say that the manifest is stale. Shared by `slug` and
 * `inventory`, the two commands whose edits would otherwise go stale silently.
 */
function resignAfterConfigChange(dir: string, configText: string, wrote: string[]): void {
  const manifestPath = join(dir, "manifest.json");
  const keyPath = join(dir, "manifest-key.pem");
  if (!existsSync(manifestPath)) return;
  if (existsSync(keyPath)) {
    const manifest = signManifestFromConfig(configText, readFileSync(keyPath, "utf8"));
    writeFileSync(`${manifestPath}.bak`, readFileSync(manifestPath, "utf8"), { mode: 0o600 });
    writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + "\n", { mode: 0o600 });
    wrote.push("manifest.json (re-signed)");
  } else {
    console.log(`\n⚠ ${manifestPath} is now stale and ${keyPath} is not here to re-sign it — run \`fh-toolkit sign\` where the key is.`);
  }
}

/**
 * `--price <tier>=<dollars>`, repeatable, in DOLLARS — the scripted twin of the price
 * prompts, spelled the same way for `level` and `stripe`.
 */
function parsePriceFlags(args: string[]): Record<string, number> {
  const cliPrices: Record<string, number> = {};
  for (let i = 0; i < args.length; i++) {
    if (args[i] !== "--price") continue;
    const spec = args[i + 1];
    if (!spec || !spec.includes("=")) die("--price takes <tier>=<dollars>, e.g. --price cumulus=25");
    const [tier, dollars] = spec.split("=", 2) as [string, string];
    if (!/^\$?\d+(\.\d{1,2})?$/.test(dollars.trim())) {
      die(`--price ${tier}: "${dollars}" is not an amount in dollars.`);
    }
    cliPrices[tier] = Math.round(Number(dollars.replace("$", "")) * 100);
  }
  return cliPrices;
}

/** Below-floor and unknown-tier prices are refused BEFORE anything is written. */
function refuseBadPrices(cliPrices: Record<string, number>, minimums: Record<string, number>): void {
  for (const [tier, cents] of Object.entries(cliPrices)) {
    const floor = minimums[tier];
    if (floor === undefined) die(`--price ${tier}: unknown tier. Flux Hub knows ${Object.keys(minimums).join(", ")}.`);
    if (cents < floor) {
      die(
        `--price ${tier}: $${(cents / 100).toFixed(2)} is below the $${(floor / 100).toFixed(2)} ` +
          "floor Flux Hub enforces. Nothing was written."
      );
    }
  }
}

/** Print a selling plan the way `level` always has: one line per edit, warnings after. */
function printPlan(plan: LevelChange): void {
  for (const e of plan.configEdits) console.log(`  config.env    ${e}`);
  for (const e of plan.secretsEdits) console.log(`  secrets.env   ${e}`);
  for (const e of plan.operatorEdits) console.log(`  .env.operator ${e}`);
  for (const w of plan.warnings) console.log(`\n  ⚠️  ${w}`);
}

/** Apply a plan to disk — backups first — and report which files changed. */
function applyPlan(od: OperatorDir, plan: LevelChange): string[] {
  const wrote: string[] = [];
  if (writeWithBackup(od.configPath, od.configText, plan.configText)) wrote.push("config.env");
  if (writeWithBackup(od.secretsPath, od.secretsText, plan.secretsText)) wrote.push("secrets.env");
  if (plan.operatorText !== undefined && writeWithBackup(od.operatorPath, od.operatorText, plan.operatorText)) {
    wrote.push(".env.operator");
  }
  return wrote;
}

/**
 * A fresh secrets.env for `stripe` to add its block to: the same skeleton `init`
 * writes, with MANIFEST_KEY from the key on disk and a generated SESSION_SECRET.
 */
function freshSecretsEnv(od: OperatorDir): string {
  const keyPath = join(od.dir, "manifest-key.pem");
  const manifestKey = existsSync(keyPath) ? Buffer.from(readFileSync(keyPath, "utf8"), "utf8").toString("base64") : undefined;
  return renderSecretsEnv(answersFromConfig(od), {
    includeStripe: false,
    manifestKey,
    sessionSecret: randomBytes(32).toString("hex"),
  });
}

/** What `doctor --check-proxmox` found missing from the token's role, and where. */
interface RoleFix {
  url: string;
  privs: string[];
}

/**
 * Offer to add what the FluxHubAgent role lacks — only to a person at a terminal, only on
 * a yes, with the root password asked once and kept nowhere. `diagnose` never calls this:
 * it stays read-only. A no (or no terminal) prints the one line to run instead.
 */
async function offerRoleFix(ctx: Ctx, fix: RoleFix): Promise<boolean> {
  const line = roleAppendCommand(fix.privs);
  if (!canOffer(ctx, undefined)) {
    console.log(`\nTo fix the role, run on any node of the cluster (as root):\n  ${line}`);
    return false;
  }
  return withPrompts(ctx, async (ask, _askUntil, askHidden) => {
    console.log(`\nThe FluxHubAgent role at ${fix.url} is missing: ${fix.privs.join(", ")}.`);
    const yes = (await ask("Add it now? Needs the Proxmox root password once, never saved (y/N)", "N")).toLowerCase();
    if (!yes.startsWith("y")) {
      console.log(`Not changed. To do it yourself, run on any node of the cluster (as root):\n  ${line}`);
      return false;
    }
    const username = await ask("  Proxmox admin login", "root@pam");
    const prompt = `  Password for ${username}`;
    const password = (await askHidden(prompt)) ?? (await ask(prompt));
    try {
      await addAgentRolePrivs(fix.url, { username, password }, fix.privs);
    } catch (e) {
      console.log(`  ✗ ${(e as Error).message}\n  Run it yourself instead (as root, any node):\n  ${line}`);
      return false;
    }
    console.log(
      `  ✓ added ${fix.privs.join(", ")} to FluxHubAgent. On a cluster that covers every node; ` +
        `a standalone host needs its own run. Run \`fh-toolkit doctor --check-proxmox\` again to confirm.`
    );
    return true;
  });
}

/** The complete per-host Proxmox logins in `.env.operator`, for standalone hosts. */
function hostEndpoints(operator: Record<string, string>): Array<{ suffix: string; creds: ProxmoxCreds }> {
  return Object.entries(parseHostEndpoints(operator)).flatMap(([suffix, creds]) =>
    credsComplete(creds) ? [{ suffix, creds }] : []
  );
}

/** Every `doctor` check, shared with `diagnose`. Probe chatter goes to `log`; the caller reports. */
async function runDoctorChecks(
  ctx: Ctx,
  dir: string,
  checks: { stripe: boolean; proxmox: boolean; hub: boolean },
  log: (line: string) => void = console.log,
): Promise<{ report: DoctorReport; survey?: ProxmoxSurvey; roleFixes: RoleFix[] }> {
  let survey: ProxmoxSurvey | undefined;
  const roleFixes: RoleFix[] = [];
  // The runbook's "which value must match where" table, executed. File-level by
  // DEFAULT: no network, no secrets held. Two opt-in flags cross that line on
  // purpose — `--check-stripe` and `--check-proxmox` — because the two failures
  // that cost the most (wrong Stripe account, spinning storage) are invisible to
  // any amount of file comparison. Without a flag, nothing here leaves the disk.
  const read = (f: string): string | undefined => {
    const p = join(dir, f);
    return existsSync(p) ? readFileSync(p, "utf8") : undefined;
  };
  // The inventory is wherever the AGENT reads it — AGENT_INVENTORY_JSON / AGENT_INVENTORY_PATH
  // through the compose mounts — not a layout doctor assumes (inventory-source.ts).
  const invSrc = locateInventory(dir);
  const inventory = invSrc.inlineText ?? read(invSrc.relPath);
  const configText = read("config.env");
  // Price rules come from MT itself when we can reach it — the minimum is MT's to
  // set, and a copy in this repo is only a fallback. MT_BASE_URL is read from the
  // operator's own config so no flag is needed.
  const mtBaseUrl = configText ? parseConfigEnv(configText).MT_BASE_URL : undefined;
  const tierMinimums = mtBaseUrl ? ((await cachedTierMinimums(ctx, mtBaseUrl)) ?? undefined) : undefined;
  // Same bargain as the tier fetch: one credential-free GET-shaped call to the hub
  // named in config.env, fail-soft. Asked with `self` so the provider's own registered
  // names do not come back as "taken"; what does come back is a collision with someone
  // else — the one thing no file on this disk can know.
  const nameCheck = mtBaseUrl && configText ? await checkNames(mtBaseUrl, nameCheckRequestForConfig(configText, inventory), ctx.fetch ?? fetch) : undefined;
  const report = runDoctor({
    configEnv: configText,
    secretsEnv: read("secrets.env"),
    envOperator: read(".env.operator"),
    inventoryJson: inventory,
    inventoryLabel: invSrc.label,
    manifestJson: read("manifest.json"),
    tierMinimums,
    nameCheck,
  });
  // Silence about the inventory read as "checked" in the 2026-09-19 case: the file
  // sat under config/ and every inventory rule was skipped without a word.
  if (inventory === undefined) {
    report.unproven = [...(report.unproven ?? []), `inventory: nothing at ${invSrc.label} — hosts, slot names, storage and listing counts unchecked`];
  }
  if (mtBaseUrl && configText && nameCheck === null) {
    report.unproven = [...(report.unproven ?? []), `name check: could not reach ${mtBaseUrl} — slug, prefix and VM names unchecked against the hub`];
  }
  // Opt-in, because it is the only check that puts a secret in memory and the only
  // one that talks to a third party. Everything it does is a read-only GET. It
  // catches what no file can: a well-formed config wired to the WRONG Stripe
  // account, which fails only after a customer has paid.
  if (checks.stripe) {
    const secretsText = read("secrets.env");
    const operatorText = read(".env.operator");
    const secrets = secretsText ? parseConfigEnv(secretsText) : {};
    const operator = operatorText ? parseConfigEnv(operatorText) : {};
    const stripeSecretKey = secrets.STRIPE_SECRET_KEY || operator.STRIPE_SECRET_KEY;
    const coalitionUrl = configText ? parseConfigEnv(configText).COALITION_URL : undefined;
    if (!stripeSecretKey) {
      log("--check-stripe: no STRIPE_SECRET_KEY in secrets.env or .env.operator — skipped.\n");
    } else if (!coalitionUrl) {
      log("--check-stripe: no COALITION_URL in config.env — skipped.\n");
    } else {
      report.findings.push(
        ...(await probeStripeWiring({ stripeSecretKey, coalitionUrl, mtBaseUrl }))
      );
      // "(live)" read as LIVE MODE next to an rk_test_ key; say what was actually
      // done — the API was reached — and which mode the key selects.
      const mode = /^(rk|sk)_test_/.test(stripeSecretKey) ? "test mode" : "live mode";
      report.filesChecked.push(`stripe API reached, ${mode}`);
    }
  }
  // Same opt-in bargain as --check-stripe: file-level doctor stays credential-free
  // and offline, and this flag is how you ask for the one thing no file can answer —
  // whether the token in .env.operator actually works, and whether the storage it
  // names spins. `init` runs these at the moment the token is typed; this is for
  // re-runs, and for an operator who filled the files in by hand.
  if (checks.proxmox) {
    const operatorText = read(".env.operator");
    const operator = operatorText ? parseConfigEnv(operatorText) : {};
    const url = operator.PROXMOX_URL;
    const tokenId = operator.PROXMOX_TOKEN_ID;
    const tokenSecret = operator.PROXMOX_TOKEN_SECRET;
    if (!url || !tokenId || !tokenSecret) {
      log("--check-proxmox: .env.operator is missing PROXMOX_URL / _TOKEN_ID / _TOKEN_SECRET — skipped.\n");
    } else {
      const endpoints: Array<{ label: string; creds: ProxmoxCreds }> = [
        { label: "", creds: { url, tokenId, tokenSecret } },
        // Standalone hosts with their own login (an incomplete set is lintHostProxmox's finding).
        ...hostEndpoints(operator).map(({ suffix, creds }) => ({ label: `${suffix}: `, creds })),
      ];
      for (const { label, creds } of endpoints) {
        const probe = await probeProxmox(creds);
        survey = mergeSurveys(survey, probe.survey);
        log(`proxmox API — ${label}${creds.url}`);
        log(formatProbe(probe.checks) + "\n");
        noteUnproven(report, "proxmox", probe.checks);
        for (const check of probe.checks) {
          if (check.status !== "fail") continue;
          report.findings.push({
            severity: check.advisory ? "warning" : "error",
            rule: check.advisory ? "PROXMOX_CHECK_ADVISORY" : "PROXMOX_CHECK_FAILED",
            file: ".env.operator",
            message: `${label}${check.name}: ${check.detail}`,
          });
        }
        if (probe.missingPrivs?.length) roleFixes.push({ url: creds.url, privs: probe.missingPrivs });
        // The lines named PVE31 must reach a node that is called that, or every job for it fails.
        if (label && probe.survey && !probe.survey.nodes.some((n) => `${hostEnvSuffix(n)}: ` === label)) {
          report.findings.push({
            severity: "error",
            rule: "HOST_PROXMOX_WRONG_NODE",
            file: ".env.operator",
            message: `${label}${creds.url} has no node by that name (it has ${probe.survey.nodes.join(", ") || "none"}).`,
          });
        }
      }
      // The storage the operator actually configured, judged. This is the check that
      // exists because a `local-lvm` default on a WD Red provisions fine and then
      // fails every benchmark with nothing in any log to say why.
      // Same default as the agent (agent/src/config.ts): unset means `local`.
      const importStore = operator.PROXMOX_STORAGE_IMPORT || "local";
      const storages = survey?.storages ?? {};
      const { judged, skipped } = nodesToJudge(Object.keys(storages), inventory, {
        images: operator.PROXMOX_STORAGE_IMAGES,
        iso: operator.PROXMOX_STORAGE_ISO,
      });
      if (skipped.length > 0) log(`storage checks: not in your inventory, so not judged: ${skipped.join(", ")}\n`);
      for (const { node, images, iso } of judged) {
        const options = storages[node] ?? [];
        for (const pool of images) {
          const chosen = options.find((o) => o.id === pool);
          if (chosen?.rotational === true) {
            report.findings.push({
              severity: "error",
              rule: "DOC_DEFAULT_STORAGE_IS_HDD",
              file: ".env.operator",
              message:
                `Images storage "${pool}" is ROTATIONAL on ${node} (${chosen.why}) — ` +
                `nodes provision fine and then fail every benchmark, with no visible cause.`,
            });
          }
        }
        // Can each storage hold what it was named for? Proxmox states this outright, so
        // it is knowable rather than guessed — and the ISO half went unchecked until an
        // operator set it to `local-lvm` (LVM-thin, no ISO content) and lost two
        // provisions to a pydantic error on an empty `iso_name`, four hours downstream.
        for (const [name, id, need] of [
          ["PROXMOX_STORAGE_ISO", iso, "iso"],
          ...images.map((pool) => ["Images storage", pool, "images"] as const),
          // The third storage arcane-mage validates. Unchecked until 2026-10-05, when an
          // operator's provision failed "Storage type missing on hypervisor" with ISO and
          // images both passing here.
          ["PROXMOX_STORAGE_IMPORT", importStore, "import"],
        ] as const) {
          const problem = storageContentProblem(id ?? "", options, need);
          if (problem) {
            report.findings.push({
              severity: "error",
              rule: "STORAGE_CANNOT_HOLD_CONTENT",
              file: ".env.operator",
              message: `${name} on ${node}: ${problem}`,
            });
          }
        }
      }
      report.filesChecked.push("proxmox API reached");
    }
  }
  // The third opt-in probe, and the only one that proves a KEY rather than a
  // configuration. It exists because every passive signal an operator has is
  // key-blind: Flux Hub's stats pull is unauthenticated, so a Coalition holding a
  // dead credential presents exactly as a healthy one until a customer's checkout
  // fails. See hub-probe.ts for what is provable from here and what is not.
  if (checks.hub) {
    const secretsText = read("secrets.env");
    const operatorText = read(".env.operator");
    const secrets = secretsText ? parseConfigEnv(secretsText) : {};
    const operator = operatorText ? parseConfigEnv(operatorText) : {};
    const config = configText ? parseConfigEnv(configText) : {};
    if (!mtBaseUrl) {
      log("--check-hub: no MT_BASE_URL in config.env — skipped.\n");
    } else {
      const probe = await probeHub({
        mtBaseUrl,
        coalitionUrl: config.COALITION_URL,
        // Phase E step 4: the bearers are gone; the signature is what doctor proves.
        manifestKey: secrets.MANIFEST_KEY || operator.MANIFEST_KEY,
        providerSlug: config.PROVIDER_SLUG,
        localPubkey: read("manifest-pubkey.txt"),
        localManifestJson: read("manifest.json"),
      });
      log(`hub API — ${mtBaseUrl}`);
      log(formatProbe(probe.checks) + "\n");
      noteUnproven(report, "hub", probe.checks);
      report.findings.push(...probe.findings);
      report.filesChecked.push("hub API reached");
    }
  }
  // The wrapper is the one piece of an operator's setup that lives OUTSIDE every file
  // this command reads, so nothing else can catch it. It is checked here rather than
  // on every command because a line that says "fine" every time is a line nobody reads.
  const wrapper = wrapperStatus(process.env);
  if (wrapper.state !== "current") {
    report.findings.push({
      severity: "warning",
      rule: wrapper.state === "stale" ? "WRAPPER_STALE" : "WRAPPER_UNKNOWN",
      file: "~/.fh-toolkit.sh",
      message: `${wrapper.message}. ${wrapper.fix} reinstalls it.`,
      // The convention for a fix-bearing finding: the summary IS the instruction,
      // because that headline is what closes the report and is the next thing typed.
      summary: `run \`${wrapper.fix}\``,
      fix: wrapper.fix,
    });
  }
  return { report, survey, roleFixes };
}

export async function runCommand(cmd: string | undefined, args: string[], ctx: Ctx): Promise<number> {
  switch (cmd) {
    case "coalition-keygen": {
      rejectUnknownFlags("coalition-keygen", args, ["--out"]);
      // Operator-held custody for the Phase D Coalition signing key. The DEFAULT path
      // is not this command: MT auto-issues a Coalition keypair at first ingest and
      // hands the operator the private half once.
      // This exists for the operator who would rather MT never saw the private key at
      // all, and for backfilling a provider onboarded before auto-issue existed.
      //
      // Unlike `keygen`, this key is NOT a permanent identity — it is rotatable by
      // definition (an admin re-pins the new pubkey), so there is no --force guard and
      // no .env backfill. It prints to stdout and writes nothing by default, because
      // the value's destination is a Flux app env var, not a file on this machine.
      const { publicKeyBase64, privateKey } = generateEd25519();
      const out = flag(args, "--out");
      const secret = Buffer.from(exportPrivateKeyPem(privateKey), "utf8").toString("base64");
      if (out) {
        writeFileSync(join(out, "coalition-key.pem"), exportPrivateKeyPem(privateKey), { mode: 0o600 });
        console.log(`Wrote ${join(out, "coalition-key.pem")} (KEEP SECRET).`);
      }
      console.log("COALITION_SIGNING_KEY (SECRET — paste into your Coalition's env):");
      console.log(secret);
      console.log("\nPublic key — send THIS to MT, and ask an admin to pin it on your provider:");
      console.log(publicKeyBase64);
      console.log(
        "\nOrder matters: MT must pin the public key BEFORE you set COALITION_SIGNING_KEY " +
          "and redeploy, or your Coalition signs with a key MT cannot verify and its reports 401."
      );
      return 0;
    }
    case "keygen": {
      rejectUnknownFlags("keygen", args, ["--dir", "--out"], ["--force"]);
      const dir = dirFlag(args);
      const keyPath = join(dir, "manifest-key.pem");
      // Your signing key is a ONCE-EVER identity: MT pins its public half at first
      // ingest, so silently overwriting it orphans the operator with no error
      // anywhere — the manifest simply stops matching what MT holds. Refusing costs
      // three lines; the alternative is unrecoverable.
      if (existsSync(keyPath) && !args.includes("--force")) {
        die(
          `${keyPath} already exists. This key is your PERMANENT identity — MT pinned its ` +
            `public half at first ingest, and replacing it means re-onboarding. ` +
            `Pass --force only if you are deliberately rotating it.`
        );
      }
      const { publicKeyBase64, privateKey } = generateEd25519();
      writeFileSync(keyPath, exportPrivateKeyPem(privateKey), { mode: 0o600 });
      writeFileSync(join(dir, "manifest-pubkey.txt"), publicKeyBase64 + "\n", { mode: 0o600 });
      // The documented order is keygen THEN init, and `init` now REFUSES without a key —
      // so on a first run there is no .env.operator here yet and this is a no-op ("no-file").
      // It still earns its place for the ROTATION path (`keygen --force` beside files that
      // already exist). Only ever fills an EMPTY slot: a non-empty one is a deliberate pin,
      // and silently repointing it is how a rotation loses the old key.
      const backfilled = backfillManifestPubkey(join(dir, ".env.operator"), publicKeyBase64);
      console.log(`Wrote ${keyPath} (KEEP SECRET — this signs your manifest).`);
      console.log(`Public key (manifest "pubkey", also saved to manifest-pubkey.txt):\n${publicKeyBase64}`);
      if (backfilled === "filled") {
        console.log("Also filled MANIFEST_PUBKEY in .env.operator (fh-agent doctor pins against it).");
      } else if (backfilled === "already-set") {
        console.log(
          "note: .env.operator already pins a MANIFEST_PUBKEY — left as-is. If you are ROTATING, " +
            "update it by hand and re-onboard: MT still holds the old public half."
        );
      }
      return 0;
    }
    case "slug": {
      // Who you are and which hub you are on — the identity block of `init`, on its own.
      // Two uses: BEFORE `init` (a fresh directory gets a config.env with the identity
      // filled in and the rest blank, so the slug and VM prefix can be settled with the
      // hub before any hardware is typed in), and AFTER it (re-check the names, move
      // between staging and production, fix a display name — without re-answering the
      // whole wizard). The hub checks are the same ones `init` makes.
      rejectUnknownFlags("slug", args, ["--dir"], ["--force"]);
      const dir = dirFlag(args);
      const force = args.includes("--force");
      const configPath = join(dir, "config.env");
      const existing = existsSync(configPath) ? readFileSync(configPath, "utf8") : undefined;
      const env = existing ? parseConfigEnv(existing) : {};
      const defaults: IdentityDefaults = existing
        ? {
            slugLocked: !force,
            mtBaseUrl: env.MT_BASE_URL,
            level: readLevel(existing),
            providerSlug: env.PROVIDER_SLUG,
            vmNamePrefix: env.PROVIDER_VM_PREFIX,
            providerName: env.PROVIDER_NAME,
            // Present = skipped. These are not this command's business once set; an
            // empty location/contact is a real answer, so "" counts as present.
            providerLocation: env.PROVIDER_LOCATION ?? "",
            providerContact: env.PROVIDER_CONTACT ?? "",
            ownerAddress: env.OWNER_ADDRESS,
            // COALITION_URL is never rewritten here; any non-empty value skips the question.
            fluxAppName: env.COALITION_URL ? (env.COALITION_URL.match(/^https:\/\/([^.]+)\.app\.runonflux\.io/)?.[1] ?? "kept") : undefined,
          }
        : {};

      console.log(
        existing
          ? `fh-toolkit slug — ${configPath} exists; Enter keeps each current value.\n`
          : "fh-toolkit slug — settles who you are with Flux Hub; `init` fills in the rest.\n"
      );
      const id = await withPrompts(ctx, (ask, askUntil) => askIdentity(ctx, ask, askUntil, defaults));

      if (!existing) {
        // A config.env with the identity in it and the stock-take blank. `doctor` reads
        // the blanks as "not yet filled"; `init --force` or the per-file commands finish it.
        const mtPubkey = await fetchMtPubkey(id.mtBaseUrl, ctx.fetch ?? fetch);
        const text = renderConfigEnv({
          providerSlug: id.providerSlug,
          vmNamePrefix: id.vmNamePrefix,
          providerName: id.providerName,
          providerLocation: id.providerLocation || undefined,
          providerContact: id.providerContact || undefined,
          ownerAddress: id.ownerAddress,
          mtBaseUrl: id.mtBaseUrl,
          fluxAppName: id.fluxAppName,
          mtPubkey,
          hosts: [],
          level: id.level,
          tierPricesCents: {},
        });
        mkdirSync(dir, { recursive: true });
        writeFileSync(configPath, text, { mode: 0o600 });
        console.log(`\nWrote ${configPath} (identity only — HOSTS and TIER_PRICES_JSON are blank).`);
        console.log("Next: fh-toolkit keygen (if not done), then fh-toolkit init --force to fill in the rest.");
        return 0;
      }

      // Existing: patch the four identity keys in place, nothing else.
      const changes: Array<[key: string, from: string | undefined, to: string]> = [];
      const want = (key: string, to: string): void => {
        if ((env[key] ?? "") !== to) changes.push([key, env[key], to]);
      };
      want("MT_BASE_URL", id.mtBaseUrl);
      want("PROVIDER_SLUG", id.providerSlug);
      want("PROVIDER_VM_PREFIX", id.vmNamePrefix);
      want("PROVIDER_NAME", id.providerName);
      if (changes.length === 0) {
        console.log("\nNothing to change — config.env already says exactly this.");
        return 0;
      }
      const manifestPath = join(dir, "manifest.json");
      if (changes.some(([k, from]) => k === "PROVIDER_VM_PREFIX" && from) && existsSync(manifestPath)) {
        console.log(
          "\n⚠ PROVIDER_VM_PREFIX is pinned by the hub at first ingest. If this manifest was already\n" +
            "  ingested, the hub will refuse the new prefix — a pinned prefix cannot be changed."
        );
      }
      let text = existing;
      for (const [key, , to] of changes) {
        text = upsertEnvLine(text, key, to, key === "PROVIDER_VM_PREFIX"
          ? ["PROVIDER_VM_PREFIX — every VM name you declare starts with this (e.g. mt-). Pinned by",
             "Flux Hub at first ingest and cannot be changed afterwards."]
          : []);
      }
      // MT_PUBKEY is per-hub: a move between staging and production needs the other hub's
      // key, or checkout returns 401 forever with nothing else saying why.
      if (changes.some(([k]) => k === "MT_BASE_URL")) {
        text = upsertEnvLine(text, "MT_PUBKEY", await fetchMtPubkey(id.mtBaseUrl, ctx.fetch ?? fetch));
      }
      writeFileSync(`${configPath}.bak`, existing, { mode: 0o600 });
      writeFileSync(configPath, text, { mode: 0o600 });
      const wrote = ["config.env"];

      // The slug, prefix and name are manifest fields, so a signed manifest is stale the
      // moment they change. Re-sign in place when the key is here; `doctor` names it
      // otherwise. (A hub move changes no manifest field — it is not signed over.)
      const manifestFields = changes.some(([k]) => k !== "MT_BASE_URL");
      const keyPath = join(dir, "manifest-key.pem");
      if (manifestFields && existsSync(manifestPath)) {
        if (existsSync(keyPath)) {
          const manifest = signManifestFromConfig(text, readFileSync(keyPath, "utf8"));
          writeFileSync(`${manifestPath}.bak`, readFileSync(manifestPath, "utf8"), { mode: 0o600 });
          writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + "\n", { mode: 0o600 });
          wrote.push("manifest.json (re-signed)");
        } else {
          console.log(`\n⚠ ${manifestPath} is now stale and ${keyPath} is not here to re-sign it — run \`fh-toolkit sign\` where the key is.`);
        }
      }
      console.log(`\nWrote ${wrote.join(", ")} (previous versions kept as *.bak)`);
      for (const [key, from, to] of changes) console.log(`  ${key}: ${from ?? "(unset)"} → ${to}`);
      if (manifestFields) {
        console.log(`\nNext: paste manifest.json at ${id.mtBaseUrl}/onboard and sign with your owner wallet.`);
      }
      return 0;
    }
    case "proxmox": {
      // The Proxmox block of `init`, on its own: the three PROXMOX_* credentials in
      // .env.operator — the AGENT's file, the only one the agent reads. Before `init`
      // it renders a fresh .env.operator from config.env's identity (storage lines blank
      // until `inventory`); afterwards it patches the three lines in place. The token
      // is probed here, where the operator can fix it, exactly as `init` does.
      rejectUnknownFlags("proxmox", args, ["--dir", "--host", "--url", "--token-id", "--token-secret"], ["--no-probe", "--yes"]);
      const od = readOperatorDir("proxmox", dirFlag(args));
      const opEnv = od.operatorText !== undefined ? parseConfigEnv(od.operatorText) : {};
      const yes = args.includes("--yes");

      // `--host pve31`: a standalone host's own three lines, instead of the plain ones.
      const hostFlag = flag(args, "--host");
      const keys = hostFlag
        ? hostEnvKeys(hostFlag)
        : { url: "PROXMOX_URL", tokenId: "PROXMOX_TOKEN_ID", tokenSecret: "PROXMOX_TOKEN_SECRET" };
      if (hostFlag && od.operatorText === undefined) {
        die(`${od.operatorPath} not found — run \`fh-toolkit proxmox\` for your first host, then \`--host ${hostFlag}\`.`);
      }
      const cur = { url: opEnv[keys.url], tokenId: opEnv[keys.tokenId], tokenSecret: opEnv[keys.tokenSecret] };
      // The login must reach a node called that, or every job for it fails.
      const wrongNode = (survey: ProxmoxSurvey | undefined): string | null =>
        hostFlag && survey && !survey.nodes.includes(hostFlag)
          ? `that Proxmox has no node called ${hostFlag} (it has ${survey.nodes.join(", ") || "none"}). --host takes the node name Proxmox shows.`
          : null;

      let url: string;
      let tokenId: string;
      let tokenSecret: string;
      const flagUrl = flag(args, "--url");
      if (flagUrl !== undefined || flag(args, "--token-id") !== undefined || flag(args, "--token-secret") !== undefined) {
        // Scripted: every flag is optional and the current file fills the gaps.
        url = flagUrl ?? cur.url ?? "";
        tokenId = flag(args, "--token-id") ?? cur.tokenId ?? "";
        tokenSecret = flag(args, "--token-secret") ?? cur.tokenSecret ?? "";
        if (!url || !tokenId || !tokenSecret) die("--url, --token-id and --token-secret are all needed (or already in .env.operator).");
        if (!args.includes("--no-probe")) {
          console.log("Verifying the token…");
          const probe = await probeProxmox({ url, tokenId, tokenSecret });
          console.log(formatProbe(probe.checks));
          const wrong = wrongNode(probe.survey);
          if (wrong && !yes) die(`${wrong} Nothing written.`);
          if (!probe.ok && !yes) die("the token did not verify — nothing written. Fix it, or pass --yes to write it anyway.");
        }
      } else {
        console.log(
          hostFlag
            ? `fh-toolkit proxmox — ${hostFlag}'s own login (a standalone host); Enter keeps each current value.\n`
            : od.operatorText !== undefined
            ? `fh-toolkit proxmox — ${od.operatorPath} exists; Enter keeps each current value.\n`
            : "fh-toolkit proxmox — the agent's Proxmox credentials; `inventory` adds the hosts.\n"
        );
        const p = await withPrompts(ctx, (ask, _askUntil, askHidden) =>
          askProxmox(
            ask,
            cur,
            askHidden
          )
        );
        const wrong = wrongNode(p.survey);
        if (wrong) die(`${wrong} Nothing written.`);
        ({ proxmoxUrl: url, proxmoxTokenId: tokenId, proxmoxTokenSecret: tokenSecret } = p);
        if (!url) {
          console.log("nothing written.");
          return 0;
        }
      }

      const wrote: string[] = [];
      if (od.operatorText === undefined) {
        // Fresh: the whole file, from the identity in config.env. MANIFEST_KEY/PUBKEY come
        // from the key when it is here, as `init` fills them; `keygen` fills them later otherwise.
        const keyPath = join(od.dir, "manifest-key.pem");
        const keyPem = existsSync(keyPath) ? readFileSync(keyPath, "utf8") : undefined;
        let manifestPubkey: string | undefined;
        try {
          manifestPubkey = keyPem ? publicKeyBase64FromPrivate(importPrivateKeyPem(keyPem)) : undefined;
        } catch {
          manifestPubkey = undefined;
        }
        let text = renderEnvOperator(answersFromConfig(od, od.currentHosts), {
          url,
          tokenId,
          tokenSecret,
          manifestKey: keyPem ? Buffer.from(keyPem, "utf8").toString("base64") : undefined,
          manifestPubkey,
        });
        // COALITION_URL is copied verbatim when it is not the derivable shape.
        if (od.env.COALITION_URL && !od.env.COALITION_URL.match(/^https:\/\/([^./]+)\.app\.runonflux\.io\/?$/)) {
          text = upsertEnvLine(text, "COALITION_URL", od.env.COALITION_URL);
        }
        mkdirSync(od.dir, { recursive: true });
        writeFileSync(od.operatorPath, text, { mode: 0o600 });
        wrote.push(".env.operator");
        console.log(`\nWrote ${od.operatorPath}.`);
        if (od.currentHosts.length === 0) {
          console.log("PROXMOX_STORAGE_IMAGES/ISO are blank until you declare hosts: fh-toolkit inventory");
        }
        return 0;
      }
      let text = od.operatorText;
      const changes: string[] = [];
      for (const [key, to] of [[keys.url, url], [keys.tokenId, tokenId], [keys.tokenSecret, tokenSecret]] as const) {
        if ((opEnv[key] ?? "") === to) continue;
        text = upsertEnvLine(text, key, to);
        changes.push(key === keys.tokenSecret ? `${key}: (changed)` : `${key}: ${opEnv[key] ?? "(unset)"} → ${to}`);
      }
      if (changes.length === 0) {
        console.log("\nNothing to change — .env.operator already says exactly this.");
        return 0;
      }
      writeWithBackup(od.operatorPath, od.operatorText, text);
      console.log("\nWrote .env.operator (previous version kept as .env.operator.bak)");
      for (const c of changes) console.log(`  ${c}`);
      console.log("\nThe agent reads .env.operator ONLY at start:");
      console.log("  fh-agent restart    (= docker compose up -d --force-recreate; `docker restart` does NOT reload it)");
      return 0;
    }
    case "console-auth": {
      // How the operator logs in to the nodes the agent builds: OPERATOR_SSH_PUBKEY and
      // CONSOLE_PASSWORD_HASH in .env.operator. Unset, a node has no key and a locked
      // console (`!`). Both are stamped in at PROVISION, so only nodes built after the
      // restart get them — see console-auth.ts, including why the values are quoted.
      rejectUnknownFlags("console-auth", args, ["--dir", "--ssh-key", "--console-hash"], ["--console-password", "--clear"]);
      const od = readOperatorDir("console-auth", dirFlag(args));
      if (od.operatorText === undefined) die(`${od.operatorPath} not found — run \`fh-toolkit proxmox\` (or \`init\`) first.`);
      const opEnv = parseConfigEnv(od.operatorText);
      const curKey = unquoteEnvValue(opEnv.OPERATOR_SSH_PUBKEY) ?? "";
      const curHash = unquoteEnvValue(opEnv.CONSOLE_PASSWORD_HASH) || "!";
      const describe = (k: string, h: string) =>
        `  SSH key:          ${k ? `${k.split(" ")[0]} …${k.split(" ")[2] ? ` ${k.split(" ")[2]}` : ""}` : "(none)"}\n` +
        `  Console password: ${h === "!" ? "locked" : "set"}`;

      /** A key given as a path (relative to the operator dir or the cwd) or pasted. */
      // Never echo `v` unless it is one word: a pasted private key would land in the scrollback.
      const readKey = (v: string): string => {
        if (/-----BEGIN|PRIVATE KEY/.test(v)) die("--ssh-key: that is a PRIVATE key — give the .pub file.");
        const path = [join(od.dir, v), resolve(v)].find((p) => v && !v.startsWith("ssh-") && existsSync(p));
        if (!path && !/\s/.test(v.trim()) && !v.startsWith("ssh-") && !v.startsWith("ecdsa-") && !v.startsWith("sk-")) {
          die(`--ssh-key: ${v} is not a file here (the toolkit sees only the operator dir) — paste the key: --ssh-key "$(cat ${v})"`);
        }
        const line = path ? (readFileSync(path, "utf8").split("\n").find((l) => l.trim()) ?? "") : v;
        const why = sshPubkeyProblem(line);
        if (why) die(`--ssh-key: ${why}.`);
        return normalizeSshPubkey(line);
      };
      const askPassword = async (askHidden: AskHidden): Promise<string> => {
        for (;;) {
          const a = await askHidden("  New console password");
          if (a === null) die("this terminal cannot hide what you type, so the password is not asked for here. Use --console-hash.");
          if (!a) die("empty password — nothing written.");
          const b = await askHidden("  Again");
          if (a === b) return sha512Crypt(a);
          console.log("    the two did not match — again.");
        }
      };

      let key = curKey;
      let hash = curHash;
      const flagKey = flag(args, "--ssh-key");
      const flagHash = flag(args, "--console-hash");
      const scripted = flagKey !== undefined || flagHash !== undefined || args.includes("--console-password") || args.includes("--clear");
      if (scripted) {
        if (args.includes("--clear")) {
          key = "";
          hash = "!";
        }
        if (flagKey !== undefined) key = flagKey === "" ? "" : readKey(flagKey);
        if (flagHash !== undefined) {
          if (!isConsoleHash(flagHash)) die("--console-hash takes a crypt hash ($6$… or $y$…, from `mkpasswd`) or ! — not the password itself.");
          hash = flagHash;
        }
        if (args.includes("--console-password")) hash = await withPrompts(ctx, (_ask, _askUntil, askHidden) => askPassword(askHidden));
      } else {
        console.log(`fh-toolkit console-auth — your login on the nodes the agent provisions. Now:\n${describe(curKey, curHash)}\n`);
        ({ key, hash } = await withPrompts(ctx, async (ask, askUntil, askHidden) => {
          const k = await askUntil(
            "  SSH public key (paste the .pub line; Enter keeps, `none` removes)",
            (a) => (!a || a === "none" ? undefined : (sshPubkeyProblem(a) ?? undefined)),
            ""
          );
          const p = (await ask("  Console password: set / lock / Enter keeps", "")).toLowerCase();
          return {
            key: !k ? curKey : k === "none" ? "" : normalizeSshPubkey(k),
            hash: p === "set" ? await askPassword(askHidden) : p === "lock" ? "!" : curHash,
          };
        }));
      }

      let text = od.operatorText;
      const changes: string[] = [];
      if (key !== curKey) {
        text = upsertEnvLine(text, "OPERATOR_SSH_PUBKEY", key ? quoteEnvValue(key) : "");
        changes.push(`OPERATOR_SSH_PUBKEY: ${key ? "set" : "removed"}`);
      }
      if (hash !== curHash) {
        text = upsertEnvLine(text, "CONSOLE_PASSWORD_HASH", quoteEnvValue(hash));
        changes.push(`CONSOLE_PASSWORD_HASH: ${hash === "!" ? "locked" : "set"}`);
      }
      if (changes.length === 0) {
        console.log("\nNothing to change — .env.operator already says exactly this.");
        return 0;
      }
      writeWithBackup(od.operatorPath, od.operatorText, text);
      console.log("\nWrote .env.operator (previous version kept as .env.operator.bak)");
      for (const c of changes) console.log(`  ${c}`);
      console.log(`\n${describe(key, hash)}`);
      console.log("\nThe agent reads .env.operator ONLY at start, and stamps these into a node when it");
      console.log("PROVISIONS it — nodes already built keep the login they were built with:");
      console.log("  fh-agent restart");
      return 0;
    }
    case "stripe": {
      // What you SELL: tier prices (config.env), the listing the agent asserts
      // (.env.operator) and the Stripe pair (secrets.env) — the selling block of `init`,
      // and the same three files `level --set operator` writes, minus the level itself.
      // Use it to price a tier, change a price, or paste the webhook secret once Stripe
      // has minted it. The level is reported, never changed here.
      rejectUnknownFlags("stripe", args, ["--dir", "--price", "--stripe-key", "--stripe-webhook", "--flux-address"], ["--dry-run", "--yes"]);
      const od = readOperatorDir("stripe", dirFlag(args));
      const dryRun = args.includes("--dry-run");
      const yes = args.includes("--yes");
      const hubBaseUrl = od.env.MT_BASE_URL;
      const minimums = (await cachedTierMinimums(ctx, hubBaseUrl ?? PRODUCTION_BASE_URL)) ?? TIER_FLOORS_CENTS;

      const cliPrices = parsePriceFlags(args);
      refuseBadPrices(cliPrices, minimums);
      const cliStripe = { secretKey: flag(args, "--stripe-key"), webhookSecret: flag(args, "--stripe-webhook") };
      // `--flux-address t1…` turns Pay-by-Flux on; `--flux-address ""` turns it off.
      const cliFlux = flag(args, "--flux-address");

      let askedPrices: Record<string, number> | undefined;
      let askedStripe: { secretKey?: string; webhookSecret?: string } | undefined;
      let askedFlux: string | undefined;
      const scripted = Object.keys(cliPrices).length > 0 || cliStripe.secretKey !== undefined || cliStripe.webhookSecret !== undefined || cliFlux !== undefined;
      if (!scripted && !yes) {
        await withPrompts(ctx, async (ask, askUntil) => {
          const have = readTierPrices(od.configText);
          console.log(
            Object.keys(have).length > 0
              ? `fh-toolkit stripe — currently for sale: ${Object.entries(have).map(([t, c]) => `${t} $${(c / 100).toFixed(2)}`).join(", ")}\n`
              : "fh-toolkit stripe — the same questions `init` asks a seller.\n"
          );
          const selling = await askSellingAnswers(ask, askUntil, minimums);
          askedPrices = selling.tierPricesCents;
          askedStripe = {
            secretKey: selling.stripeSecretKey || undefined,
            webhookSecret: selling.stripeWebhookSecret || undefined,
          };
          askedFlux = selling.fluxPayoutAddress;
        });
      }

      // Fresh secrets.env → the `init` skeleton, then the Stripe block goes on it.
      const secretsText = od.secretsText ?? freshSecretsEnv(od);
      const plan = planSellingChange({
        configText: od.configText,
        secretsText,
        ...(od.operatorText !== undefined ? { operatorText: od.operatorText } : {}),
        slotCounts: od.slotCounts,
        prices: { ...askedPrices, ...cliPrices },
        fluxPayoutAddress: cliFlux ?? askedFlux,
        stripe: {
          secretKey: cliStripe.secretKey ?? askedStripe?.secretKey,
          webhookSecret: cliStripe.webhookSecret ?? askedStripe?.webhookSecret,
        },
        ...(hubBaseUrl ? { hubBaseUrl } : {}),
      });
      if (od.secretsText === undefined) plan.secretsEdits.unshift("(new file — MANIFEST_KEY and SESSION_SECRET filled in)");
      if (plan.noop) {
        console.log("Already priced and wired — nothing to change.");
        return 0;
      }
      console.log("");
      printPlan(plan);
      if (dryRun) {
        console.log("\n--dry-run: nothing written.");
        return 0;
      }
      if (!yes && process.stdin.isTTY === true && scripted) {
        const answer = await withPrompts(ctx, async (ask) => (await ask("\nApply these changes? [y/N]")).toLowerCase());
        if (!answer.startsWith("y")) {
          console.log("nothing written.");
          return 1;
        }
      }
      const wrote = applyPlan(od, plan);
      console.log(`\nWrote ${wrote.join(", ")} (previous versions kept as *.bak)\n`);
      for (const line of plan.nextSteps) console.log(line);
      return 0;
    }
    case "inventory": {
      // The stock-take of `init`, on its own: hosts, storage and slots. Writes
      // data/inventory.json and the three lines derived from it — HOSTS in config.env
      // (a manifest field, so the manifest is re-signed), PROXMOX_STORAGE_IMAGES/ISO in
      // .env.operator (what a provision actually READS; inventory.json only declares),
      // and AGENT_LISTING_JSON's slot counts. Over an existing file every prompt
      // defaults to the current answer, so a re-run is Enter-through.
      rejectUnknownFlags("inventory", args, ["--dir", "--hosts"], ["--dry-run", "--yes"]);
      const od = readOperatorDir("inventory", dirFlag(args));
      const dryRun = args.includes("--dry-run");
      const prefix = od.env.PROVIDER_VM_PREFIX ?? "";
      if (!od.env.PROVIDER_SLUG || !prefix) {
        die("config.env has no PROVIDER_SLUG / PROVIDER_VM_PREFIX yet — run `fh-toolkit slug` first; VM names are composed from the prefix.");
      }
      const prefixWhy = vmNamePrefixProblem(prefix);
      if (prefixWhy) die(`PROVIDER_VM_PREFIX ${prefixWhy}`);
      const hubBaseUrl = od.env.MT_BASE_URL;
      const minimums = (await cachedTierMinimums(ctx, hubBaseUrl ?? PRODUCTION_BASE_URL)) ?? TIER_FLOORS_CENTS;
      const prices = readTierPrices(od.configText);
      // `self` is what makes this operator's OWN slots read as available. Without it every
      // re-run over an existing inventory found its own names "already registered", and the
      // re-ask refused the same name again — a loop with no way through (staging, 2026-09-23).
      const hub = hubNames(ctx, hubBaseUrl ?? PRODUCTION_BASE_URL, od.env.PROVIDER_SLUG);

      let hosts: HostAnswer[];
      const hostsPath = flag(args, "--hosts");
      if (hostsPath) {
        // Scripted: the `hosts` array of an answers file, same shape as `init --answers`.
        try {
          const parsed = JSON.parse(readFileSync(hostsPath, "utf8")) as unknown;
          hosts = (Array.isArray(parsed) ? parsed : (parsed as { hosts?: unknown }).hosts) as HostAnswer[];
          if (!Array.isArray(hosts)) throw new Error("expected a JSON array of hosts (or {hosts: [...]})");
        } catch (e) {
          die(`${hostsPath}: ${(e as Error).message}`);
        }
      } else {
        // The survey that fills the storage defaults comes from the agent's own
        // credentials when .env.operator has them — silently skipped when it does not.
        const opEnv = od.operatorText !== undefined ? parseConfigEnv(od.operatorText) : {};
        let survey: ProxmoxSurvey | undefined;
        if (opEnv.PROXMOX_URL && opEnv.PROXMOX_TOKEN_ID && opEnv.PROXMOX_TOKEN_SECRET) {
          console.log("Surveying Proxmox with the token in .env.operator…");
          const probe = await probeProxmox({ url: opEnv.PROXMOX_URL, tokenId: opEnv.PROXMOX_TOKEN_ID, tokenSecret: opEnv.PROXMOX_TOKEN_SECRET });
          if (probe.ok) survey = probe.survey;
          else console.log(formatProbe(probe.checks) + "\n  → no survey; storage names are typed, not picked. `fh-toolkit proxmox` fixes the token.");
          for (const { suffix, creds } of hostEndpoints(opEnv)) {
            const own = await probeProxmox(creds);
            if (own.ok) survey = mergeSurveys(survey, own.survey);
            else console.log(formatProbe(own.checks) + `\n  → no survey of ${suffix} (${creds.url}); its storage names are typed.`);
          }
        }
        // A mark whose VM was adopted (renamed to its slot) or is gone has done its job.
        const retired = retireAdoptedMarks(od.currentHosts, survey?.vms);
        for (const note of retired.notes) console.log(`  ${note}`);
        hosts = await withPrompts(ctx, (ask, askUntil) =>
          askHosts(ask, askUntil, {
            prefix,
            tiers: Object.keys(prices),
            minimums,
            survey,
            hub,
            current: retired.hosts,
          })
        );
      }
      const problems = validateHosts(hosts, prefix, minimums);
      if (problems.length > 0) die(`hosts are not usable:\n  - ${problems.join("\n  - ")}`);
      if (hostsPath) {
        // The wizard checked names at its prompts; the scripted path gets one composite check.
        hub.advise(await hub.check({ hostNames: hosts.map((h) => h.name), vmNames: hosts.flatMap((h) => h.slots.map((sl) => sl.vmName)) }));
      }

      const a = answersFromConfig(od, hosts);
      const inventoryText = renderInventoryJson(a);
      const configText = upsertEnvLine(od.configText, "HOSTS", hosts.map((h) => h.name).join(","));
      const hostsChanged = configText !== od.configText;
      let operatorText = od.operatorText;
      if (operatorText !== undefined) {
        const first = hosts[0]!;
        operatorText = upsertEnvLine(operatorText, "PROXMOX_STORAGE_IMAGES", first.storageImages);
        operatorText = upsertEnvLine(operatorText, "PROXMOX_STORAGE_ISO", first.storageIso);
        if (Object.keys(prices).length > 0) {
          // The listing's counts follow the stock-take: a tier that offered ALL its slots
          // keeps offering all of them. A hold-back (fewer offered than declared) is ASKED
          // about at a terminal — it is as often a forgotten update as a throttle, and
          // keeping it silently left a slot off the marketplace (nimbus 6 of 7, 2026-10-04).
          // Kept, it is clamped to what is now declared so the listing never oversells.
          // The scripted path (--hosts) cannot ask and keeps it.
          const before = readListing(operatorText);
          const counts = slotCountsByTier(a);
          const merged = mergeListing(before, prices, counts);
          const heldBack = merged.flatMap((e) => {
            const was = before.find((b) => b.tier === e.tier);
            const now = counts[e.tier] ?? 0;
            if (!was || was.availableSlots >= (od.slotCounts[e.tier] ?? 0)) return [];
            const kept = Math.min(was.availableSlots, now);
            return kept < now ? [{ tier: e.tier, kept, now }] : [];
          });
          const keep = new Set<string>();
          if (!hostsPath && heldBack.length > 0) {
            await withPrompts(ctx, async (ask) => {
              for (const h of heldBack) {
                const answer = await ask(
                  `\n${h.tier}: the listing offers ${h.kept} of the ${h.now} slots declared. Keep holding ${h.now - h.kept} back? [y/N]`,
                  "N"
                );
                if (answer.toLowerCase().startsWith("y")) keep.add(h.tier);
              }
            });
          }
          const listing = merged.map((e) => {
            const was = before.find((b) => b.tier === e.tier);
            const now = counts[e.tier] ?? 0;
            const held = heldBack.find((h) => h.tier === e.tier);
            if (held) return { ...e, availableSlots: hostsPath || keep.has(e.tier) ? held.kept : now };
            if (!was || was.availableSlots >= (od.slotCounts[e.tier] ?? 0)) return { ...e, availableSlots: now };
            return { ...e, availableSlots: Math.min(was.availableSlots, now) };
          });
          if (JSON.stringify(before) !== JSON.stringify(listing)) {
            operatorText = upsertEnvLine(operatorText, "AGENT_LISTING_JSON", JSON.stringify(listing));
          }
        }
      }

      // The agent is upsert-only: a host or slot that vanishes from this file stays on the
      // hub until it is retired in the console, and nothing else will say so.
      const goneHosts = od.currentHosts.filter((h) => !hosts.some((n) => n.name === h.name)).map((h) => h.name);
      const goneSlots = od.currentHosts
        .flatMap((h) => h.slots.map((sl) => sl.vmName))
        .filter((v) => !hosts.some((h) => h.slots.some((sl) => sl.vmName === v)));

      console.log(`\n${od.inventoryLabel}: ${hosts.length} host(s), ${hosts.reduce((n, h) => n + h.slots.length, 0)} slot(s)${od.inventoryText !== undefined ? " (rewritten)" : ""}`);
      if (hostsChanged) console.log(`  config.env    HOSTS: ${od.env.HOSTS ?? "(unset)"} → ${hosts.map((h) => h.name).join(",")}`);
      if (operatorText !== undefined && operatorText !== od.operatorText) console.log("  .env.operator PROXMOX_STORAGE_IMAGES/ISO from the first host; AGENT_LISTING_JSON counts refreshed");
      if (od.operatorText === undefined) console.log("  (no .env.operator here — run `fh-toolkit proxmox` to create it; the storage lines come from this file)");
      for (const name of [...goneHosts, ...goneSlots]) {
        console.log(`  ⚠️  the agent is upsert-only — \`${name}\` stays on Flux Hub until you retire it in the console`);
      }
      if (dryRun) {
        console.log("\n--dry-run: nothing written.");
        return 0;
      }

      mkdirSync(join(od.dir, "data"), { recursive: true, mode: 0o755 });
      const wrote: string[] = [];
      if (writeWithBackup(od.inventoryPath, od.inventoryText, inventoryText, 0o644)) wrote.push(od.inventoryLabel);
      if (writeWithBackup(od.configPath, od.configText, configText)) wrote.push("config.env");
      if (operatorText !== undefined && writeWithBackup(od.operatorPath, od.operatorText, operatorText)) wrote.push(".env.operator");
      // HOSTS is `hardware[]` in the signed manifest.
      if (hostsChanged) resignAfterConfigChange(od.dir, configText, wrote);
      if (wrote.length === 0) {
        console.log("\nNothing to change — every file already says exactly this.");
        return 0;
      }
      console.log(`\nWrote ${wrote.join(", ")} (previous versions kept as *.bak)`);
      if (hostsChanged && existsSync(join(od.dir, "manifest.json"))) {
        console.log(`\nNext: paste manifest.json at ${hubBaseUrl ?? PRODUCTION_BASE_URL}/onboard and sign with your owner wallet — HOSTS is in the signed manifest.`);
      }
      if (wrote.includes(".env.operator")) {
        console.log("\n.env.operator changed, which the agent reads ONLY at start:");
        console.log("  fh-agent restart    (= docker compose up -d --force-recreate; `docker restart` does NOT reload it)");
      } else if (wrote.includes(od.inventoryLabel)) {
        console.log(`\nThe agent re-reads ${od.inventoryLabel} on its next cycle — nothing to restart.`);
      }
      return 0;
    }
    case "init": {
      // Replaces the vestigial body-template init: `sign --from-config` superseded
      // that flow, the rewritten runbook never mentions it, and BODY_TEMPLATE had
      // drifted (no ownerAddress). `sign --in <body.json>` still serves anyone with
      // a hand-built body.
      rejectUnknownFlags("init", args, ["--dir", "--out", "--answers"], ["--force"]);
      const dir = dirFlag(args);
      const answersPath = flag(args, "--answers");
      const force = args.includes("--force");

      // ⭐ The key is a PRECONDITION, and it is checked BEFORE the first question. It used
      // to be checked where its value is first USED — after every prompt and the MT_PUBKEY
      // fetch — so an operator without a key answered the whole wizard and then lost all
      // of it to a die(). A precondition that fires last is not a precondition.
      //
      // `keygen` first is the order the runbook teaches (Step 1) and the only one in which
      // MANIFEST_PUBKEY reaches .env.operator without hand-editing. Requiring it is also
      // the only way MANIFEST_KEY can be filled at all.
      const keyPath = join(dir, "manifest-key.pem");
      if (!existsSync(keyPath)) {
        const missing =
          `${keyPath} not found. Run \`fh-toolkit keygen\` first — your signing key is your ` +
          `provider identity, and init fills MANIFEST_KEY and MANIFEST_PUBKEY from it.`;
        // At a terminal, offer to do it: a brand-new directory has no key by definition, and
        // stopping only to be told to type one command is the whole of this step's friction.
        // A scripted run (--answers) still stops — it must not mint an identity unasked.
        if (answersPath || !process.stdin.isTTY) die(missing);
        const make = await withPrompts(ctx, (ask) =>
          ask("No signing key (manifest-key.pem) here yet. Generate it now? (Y/n)", "Y")
        );
        if (make.toLowerCase().startsWith("n")) die(missing);
        await runCommand("keygen", ["--dir", dir], ctx);
        console.log("");
      }

      // ⭐ ...and so is the overwrite check. It used to be derived from `generateAll()`,
      // which cannot run until every answer is in — so an operator re-running init in a
      // scaffolded directory answered the ENTIRE wizard and only then learned that nothing
      // would be written. Exactly the failure the key check above was moved to fix, in the
      // same function, missed because the two checks looked unrelated.
      const clobbered = GENERATED_PATHS.filter((f) => existsSync(join(dir, f)));
      if (clobbered.length > 0 && !force) {
        die(
          `refusing to overwrite existing file(s): ${clobbered.join(", ")}\n` +
            "  --force replaces them: manifest.json is re-signed, a NEW SESSION_SECRET is generated\n" +
            "  (logging out any open Coalition sessions), and data/inventory.json is rewritten —\n" +
            "  it is authoritative over slot edits made anywhere else. manifest-key.pem is never touched."
        );
      }

      // Same rule as doctor: ask the hub for the live minimums, fall back to the bundled
      // table. The hub is the one the ANSWERS name — the wizard asks for it first, and the
      // answers file carries it — never `process.env.MT_BASE_URL`, which is whatever the
      // wrapper happened to export and quoted production's floors to staging operators.
      const minimumsFor = async (mtBaseUrl: string): Promise<Record<string, number>> => {
        // Not fetched from a URL validateAnswers is about to reject; the clear validation
        // error should come first, not a network warning about a garbage address.
        const live = /^https:\/\//.test(mtBaseUrl) ? await cachedTierMinimums(ctx, mtBaseUrl) : null;
        if (!live) {
          console.error("note: could not reach Flux Hub for live tier minimums — using this tool's bundled copy.");
        }
        return live ?? TIER_FLOORS_CENTS;
      };

      let answers: Answers;
      let minimums: Record<string, number>;
      if (answersPath) {
        // The non-interactive path is what makes this testable and re-runnable after
        // a typo. It drives the SAME generator as the prompts — there is no second
        // implementation to drift.
        try {
          answers = JSON.parse(readFileSync(answersPath, "utf8")) as Answers;
        } catch (e) {
          die(`${answersPath}: ${(e as Error).message}`);
        }
        minimums = await minimumsFor(String(answers.mtBaseUrl ?? ""));
      } else {
        // The wizard fetches its own floors once it knows the hub (see `askAnswers`);
        // the copy for validation comes from the same cache.
        answers = await askAnswers(ctx);
        minimums = (await cachedTierMinimums(ctx, answers.mtBaseUrl)) ?? TIER_FLOORS_CENTS;
      }

      const problems = validateAnswers(answers, minimums);
      if (problems.length > 0) die(`answers are not usable:\n  - ${problems.join("\n  - ")}`);

      // The scripted path gets one composite name check, printed and never fatal: an
      // answers file is the re-runnable, CI-driven route, and ingest is the authority.
      // The wizard checked each answer at its prompt and has nothing left to ask.
      if (answersPath) {
        const resp = await checkNames(answers.mtBaseUrl, nameCheckRequestFor(answers), ctx.fetch ?? fetch);
        if (resp) {
          const { blocking, advisory } = describeNameFindings(resp);
          for (const line of blocking) console.error(`⚠ ${line} — ingest will refuse this.`);
          for (const line of advisory) console.error(`⚠ ${line}`);
        } else {
          console.error(`note: could not reach ${answers.mtBaseUrl} to check names — they are checked again at ingest.`);
        }
      }

      // DERIVED, never asked: MT publishes its signing pubkey, so making the operator
      // fetch and paste it only adds a step they can skip. Skipping it is a DELAYED
      // failure — onboarding, the agent and provisioning all succeed without it and
      // only checkout/manage breaks, long after the step that caused it.
      //
      // ⭐ This runs for BOTH paths on purpose. It used to live inside `askAnswers`, so
      // `init --answers` — the path CI drives, and the one a second operator is most
      // likely to use — silently wrote `MT_PUBKEY=` empty and shipped that delayed
      // failure by default. One call site is the fix; two is how it broke.
      //
      // After validateAnswers, so `mtBaseUrl` is known to be a usable https URL before
      // it is fetched: a garbage URL should produce the clear validation error, not a
      // confusing network warning ahead of it.
      if (needsMtPubkey(answers)) {
        answers.mtPubkey = await fetchMtPubkey(answers.mtBaseUrl, ctx.fetch ?? fetch);
      }

      const keyPem = readFileSync(keyPath, "utf8");
      // Exactly what the operator used to be told to produce by hand and paste into two
      // files. `base64 -w0` of the PEM — the single-line form agent/src/signing.ts decodes.
      const manifestKey = Buffer.from(keyPem, "utf8").toString("base64");
      // Prefer the file keygen wrote; derive from the key itself if it is missing, so a
      // deleted manifest-pubkey.txt cannot leave the pin empty (the failure that made
      // `fh-agent doctor`'s key check report `skip` on every onboarding so far).
      const pubkeyPath = join(dir, "manifest-pubkey.txt");
      let manifestPubkey: string;
      try {
        manifestPubkey = existsSync(pubkeyPath)
          ? readFileSync(pubkeyPath, "utf8").trim()
          : publicKeyBase64FromPrivate(importPrivateKeyPem(keyPem));
      } catch (e) {
        die(`${keyPath} is not a usable ed25519 private key: ${(e as Error).message}`);
      }
      // No external issuer, so there is nothing to wait for and no reason to send the
      // operator away to run openssl. Generated here rather than in the generator so the
      // generator stays pure and `--answers` can pin an existing value to keep sessions.
      const sessionSecret = answers.sessionSecret?.trim() || randomBytes(32).toString("hex");
      const files = generateAll(answers, { manifestPubkey, manifestKey, sessionSecret });
      // ⭐ inventory.json goes in data/, not beside the rest.
      //
      // That directory is bind-mounted into the agent container at /data, and the mount is
      // the DIRECTORY, not the file — a single-file mount pins the container to an inode
      // that any atomic editor save detaches, after which host edits silently stop
      // reaching the agent. Writing it flat meant the operator had to notice that and
      // build the directory themselves at Step 5; the layout is the same either way, so
      // the tool should produce it. Nothing else may go in there: the agent must never be
      // able to read .env.operator or manifest-key.pem.
      const outPathFor = (name: string): string =>
        name === "inventory.json" ? join(dir, "data", name) : join(dir, name);
      // 0755: the agent has to traverse it, and what it holds is public.
      mkdirSync(join(dir, "data"), { recursive: true, mode: 0o755 });
      // ⭐ 0600 for every generated file EXCEPT inventory.json.
      //
      // Two of these are credential files that were 0644 for no better reason than that
      // they are not called "secrets": `.env.operator` carries a live Proxmox token, and
      // env.json (written by `env`) carries the Stripe key. The rest are not secret, but a
      // per-file judgement is a rule someone has to re-make correctly every time a file is
      // added — and the one time it is made wrong is a token readable by every account on
      // the host. 0600 is the default because it has no such failure mode.
      //
      // Nothing in that set needs the group/other bits: `docker compose` reads
      // .env.operator as the INVOKING user, not as the daemon.
      //
      // inventory.json is the exception, and a real one rather than an oversight: its
      // contents are PUBLISHED — host names, tiers, ports, the LAN addressing of nodes
      // that are meant to be reachable — so there is nothing in it to protect. It is also
      // the one file read from INSIDE the container, so leaving it world-readable is what
      // keeps the mount working on a host running Docker with userns-remap, where the
      // container's root maps to an unprivileged uid that could not read 0600.
      // Tightening it would buy nothing and break that setup silently.
      for (const name of Object.keys(files)) {
        const mode = name === "inventory.json" ? 0o644 : 0o600;
        writeFileSync(outPathFor(name), files[name as keyof typeof files]!, { mode });
      }

      // ⭐ SIGN IT. init used to stop one command short of the artifact its own closing
      // steps then told the operator to paste at /onboard — "paste your manifest" with no
      // manifest anywhere on disk. Everything signing needs is in hand by now: the key it
      // required at the top, and the config.env it just wrote.
      //
      // ⚠️ A signed manifest is a SNAPSHOT of config.env. Edit config.env afterwards and
      // this file is stale — `doctor` compares the two and says so, which is the check
      // that makes signing here safe to do automatically.
      const manifest = signManifestFromConfig(files["config.env"]!, keyPem);
      writeFileSync(join(dir, "manifest.json"), JSON.stringify(manifest, null, 2) + "\n", { mode: 0o600 });

      const prices = resolvedPrices(answers);
      // The full path, not `.`: this usually runs in a container whose /work IS the
      // operator's current directory, and "wrote them to ." leaves them looking for files
      // that are somewhere they cannot name.
      const outDir = resolve(dir);
      const where = outDir === "/work" ? `${outDir} (the directory you ran this from)` : outDir;
      const written = [...Object.keys(files), "manifest.json"]
        .map((f) => (f === "inventory.json" ? "data/inventory.json" : f))
        .join(", ");
      console.log(`Wrote ${written} to ${where}\n`);
      // Only steps that are genuinely still OUTSTANDING belong in this list. It used to
      // open with "1. fh-toolkit keygen" — which init now requires to have happened
      // already — and with a base64-and-paste step init performs itself.
      // Pointed at explicitly: a generated README nobody is told about is a file nobody
      // opens, and this is the one written for the operator rather than for the tooling.
      console.log("⭐ README.txt explains every file here and what to run when.\n");
      console.log("Already done, from the key in this directory:");
      console.log("  ✓ MANIFEST_KEY   filled in secrets.env and .env.operator");
      console.log("  ✓ MANIFEST_PUBKEY pinned in .env.operator (`fh-agent doctor` now compares, not skips)");
      console.log("  ✓ SESSION_SECRET generated");
      console.log("  ✓ manifest.json signed — this is the file you paste at /onboard");
      console.log("    (edit config.env later and it goes stale; re-run `fh-toolkit sign`)\n");
      console.log("Next, in order:");
      console.log(`  1. open ${answers.mtBaseUrl}/onboard, paste manifest.json, sign with ${answers.ownerAddress}`);
      console.log("     → issues COALITION_SIGNING_KEY for secrets.env");
      if (hasPaidTier(prices) && answers.fluxPayoutAddress) {
        console.log(`  2. Pay by Flux: ON — rentals are paid to ${answers.fluxPayoutAddress}; nothing more to set up.`);
        console.log("     Stripe is optional for you: to take cards as well, create the webhook endpoint");
        console.log("     against your Coalition URL and fill in secrets.env.");
      } else if (hasPaidTier(prices)) {
        console.log("  2. Stripe: create the webhook endpoint against your Coalition URL.");
        console.log("     ⚠️  the webhook secret is bound to THAT endpoint — a secret from another");
        console.log("         endpoint fails silently and checkout never completes.");
      } else {
        console.log("  2. Stripe: not needed — you are not listing anything for sale.");
      }
      // The step that used to be missing entirely. "deploy Flux app" is not something an
      // operator can act on: the app needs an environment, and nothing here said where it
      // comes from or that a command builds it. It is also the LAST thing that reads
      // secrets.env, so it belongs after /onboard has filled it in.
      console.log("  3. `fh-toolkit doctor`   ← run it here; it checks every file agrees");
      console.log("  4. `fh-toolkit env`      → env.json, the Flux \"Import Environment Variables\" blob");
      console.log("     built from config.env + secrets.env + manifest.json. CONTAINS SECRETS.");
      console.log("     then `fh-agent start` here to run the agent (compose.yaml is written)");
      console.log(`  5. deploy Flux app "${answers.fluxAppName}" as an ENTERPRISE app, import env.json`);
      console.log(`     → ${coalitionUrlFor(answers.fluxAppName)}`);
      console.log("     ⚠️  enterprise, not standard: a standard Flux app's environment is");
      console.log(
        answers.selling
          ? "         WORLD-READABLE, and yours holds your Stripe key."
          : "         WORLD-READABLE, and yours holds your signing keys."
      );
      if (canOffer(ctx, answersPath)) await offerOnboardSteps(ctx, dir, answers.mtBaseUrl);
      return 0;
    }
    case "doctor": {
      rejectUnknownFlags("doctor", args, ["--dir"], ["--check-hub", "--check-proxmox", "--check-stripe"]);
      const { report, roleFixes } = await runDoctorChecks(ctx, flag(args, "--dir") ?? ".", {
        stripe: args.includes("--check-stripe"),
        proxmox: args.includes("--check-proxmox"),
        hub: args.includes("--check-hub"),
      });
      const { text, ok } = formatReport(report);
      console.log(text);
      for (const fix of roleFixes) await offerRoleFix(ctx, fix);
      if (!ok) return 1;
      return 0;
    }
    case "diagnose": {
      rejectUnknownFlags("diagnose", args, ["--dir", "--vm", "--note"], ["--dry-run"]);
      // Everything an operator would otherwise paste into a support chat, with the secrets
      // out. The file is always written. It only leaves this box on a yes at the prompt.
      const dir = dirFlag(args);
      const read = (f: string): string | undefined => {
        const p = join(dir, f);
        return existsSync(p) ? readFileSync(p, "utf8") : undefined;
      };
      const files = { config: read("config.env"), secrets: read("secrets.env"), operator: read(".env.operator") };
      if (!files.config && !files.secrets && !files.operator) {
        die(`no config.env, secrets.env or .env.operator in ${dir} — run this from your operator directory.`);
      }
      const probeOutput: string[] = [];
      console.log("Running every doctor check (read-only), this can take a minute…");
      const { report, survey } = await runDoctorChecks(ctx, dir, { stripe: false, proxmox: true, hub: true }, (l) => probeOutput.push(l));
      const invSrc = locateInventory(dir);
      const logsName = process.env.FH_DIAGNOSE_LOGS;
      const logsPath = logsName && LOGS_FILE_RE.test(logsName) ? join(dir, logsName) : undefined;
      const { bundle, leaks } = buildBundle({
        now: new Date(),
        toolkit: readBuildInfo(process.env, pkgVersion()),
        wrapper: wrapperStatus(process.env).state,
        agentRunning: process.env.FH_AGENT_RUNNING,
        focusVm: flag(args, "--vm"),
        note: flag(args, "--note"),
        files,
        report,
        probeOutput,
        inventoryText: invSrc.inlineText ?? read(invSrc.relPath),
        survey,
        logs: !logsPath
          ? { status: "not-provided" }
          : existsSync(logsPath)
            ? { status: "read", text: readFileSync(logsPath, "utf8") }
            : { status: "missing" },
      });
      if (leaks.length > 0) {
        // The location and the rule, never the value: this text gets pasted to people.
        console.error("STOPPED: a secret is still in the bundle, so no file was written.");
        for (const leak of leaks) console.error(`  ${leak.path}: ${leak.rule}`);
        console.error("Move that value out of the named field, then run diagnose again.");
        return 1;
      }
      const outPath = join(dir, bundleFileName(files.config, bundle.createdAt));
      const json = `${JSON.stringify(bundle, null, 2)}\n`;
      writeFileSync(outPath, json, { mode: 0o600 });
      for (const line of bundleSummary(bundle)) console.log(line);
      console.log(`\nWrote ${outPath} (${Math.ceil(json.length / 1024)} KB).`);
      const nothingSent = (): number => {
        console.log("Nothing was sent. Read the file over, then send it to Flux Hub support if you need help.");
        return 0;
      };
      if (args.includes("--dry-run") || (!ctx.rl && !process.stdin.isTTY)) return nothingSent();
      const secrets = parseConfigEnv(files.secrets ?? "");
      const config = parseConfigEnv(files.config ?? "");
      const operator = parseConfigEnv(files.operator ?? "");
      const manifestKey = secrets.MANIFEST_KEY || operator.MANIFEST_KEY;
      if (!config.MT_BASE_URL || !config.PROVIDER_SLUG || !manifestKey) {
        console.log("Cannot send: MT_BASE_URL, PROVIDER_SLUG or MANIFEST_KEY is missing.");
        return nothingSent();
      }
      const answer = await withPrompts(ctx, async (ask) =>
        (await ask(`\nSend this to Flux Hub? The hub keeps it 30 days, plus up to 30 in backups, and passes it to an AI service for an answer. [y/N]`)).toLowerCase()
      );
      if (!answer.startsWith("y")) return nothingSent();
      console.log("Sending. The answer can take a minute…");
      const result = await sendBundle({
        mtBaseUrl: config.MT_BASE_URL,
        manifestKey,
        providerSlug: config.PROVIDER_SLUG,
        body: JSON.stringify(bundle),
      });
      for (const line of result.lines) console.log(line);
      if (result.sent) {
        // A failed save must not read as a failed send: the answer is already on the screen.
        const savedPath = answerPath(outPath);
        try {
          writeFileSync(savedPath, `${result.lines.join("\n").trim()}\n`, { mode: 0o600 });
          console.log(`\nSaved this answer to ${savedPath}.`);
        } catch (err) {
          console.log(`\nCould not save this answer: ${(err as Error).message}`);
        }
      }
      return result.sent ? 0 : 1;
    }
    case "level": {
      rejectUnknownFlags("level", args, ["--dir", "--set", "--price", "--stripe-key", "--stripe-webhook", "--flux-address"], ["--dry-run", "--yes"]);
      // Two knobs, one command. PROVIDER_LEVEL and the Stripe pair are two halves of a
      // single decision ("do I sell hardware?"), and the only ways to change them before
      // this were `init --force` — which also mints a new SESSION_SECRET, blanks the three
      // /onboard-issued keys and rewrites data/inventory.json — or hand-editing two files
      // where a trailing `# note` becomes part of the secret.
      //
      // This writes files and prints next steps. It performs NO network writes and does
      // NOT sign: the re-sign and the re-ingest are the operator's, and pretending
      // otherwise would let the tool report a level Flux Hub has never seen.
      const dir = flag(args, "--dir") ?? ".";
      const configPath = join(dir, "config.env");
      const secretsPath = join(dir, "secrets.env");
      if (!existsSync(configPath)) {
        die(`${configPath} not found — run this in your operator directory, or pass --dir.`);
      }
      const configText = readFileSync(configPath, "utf8");
      const secretsText = existsSync(secretsPath) ? readFileSync(secretsPath, "utf8") : "";
      // The third file. AGENT_LISTING_JSON lives in .env.operator, and it is the half of
      // "for sale" the agent actually asserts — see planLevelChange for the 2026-09-10 miss.
      const operatorPath = join(dir, ".env.operator");
      const operatorText = existsSync(operatorPath) ? readFileSync(operatorPath, "utf8") : undefined;
      const readmePath = join(dir, "README.txt");
      const readmeText = existsSync(readmePath) ? readFileSync(readmePath, "utf8") : undefined;
      const invSrc = locateInventory(dir);
      const inventoryPath = join(dir, invSrc.relPath);
      const inventoryText = invSrc.inlineText ?? (existsSync(inventoryPath) ? readFileSync(inventoryPath, "utf8") : undefined);
      const slotCounts: Record<string, number> = {};
      if (inventoryText !== undefined) {
        try {
          const hosts = normalizeInventory(JSON.parse(inventoryText)) ?? [];
          for (const h of hosts) {
            for (const sl of (h.slots ?? []) as Array<{ tier?: unknown }>) {
              if (typeof sl.tier === "string") slotCounts[sl.tier] = (slotCounts[sl.tier] ?? 0) + 1;
            }
          }
        } catch {
          // doctor reports a malformed inventory; here it only means availableSlots derives to 0.
        }
      }
      const current = readLevel(configText);
      const prices = readTierPrices(configText);
      const hubBaseUrl = parseConfigEnv(configText).MT_BASE_URL;

      const setTo = flag(args, "--set");
      if (setTo === undefined) {
        // Read-only status. Manifest agreement comes from the same freshness rule
        // `doctor` uses, so a config edited without a re-sign says so here too.
        const pad = (s: string): string => s.padEnd(16);
        console.log(`${pad("PROVIDER_LEVEL")}${current ?? "(absent — read as operator)"}   (config.env)`);
        const manifestPath = join(dir, "manifest.json");
        if (existsSync(manifestPath)) {
          const stale = lintManifestFreshness(readFileSync(manifestPath, "utf8"), configText);
          const signedLevel = ((): string => {
            try {
              const m = JSON.parse(readFileSync(manifestPath, "utf8")) as Record<string, unknown>;
              const body = (m.manifest ?? m) as Record<string, unknown>;
              return typeof body.level === "string" ? body.level : "(absent)";
            } catch {
              return "(unreadable)";
            }
          })();
          const agreement = stale.length > 0 ? "MANIFEST_STALE — run `fh-toolkit sign`" : "in sync";
          console.log(`${pad("signed manifest")}${signedLevel}   (manifest.json — ${agreement})`);
        } else {
          console.log(`${pad("signed manifest")}(no manifest.json here)`);
        }
        const tierList = Object.entries(prices)
          .map(([t, c]) => `${t} $${(c / 100).toFixed(2)}`)
          .join(", ");
        console.log(`${pad("tiers for sale")}${tierList || "none"}`);
        const stripeKey = readEnvValue(secretsText, "STRIPE_SECRET_KEY");
        const fluxPayout = readEnvValue(configText, "PROVIDER_FLUX_PAYOUT_ADDRESS");
        console.log(`${pad("Pay by Flux")}${fluxPayout ? `ON — paid to ${fluxPayout}` : "off (PROVIDER_FLUX_PAYOUT_ADDRESS empty)"}`);
        console.log(
          `${pad("Stripe")}${
            stripeKey
              ? "configured"
              : current === "supporter"
                ? "not configured — a Supporter needs no Stripe account"
                : fluxPayout
                  ? "not configured — optional, you sell for FLUX"
                  : "NOT configured"
          }`
        );
        console.log(
          current === "supporter"
            ? "\nTo sell hardware:  fh-toolkit level --set operator"
            : "\nTo stop selling:   fh-toolkit level --set supporter"
        );
        return 0;
      }

      if (setTo !== "supporter" && setTo !== "operator") {
        die(`--set takes "supporter" or "operator", not "${setTo}".`);
      }
      const target: Level = setTo;
      const dryRun = args.includes("--dry-run");
      const yes = args.includes("--yes");

      // Non-interactive equivalents of the prompts, so this is testable and scriptable.
      // --price is repeatable: --price cumulus=25 --price nimbus=40, in DOLLARS — the
      // same flags as `fh-toolkit stripe`, which is the priced half of this on its own.
      const cliPrices = parsePriceFlags(args);
      const cliStripe = {
        secretKey: flag(args, "--stripe-key"),
        webhookSecret: flag(args, "--stripe-webhook"),
      };
      const cliFlux = flag(args, "--flux-address");

      let askedPrices: Record<string, number> | undefined;
      let askedStripe: { secretKey?: string; webhookSecret?: string } | undefined;
      let askedFlux: string | undefined;

      if (target === "operator") {
        // Live floors, same rule and same fallback note as `init`.
        const minimums =
          (await cachedTierMinimums(ctx, hubBaseUrl ?? "https://fluxhub.moltentech.us")) ??
          TIER_FLOORS_CENTS;

        // Below-floor prices are rejected before anything is written, so a bad --price
        // costs nothing rather than leaving a half-applied upgrade behind.
        refuseBadPrices(cliPrices, minimums);

        const wouldHavePrices = Object.keys({ ...prices, ...cliPrices }).length > 0;
        const wouldHaveStripe =
          cliStripe.secretKey !== undefined ||
          readEnvValue(secretsText, "STRIPE_SECRET_KEY") !== undefined;
        const alreadyDone = current === "operator" && wouldHavePrices && wouldHaveStripe;

        // Only ask when there is something missing AND someone to ask. `--yes` and a
        // non-TTY both mean "use what I gave you".
        const canAsk = !yes && process.stdin.isTTY === true;
        if (!alreadyDone && canAsk && Object.keys(cliPrices).length === 0) {
          await withPrompts(ctx, async (ask, askUntil) => {
            console.log("Upgrading to Operator — the same questions `init` asks a seller.\n");
            const selling = await askSellingAnswers(ask, askUntil, minimums);
            askedPrices = selling.tierPricesCents;
            askedStripe = {
              secretKey: selling.stripeSecretKey || undefined,
              webhookSecret: selling.stripeWebhookSecret || undefined,
            };
            askedFlux = selling.fluxPayoutAddress;
          });
        }
      }

      const plan = planLevelChange({
        configText,
        secretsText,
        ...(operatorText !== undefined ? { operatorText } : {}),
        slotCounts,
        target,
        prices: { ...askedPrices, ...cliPrices },
        fluxPayoutAddress: cliFlux ?? askedFlux,
        stripe: {
          secretKey: cliStripe.secretKey ?? askedStripe?.secretKey,
          webhookSecret: cliStripe.webhookSecret ?? askedStripe?.webhookSecret,
        },
        ...(hubBaseUrl ? { hubBaseUrl } : {}),
        ...(readmeText !== undefined ? { readmeText } : {}),
      });

      if (plan.noop) {
        console.log(`Already ${target}, priced and wired — nothing to change.`);
        return 0;
      }

      console.log(`level: ${plan.from ?? "(absent)"} → ${plan.to}\n`);
      printPlan(plan);

      // The names, checked BEFORE anything is written. A supporter who onboarded before
      // the VM prefix existed reaches the operator level through exactly this command,
      // and the re-ingest it ends with is where the hub pins the prefix — so this is the
      // last moment a wrong one is cheap. Fail-soft like the floors: an unreachable hub
      // is a note, not a refusal.
      let nameBlocking: string[] = [];
      if (hubBaseUrl) {
        const resp = await checkNames(hubBaseUrl, nameCheckRequestForConfig(configText, inventoryText), ctx.fetch ?? fetch);
        if (resp) {
          const found = describeNameFindings(resp);
          nameBlocking = found.blocking;
          for (const line of found.blocking) console.log(`\n  ✗ ${line}`);
          for (const line of found.advisory) console.log(`\n  ⚠️  ${line}`);
        } else {
          console.log(`\n  note: could not reach ${hubBaseUrl} to check your names — they are checked again at ingest.`);
        }
      }

      if (dryRun) {
        console.log("\n--dry-run: nothing written.");
        return 0;
      }
      if (nameBlocking.length > 0 && !yes) {
        die(
          `the hub refuses ${nameBlocking.length} of your names (above) — nothing written.\n` +
            "  Fix them (`fh-toolkit slug` for the slug/prefix, data/inventory.json for VM names), or pass --yes to write anyway."
        );
      }
      if (!yes && process.stdin.isTTY === true) {
        const answer = await withPrompts(ctx, async (ask) => (await ask("\nApply these changes? [y/N]")).toLowerCase());
        if (!answer.startsWith("y")) {
          console.log("nothing written.");
          return 1;
        }
      }

      // Backups first. This edits the two files an operator can least afford to lose,
      // and `.bak` costs nothing next to re-deriving a secrets.env by hand.
      writeFileSync(`${configPath}.bak`, configText, { mode: 0o600 });
      writeFileSync(configPath, plan.configText, { mode: 0o600 });
      const wroteSecrets = plan.secretsText !== secretsText;
      if (wroteSecrets) {
        if (existsSync(secretsPath)) writeFileSync(`${secretsPath}.bak`, secretsText, { mode: 0o600 });
        writeFileSync(secretsPath, plan.secretsText, { mode: 0o600 });
      }
      const wroteOperator = plan.operatorText !== undefined && plan.operatorText !== operatorText;
      if (wroteOperator) {
        writeFileSync(`${operatorPath}.bak`, operatorText!, { mode: 0o600 });
        writeFileSync(operatorPath, plan.operatorText!, { mode: 0o600 });
      }
      // README.txt carries no secrets and no settings, so no .bak: only its level lines moved.
      const wroteReadme = plan.readmeText !== undefined && plan.readmeText !== readmeText;
      if (wroteReadme) writeFileSync(readmePath, plan.readmeText!, { mode: 0o600 });
      const wrote = [
        "config.env",
        ...(wroteSecrets ? ["secrets.env"] : []),
        ...(wroteOperator ? [".env.operator"] : []),
        ...(wroteReadme ? ["README.txt"] : []),
      ];
      console.log(`\nWrote ${wrote.join(", ")} (previous versions kept as *.bak)\n`);
      for (const line of plan.nextSteps) console.log(line);
      return 0;
    }
    case "sign": {
      rejectUnknownFlags("sign", args, ["--dir", "--from-config", "--in", "--key", "--out"], ["--stdout"]);
      // Same defaults as `env`, for the same reason: every one of these names a file
      // `init` wrote into the directory you are standing in. The re-sign instruction that
      // `doctor` prints is the command an operator types most often, and it was 90
      // characters of paths they had no choice about.
      const dir = flag(args, "--dir") ?? ".";
      const inPath = flag(args, "--in");
      const keyPath = flag(args, "--key") ?? join(dir, "manifest-key.pem");
      const fromConfig = inPath ? flag(args, "--from-config") : (flag(args, "--from-config") ?? join(dir, "config.env"));
      const outPath = flag(args, "--out") ?? (args.includes("--stdout") ? undefined : join(dir, "manifest.json"));
      if (!existsSync(keyPath)) {
        die(`${keyPath} not found — run \`fh-toolkit keygen\` first, or pass --key <pem>.`);
      }
      if (fromConfig && !existsSync(fromConfig)) die(`${fromConfig} not found — pass --from-config <config.env>.`);

      const keyPem = readFileSync(keyPath, "utf8");
      let manifest: Record<string, unknown>;
      if (fromConfig) {
        manifest = signManifestFromConfig(readFileSync(fromConfig, "utf8"), keyPem);
      } else {
        const priv = importPrivateKeyPem(keyPem);
        const body = JSON.parse(readFileSync(inPath!, "utf8")) as Record<string, unknown>;
        body.pubkey = publicKeyBase64FromPrivate(priv);
        body.publishedAt = new Date().toISOString();
        const parsed = ProviderManifestBody.safeParse(body);
        if (!parsed.success) die(`manifest body invalid:\n${parsed.error.message}`);
        manifest = { ...body, signature: signManifestBody(body, priv) };
        if (!verifyManifestObject(manifest)) die("self-verification failed (internal)");
      }

      const out = JSON.stringify(manifest, null, 2) + "\n";
      if (outPath) {
        // Same 0600 rule as everything `init` writes. Note writeFileSync only applies a
        // mode when it CREATES the file — re-signing over an existing manifest.json keeps
        // whatever mode that file already has.
        writeFileSync(outPath, out, { mode: 0o600 });
        console.log(`Wrote signed manifest to ${outPath}. Publish it at your Coalition's /.well-known/mt-provider.json`);
      } else {
        process.stdout.write(out);
      }
      return 0;
    }
    case "env": {
      rejectUnknownFlags("env", args, ["--dir", "--from-config", "--manifest", "--out", "--secrets"], ["--stdout"]);
      // ⭐ Defaults, because `init` writes all four of these files under exactly these
      // names into one directory. Requiring three explicit paths meant the one command
      // standing between a finished scaffold and a deployable Flux app was also the
      // longest to type — and the runbook's own instruction ("run `fh-toolkit env`")
      // did not actually work as written.
      const dir = flag(args, "--dir") ?? ".";
      const fromConfig = flag(args, "--from-config") ?? join(dir, "config.env");
      const secretsPath = flag(args, "--secrets") ?? join(dir, "secrets.env");
      const manifestPath = flag(args, "--manifest") ?? join(dir, "manifest.json");
      const outPath = flag(args, "--out") ?? (args.includes("--stdout") ? undefined : join(dir, "env.json"));
      for (const [what, path] of [
        ["config.env", fromConfig],
        ["secrets.env", secretsPath],
        ["manifest.json", manifestPath],
      ] as const) {
        if (!existsSync(path)) {
          die(
            `${path} not found. \`env\` assembles the Flux environment from the files \`init\` wrote ` +
              `(${what} among them) — run it in that directory, or pass --dir <dir>.`
          );
        }
      }

      const config = parseConfigEnv(readFileSync(fromConfig, "utf8"));
      const secrets = parseConfigEnv(readFileSync(secretsPath, "utf8"));

      // Verify the manifest is validly signed BEFORE shipping it as env — refuse a
      // placeholder or a tampered/unsigned manifest. Accepts either a bare
      // ProviderManifest OR a SignedProviderManifest wrapper; the
      // whole object is shipped verbatim so the owner signature reaches MT via the
      // /.well-known publish path.
      const manifestObj = JSON.parse(readFileSync(manifestPath, "utf8"));
      const { manifest: innerManifest, ownerSignature: manifestOwnerSig } = unwrapManifest(manifestObj);
      if (!verifyManifestObject(innerManifest)) die(`${manifestPath}: manifest signature invalid — run 'sign' first`);
      if (manifestOwnerSig != null) {
        // A wrapper MUST carry a valid owner signature or we refuse it — never ship a
        // wrapper whose owner authorization doesn't verify.
        const parsed = ProviderManifest.safeParse(innerManifest);
        if (!parsed.success) die(`${manifestPath}: signed wrapper's manifest is invalid:\n${parsed.error.message}`);
        if (!parsed.data.ownerAddress) die(`${manifestPath}: signed manifest is missing ownerAddress`);
        if (!verifyManifestOwnerSignature(parsed.data, manifestOwnerSig)) {
          die(`${manifestPath}: owner wallet signature does not verify against ownerAddress — re-onboard at /onboard to re-issue the wrapper`);
        }
        if (config.OWNER_ADDRESS && config.OWNER_ADDRESS !== parsed.data.ownerAddress) {
          console.error(
            `warning: config.env OWNER_ADDRESS (${config.OWNER_ADDRESS}) differs from the signed ` +
              `manifest's ownerAddress (${parsed.data.ownerAddress}) — shipping the signed manifest's owner.`
          );
        }
      }

      const pairs: string[] = [];
      const put = (k: string, v: string | undefined): void => {
        if (v != null && v !== "") pairs.push(`${k}=${v}`);
      };
      const needCfg = (k: string): string => config[k] || die(`config.env: ${k} is required`);
      const needSecret = (k: string): string => secrets[k] || die(`secrets.env: ${k} is required`);

      // Non-secret runtime config from config.env (required + optional passthrough).
      put("PROVIDER_SLUG", needCfg("PROVIDER_SLUG"));
      put("MT_BASE_URL", needCfg("MT_BASE_URL"));
      for (const k of ["MT_PUBKEY", "OWNER_ADDRESS", "PORT", "TRIAL_DAYS", "SESSION_TTL_HOURS", "STATS_WINDOW_DAYS"]) {
        put(k, config[k]);
      }

      // TIER_PRICES_JSON is set explicitly in config.env ({tier: cents}); pass it through,
      // validating it is a JSON object of integer cents. Price is runtime-only and never
      // enters the signed manifest, so it changes without a re-sign.
      const pricesStr = needCfg("TIER_PRICES_JSON");
      let prices: unknown;
      try {
        prices = JSON.parse(pricesStr);
      } catch {
        die("config.env: TIER_PRICES_JSON is not valid JSON");
      }
      if (!prices || typeof prices !== "object" || Array.isArray(prices)) {
        die('config.env: TIER_PRICES_JSON must be an object like {"cumulus":700,"nimbus":20000}');
      }
      for (const [tier, cents] of Object.entries(prices as Record<string, unknown>)) {
        if (!Number.isInteger(cents)) die(`config.env: TIER_PRICES_JSON (${tier}): integer cents required`);
      }
      put("TIER_PRICES_JSON", JSON.stringify(prices));

      // Secrets from secrets.env. AGENT_KEY/COALITION_KEY used to be required here and
      // are no longer written at all — Phase E step 4 removed both from every code path,
      // and REQUIRING a dead credential to build env.json would have blocked every new
      // operator on a value /onboard no longer issues.
      

      // NO_STRIPE: Stripe is required only when a tier is actually listed for sale.
      // A self-hoster running their own nodes on Foundation collateral has no
      // customers and should never have needed a Stripe account — but both keys were
      // hard-required here, so env.json could not be built at all without one.
      //
      // ⚠️ Selling nothing means listing NO tiers. A tier priced at 0 is not
      // expressible: MT enforces a minimum (`TierInfo.minPriceCents`) and 422s anything
      // under it. Unrelated to a "free rental", which is an admin-ASSIGNED rental and
      // needs no Stripe account whatever the tier costs.
      //
      // Pay-by-Flux is the second rail: with PROVIDER_FLUX_PAYOUT_ADDRESS set (a signed
      // manifest field, validated when the manifest was rendered), paid tiers sell without
      // Stripe, and FLUX_PAYMENTS=true tells the Coalition to boot that way. The Coalition's
      // own check mirrors this one.
      const paidTiers = Object.keys(prices as Record<string, number>);
      const fluxPayout = (config.PROVIDER_FLUX_PAYOUT_ADDRESS ?? "").trim();
      if (fluxPayout) {
        if (!isFluxTAddress(fluxPayout)) die(`config.env: PROVIDER_FLUX_PAYOUT_ADDRESS is not a Flux t1…/t3… address: "${fluxPayout}"`);
        put("FLUX_PAYMENTS", "true");
      }
      if (paidTiers.length > 0) {
        const missing = ["STRIPE_SECRET_KEY", "STRIPE_WEBHOOK_SECRET"].filter((k) => !secrets[k]);
        if (missing.length > 0 && !fluxPayout) {
          die(
            `secrets.env: ${missing.join(" and ")} required because you list PAID tier(s): ` +
              `${paidTiers.join(", ")}. Use TIER_PRICES_JSON={} to sell nothing and skip Stripe, ` +
              `or set PROVIDER_FLUX_PAYOUT_ADDRESS in config.env to sell for FLUX without Stripe.`
          );
        }
        if (missing.length > 0) {
          console.error(
            `note: ${missing.join(" and ")} not set — card payments OFF; FLUX payments ON to ${fluxPayout}.`
          );
          if (secrets.STRIPE_SECRET_KEY) put("STRIPE_SECRET_KEY", secrets.STRIPE_SECRET_KEY);
          if (secrets.STRIPE_WEBHOOK_SECRET) put("STRIPE_WEBHOOK_SECRET", secrets.STRIPE_WEBHOOK_SECRET);
        } else {
          put("STRIPE_SECRET_KEY", secrets.STRIPE_SECRET_KEY);
          put("STRIPE_WEBHOOK_SECRET", secrets.STRIPE_WEBHOOK_SECRET);
        }
      } else if (secrets.STRIPE_SECRET_KEY || secrets.STRIPE_WEBHOOK_SECRET) {
        // Present but not needed: pass them through rather than dropping a key the
        // operator deliberately set, since dropping it would be its own silent failure.
        if (secrets.STRIPE_SECRET_KEY) put("STRIPE_SECRET_KEY", secrets.STRIPE_SECRET_KEY);
        if (secrets.STRIPE_WEBHOOK_SECRET) put("STRIPE_WEBHOOK_SECRET", secrets.STRIPE_WEBHOOK_SECRET);
      } else {
        console.error("note: no paid tiers listed — building env.json without Stripe keys.");
      }
      put("SESSION_SECRET", secrets.SESSION_SECRET);

      // Phase D. Optional, and carried through only when the operator actually holds one:
      // an empty value would make `loadCoalitionKey` throw at boot instead of falling back
      // to the bearer, turning a not-yet-cut-over operator into a Coalition that will not
      // start. Present-and-set is the cutover; absent is the status quo.
      //
      // Without this line the key had nowhere to go: /onboard shows it once, secrets.env
      // stores it, and env.json — the thing that becomes the Flux app env — dropped it.
      if (secrets.COALITION_SIGNING_KEY) put("COALITION_SIGNING_KEY", secrets.COALITION_SIGNING_KEY);

      // The signed manifest (bare, or the whole SignedProviderManifest wrapper),
      // minified to one line, served verbatim at /.well-known/mt-provider.json.
      put("MANIFEST_JSON", JSON.stringify(manifestObj));

      const out = JSON.stringify(pairs, null, 2) + "\n";
      if (outPath) {
        writeFileSync(outPath, out, { mode: 0o600 });
        console.error(
          `Wrote ${outPath} (${pairs.length} vars). Contains SECRETS — do NOT commit; ` +
            `import it into your Flux app's Environment Variables.`
        );
        if (canOffer(ctx, undefined)) {
          const show = await withPrompts(ctx, (ask) =>
            ask("Show env.json now, to paste into Flux's Import Environment Variables? It contains SECRETS (y/N)", "N")
          );
          if (show.toLowerCase().startsWith("y")) process.stdout.write("\n" + out + "\n");
        }
      } else {
        process.stdout.write(out);
      }
      return 0;
    }
    case "verify": {
      rejectUnknownFlags("verify", args, ["--in"]);
      const inPath = flag(args, "--in") ?? die("--in <manifest.json> required");
      const raw = JSON.parse(readFileSync(inPath, "utf8"));
      // Accept either shape an operator can hold: a bare manifest, or the
      // owner-signed wrapper they publish. Verifying the wrapper's top level
      // could only ever fail (it carries no `signature` of its own), which
      // told operators their VALID manifest was broken.
      const { manifest, ownerSignature } = unwrapManifest(raw);
      if (!verifyManifestObject(manifest)) {
        console.log("FAILED — manifest signature invalid");
        return 1;
      }
      if (ownerSignature == null) {
        console.log("OK — manifest signature valid (bare manifest, no owner authorization)");
        return 0;
      }
      // A wrapper is only as good as its owner signature; verify it too rather
      // than reporting OK on the ed25519 alone. Mirrors the checks in `env`.
      const parsed = ProviderManifest.safeParse(manifest);
      if (!parsed.success) {
        console.log("FAILED — signed wrapper's manifest is invalid");
        return 1;
      }
      if (!parsed.data.ownerAddress) {
        console.log("FAILED — signed manifest is missing ownerAddress");
        return 1;
      }
      if (!verifyManifestOwnerSignature(parsed.data, ownerSignature)) {
        console.log("FAILED — owner wallet signature does not verify against ownerAddress");
        return 1;
      }
      console.log(`OK — manifest + owner signature valid (owner ${parsed.data.ownerAddress})`);
      return 0;
    }
    // The small-RAM recipe, checked on one host. The API cannot see zram, swap placement or
    // ksmtuned, so this prints a read-only script for the host itself — straight to stdout,
    // nothing else on it, because the documented use is a pipe into `ssh root@<host> bash`.
    case "host-check": {
      rejectUnknownFlags("host-check", args, ["--dir", "--room"]);
      const od = readOperatorDir("host-check", dirFlag(args));
      const names = od.currentHosts.map((h) => h.name);
      // `--room` may name a tier: `host-check pve20 --room nimbus`.
      const roomAt = args.indexOf("--room");
      const roomTier = roomAt >= 0 && TIER_DEFAULT_MB[args[roomAt + 1] ?? ""] !== undefined ? args[roomAt + 1] : undefined;
      const positional = args.filter(
        (a, i) => !a.startsWith("--") && args[i - 1] !== "--dir" && !(i === roomAt + 1 && roomTier !== undefined)
      );
      if (names.length === 0) die(`no hosts in ${od.inventoryLabel} — run \`fh-toolkit inventory\` first.`);
      const name = positional[0] ?? (names.length === 1 ? names[0] : undefined);
      if (name === undefined) die(`which host? fh-toolkit host-check <host> — one of: ${names.join(", ")}`);
      const host = od.currentHosts.find((h) => h.name === name);
      if (!host) die(`${name} is not in ${od.inventoryLabel} — one of: ${names.join(", ")}`);
      process.stdout.write(hostCheckScript(host, pkgVersion(), { room: roomAt >= 0, roomTier }));
      return 0;
    }
    // Burn-in for an empty host: a script for the host itself, like host-check, that boots
    // burn VMs sized like the host's planned nodes and reports whether the HOST holds up.
    case "burn": {
      rejectUnknownFlags("burn", args, ["--dir", "--plan", "--fill"], ["--keep", "--no-retry"]);
      const od = readOperatorDir("burn", dirFlag(args));
      const names = od.currentHosts.map((h) => h.name);
      const valueOf = (flag: string) => (args.indexOf(flag) >= 0 ? args[args.indexOf(flag) + 1] : undefined);
      const planText = valueOf("--plan");
      const fill = valueOf("--fill");
      const positional = args.filter((a, i) => !a.startsWith("--") && !["--dir", "--plan", "--fill"].includes(args[i - 1] ?? ""));
      if (names.length === 0) die(`no hosts in ${od.inventoryLabel} — run \`fh-toolkit inventory\` first.`);
      const name = positional[0] ?? (names.length === 1 ? names[0] : undefined);
      if (name === undefined) die(`which host? fh-toolkit burn <host> — one of: ${names.join(", ")}`);
      const host = od.currentHosts.find((h) => h.name === name);
      if (!host) die(`${name} is not in ${od.inventoryLabel} — one of: ${names.join(", ")}`);
      let plan;
      if (planText !== undefined) {
        const parsed = parseBurnPlan(planText);
        if (parsed.error) die(`--plan ${parsed.error}`);
        plan = parsed.plan;
      }
      if (fill !== undefined && !/^(max|[1-9][0-9]?)$/.test(fill)) die("--fill is max or a percent, 1..99");
      process.stdout.write(burnScript(host, pkgVersion(), { plan, fill, keep: args.includes("--keep"), noRetry: args.includes("--no-retry") }));
      return 0;
    }
    // Which build am I? The image refreshes on a stamp file, so "the fix is merged"
    // and "the fix is what just ran" are different claims. This is how to tell them apart
    // without diffing help text against the repo.
    // The wrapper prints itself. It used to live only in the docs, which is how tom went a
    // whole rename without noticing: his shell still defined `mt-manifest()` against an
    // image name that no longer publishes, and nothing on either side could say so.
    case "wrapper": {
      rejectUnknownFlags("wrapper", args, [], ["--toolkit", "--agent", "--version"]);
      const only = args.includes("--agent")
        ? ("agent" as const)
        : args.includes("--toolkit")
          ? ("toolkit" as const)
          : undefined;
      // Straight to stdout, nothing else on it — the documented use is a redirect, and a
      // stray banner would end up inside the operator's shell rc.
      process.stdout.write(wrapperScript({ build: readBuildInfo(process.env, pkgVersion()), only }));
      return 0;
    }
    case "version":
    case "--version":
    case "-v": {
      console.log(buildLine());
      return 0;
    }
    // Reaching the CLI at all means the shell function did NOT consume it — so the
    // operator is on an alias, a hand-written `docker run`, or a wrapper predating
    // `--refresh`. That is the actual finding, and it is worth more than "unknown
    // command": the image cannot pull itself, so the fix is always in the wrapper.
    // Same shape as `--refresh`: handled by the shell function, so reaching the CLI is
    // itself the diagnosis.
    case "--update-wrapper":
      console.log(
        "`--update-wrapper` is handled by the fh-toolkit SHELL FUNCTION, not by this CLI —\n" +
          "the CLI runs inside the container and cannot write to your home directory.\n" +
          "Reaching me means your wrapper predates it, or you are not using the wrapper.\n\n" +
          "Install or replace it by hand:\n" +
          "  docker run --rm ghcr.io/w2vy/fh-toolkit:latest wrapper > ~/.fh-toolkit.sh\n" +
          "  . ~/.fh-toolkit.sh\n\n" +
          "and source it from your shell rc, with a line that never changes again:\n" +
          "  [ -f ~/.fh-toolkit.sh ] && . ~/.fh-toolkit.sh"
      );
      return 1;
    case "--update-agent":
      // Retired 2026-09-13 (wrapper v5): it was an alias for `fh-agent update`, and two
      // names for one act meant every doc had to explain both. A v4 wrapper still consumes
      // it shell-side; a v5 wrapper hands it here.
      console.log("`fh-toolkit --update-agent` is retired — the agent has its own verbs now:\n" +
        "  fh-agent update      pull the newest build and restart onto it\n" +
        "  fh-agent start | stop | restart | status | logs\n" +
        "(missing? fh-toolkit --update-wrapper)");
      return 1;
    case "--refresh":
      console.log(
        "`--refresh` is handled by the fh-toolkit SHELL FUNCTION, not by this CLI —\n" +
          "the CLI runs inside the container and cannot replace its own image. Reaching\n" +
          "me means your wrapper predates it, or you are not using the wrapper.\n\n" +
          "Pull directly:\n" +
          "  docker pull ghcr.io/w2vy/fh-toolkit:latest\n\n" +
          "Or re-paste the current shell function from Step 0.5 of\n" +
          "docs/operator-onboarding.md — it also mounts /etc/hosts, so Proxmox\n" +
          "hostnames resolve inside the container."
      );
      return 1;
    case "help":
    case "--help":
    case "-h":
    default:
      console.log(
        "usage: fh-toolkit <keygen|coalition-keygen|init|slug|proxmox|stripe|inventory|console-auth|level|doctor|diagnose|host-check|burn|sign|env|verify|wrapper|version> [options]\n"
      );
      console.log("  keygen           [--out <dir>]");
      console.log("  coalition-keygen [--out <dir>]   Phase D signing key (operator-held custody)");
      console.log("  init      [--out <dir>] [--answers <answers.json>] [--force]");
      console.log("  slug      [--dir <dir>] [--force]              your slug, VM name prefix and hub, checked");
      console.log("            against Flux Hub; before init, or later to re-check or move hubs");
      console.log("  proxmox   [--dir <dir>] [--url <u> --token-id <id> --token-secret <s>] [--no-probe] [--yes]");
      console.log("            the agent's Proxmox token in .env.operator, verified");
      console.log("  stripe    [--dir <dir>] [--price <tier>=<usd>]... [--stripe-key <k>] [--stripe-webhook <k>] [--flux-address <t1…>]");
      console.log("            [--dry-run] [--yes]              prices, listing and Stripe keys — the selling block");
      console.log("  inventory [--dir <dir>] [--hosts <hosts.json>] [--dry-run]");
      console.log("            hosts, storage and slots → data/inventory.json, HOSTS, storage lines, listing counts");
      console.log("  (slug → proxmox → stripe → inventory is what `init` asks, one file at a time; each");
      console.log("   works instead of init on a fresh directory, or after setup to change one thing)");
      console.log("  console-auth [--dir <dir>] [--ssh-key <key|file.pub>] [--console-password] [--console-hash <h>] [--clear]");
      console.log("            your SSH key + console password on nodes the agent provisions (default: none, locked)");
      console.log("  level     [--dir <dir>]                      show your level, tiers and Stripe state");
      console.log("            --set <supporter|operator> [--price <tier>=<usd>] [--stripe-key <k>] [--flux-address <t1…>]");
      console.log("            [--stripe-webhook <k>] [--dry-run] [--yes]");
      console.log("  doctor    [--dir <dir>] [--check-proxmox] [--check-stripe] [--check-hub]");
      console.log("  diagnose  [--dir <dir>] [--vm <name>] [--note <text>] [--dry-run]   a support file, secrets removed");
      console.log("  host-check [<host>] [--room [<tier>]] [--dir <dir>]  small-RAM host? prints a read-only check");
      console.log("            to run ON the host: fh-toolkit host-check pve1 | ssh root@pve1 bash");
      console.log("  burn [<host>] [--plan nimbus:1,...] [--fill max|<pct>] [--keep] [--no-retry] [--dir <dir>]");
      console.log("            burn-in an EMPTY host: fh-toolkit burn pve1 | ssh root@pve1 bash");
      console.log("            --room: the largest node (stratus/nimbus/cumulus) the host could add;");
      console.log("            --room nimbus: what one more nimbus is short of, the fixes, then the steps");
      console.log("  sign      [--dir <dir>] [--key <pem>] [--from-config <config.env>|--in <body.json>]");
      console.log("            [--out <manifest.json>] [--stdout]   defaults to what `init` wrote");
      console.log("  env       [--dir <dir>] [--from-config <config.env>] [--secrets <secrets.env>]");
      console.log("            [--manifest <manifest|signed-manifest.json>] [--out <env.json>] [--stdout]");
      console.log("            defaults to the files `init` wrote in the current directory");
      console.log("  verify    --in <manifest.json>");
      console.log("  wrapper   [--toolkit|--agent]   print the shell functions for these tools");
      console.log("  version   which build of this CLI is running (paste it into a bug report)");
      console.log("  help      this list\n");
      console.log("Every path defaults to the file `init` wrote in the current directory,");
      console.log("so `doctor`, `sign` and `env` normally take no arguments at all.\n");
      console.log("doctor's live checks are opt-in and read-only:");
      console.log("  --check-proxmox  the token works, and the VM storage does not spin");
      console.log("  --check-stripe   the webhook is registered, on YOUR account");
      console.log("  --check-hub      Flux Hub and your Coalition still accept your keys\n");
      // Documented HERE even though the wrapper implements it: the operator has no way
      // to tell which half of `fh-toolkit` a flag belongs to, and the one flag they
      // need when this CLI is out of date is the one it cannot carry out itself.
      console.log("Updating this tool:");
      console.log("  fh-toolkit --refresh          pull the newest image, then stop");
      console.log("  fh-toolkit --refresh <cmd>    pull, then run <cmd>");
      console.log("  fh-toolkit --update-wrapper   reinstall the shell functions themselves");
      console.log("Handled by the shell function, not by this CLI — a container can neither");
      console.log("replace its own image nor write to your home directory. Left alone the");
      console.log("wrapper re-pulls every 15 minutes, so `version` above is what is RUNNING.\n");
      console.log("The agent is a separate command: `fh-agent doctor` is its preflight, and");
      console.log("`fh-agent start|stop|restart|status|logs|update` run its loop.");
      console.log("Full reference: docs/fh-toolkit.md in the moltentech-operator repo.");
      // `help` asked for this; an unknown subcommand got it as an error message.
      const asked = cmd === undefined || cmd === "help" || cmd === "--help" || cmd === "-h";
      return asked ? 0 : 1;
  }
}

/**
 * Split a session line the way a shell would, so `sign --out "my dir/manifest.json"`
 * survives. Deliberately small: quotes and nothing else. There is no globbing, no
 * variable expansion and no `!` escape, because a session is the same seven commands
 * with state, not a shell — a half-implemented shell is worse than none.
 */
export function tokenize(line: string): string[] {
  const out: string[] = [];
  let cur = "";
  let quote: '"' | "'" | null = null;
  let started = false;
  for (const ch of line) {
    if (quote) {
      if (ch === quote) quote = null;
      else cur += ch;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      started = true;
      continue;
    }
    if (/\s/.test(ch)) {
      if (started) out.push(cur);
      cur = "";
      started = false;
      continue;
    }
    cur += ch;
    started = true;
  }
  if (started) out.push(cur);
  return out;
}

export const HISTORY_FILE = ".fh-toolkit-history";
const HISTORY_MAX = 500;
/**
 * First line of every history file this version writes. A file without it predates the
 * fix below and may hold prompt answers — passwords included — so it is deleted unread.
 */
export const HISTORY_MARKER = "# fh-toolkit history: commands only";

/**
 * The commands typed at `fh-toolkit>`, and nothing else.
 *
 * ⚠️ Readline adds EVERY line entered in terminal mode to its history, `rl.question()`
 * answers included, and the session's readline is the one every prompt uses. Muting the
 * echo in `askHidden` hides an answer from the screen, not from the history. Up to 0.6.56
 * the history was saved as readline kept it, so `init`'s root@pam password, a Proxmox
 * token secret and a pasted COALITION_SIGNING_KEY landed in this file in plain text
 * (found 2026-11-29). Redacting cannot fix that — a password is never saved anywhere for
 * a redactor to recognise — so answers are never kept: the list is ours, and readline's
 * copy is replaced with it before every `fh-toolkit>` prompt.
 */
export class CommandHistory {
  private commands: string[];

  constructor(private readonly dir: string) {
    this.commands = CommandHistory.load(dir);
  }

  private static load(dir: string): string[] {
    const path = join(dir, HISTORY_FILE);
    let text: string;
    try {
      text = readFileSync(path, "utf8");
    } catch {
      return [];
    }
    const lines = text.split("\n");
    if (lines[0] !== HISTORY_MARKER) {
      try {
        unlinkSync(path);
      } catch {
        // A read-only mount: nothing written there either, so nothing more to lose.
      }
      return [];
    }
    return lines.slice(1).filter(Boolean).slice(-HISTORY_MAX);
  }

  /** Newest first, as readline's `history` option and property want it. */
  forReadline(): string[] {
    return [...this.commands].reverse();
  }

  /** Before each `fh-toolkit>` prompt: drop whatever the last command's prompts added. */
  resetReadline(rl: Interface): void {
    (rl as unknown as { history: string[] }).history = this.forReadline();
  }

  /** A line typed at `fh-toolkit>`. Blank lines and a repeat of the last one are not kept. */
  record(line: string): void {
    const cmd = line.trim();
    if (!cmd || this.commands.at(-1) === cmd) return;
    this.commands.push(cmd);
    if (this.commands.length > HISTORY_MAX) this.commands = this.commands.slice(-HISTORY_MAX);
    try {
      writeFileSync(join(this.dir, HISTORY_FILE), [HISTORY_MARKER, ...this.commands].join("\n") + "\n", { mode: 0o600 });
    } catch {
      // A read-only mount is not a reason to lose the session.
    }
  }
}

/**
 * Inside the session a command is typed WITHOUT the `fh-toolkit ` prefix, so every hint the
 * commands print (`fh-toolkit keygen`, `fh-toolkit doctor --check-proxmox`) is rewritten to
 * what the operator would actually type at the prompt. Only backticked commands; wrapper
 * flags (`fh-toolkit --refresh`) run in the HOST shell and are left alone.
 */
export function sessionText(s: string): string {
  return s.replace(/`fh-toolkit (?!-)/g, "`");
}

/** Pass everything the commands print through `fn`; returns the undo. */
function rewriteConsole(fn: (s: string) => string): () => void {
  const { log, error } = console;
  const map = (a: unknown[]) => a.map((x) => (typeof x === "string" ? fn(x) : x));
  console.log = (...a: unknown[]) => log(...map(a));
  console.error = (...a: unknown[]) => error(...map(a));
  return () => {
    console.log = log;
    console.error = error;
  };
}

/**
 * The interactive session. One `docker run -it` for many commands, which buys three
 * things a one-shot cannot: a real TTY for `init`'s prompts, state carried between
 * commands (see `Ctx`), and one mount decision instead of one per command.
 */
async function session(ctx: Ctx): Promise<number> {
  const history = new CommandHistory(ctx.dir);
  const rl = createInterface({
    input: process.stdin,
    output: process.stdout,
    history: history.forReadline(),
    historySize: HISTORY_MAX,
  });
  // Commands that ask questions reuse this rather than opening a second interface on the
  // same TTY, which would echo every keystroke twice.
  ctx.rl = rl;

  // Just the identity lines. formatBuildInfo's trailing "older than you expect?" note is
  // written for someone reading `version` output in a bug report, not for a banner
  // printed every time a session opens.
  console.log(buildLine().split("\n\n")[0]);
  console.log(`directory: ${ctx.dir}`);
  const wrapper = wrapperStatus(process.env);
  if (wrapper.state !== "current") {
    // One line, once per session. The alternative — saying it per command — is how a
    // warning stops being read.
    console.log(`⚠️  ${wrapper.message} — fix: ${wrapper.fix}`);
  }
  console.log("`help` lists the commands. `exit` or Ctrl-D leaves.\n");

  for (;;) {
    let line: string;
    history.resetReadline(rl);
    try {
      line = await rl.question("fh-toolkit> ");
    } catch {
      break; // Ctrl-C on the prompt
    }
    if (line === null || line === undefined) break;
    history.record(line);
    // `# …` is a note to self (or to whoever reads the transcript), not a command.
    if (line.trim().startsWith("#")) continue;
    const argv = tokenize(line);
    if (argv.length === 0) continue;
    const [cmd, ...args] = argv;
    if (cmd === "exit" || cmd === "quit") break;
    const restore = rewriteConsole(sessionText);
    try {
      await runCommand(cmd, args, ctx);
    } catch (e) {
      // A bad command ends the COMMAND, not the session. That is the whole reason
      // `die` throws rather than exits.
      if (e instanceof CliError) console.error(`error: ${e.message}`);
      else console.error(`error: ${(e as Error).message ?? String(e)}`);
    } finally {
      restore();
    }
    console.log("");
  }
  rl.close();
  // stdin is still open on the readline's behalf; a session that has said goodbye
  // should not hang waiting for it.
  process.stdin.pause();
  console.log("bye");
  return 0;
}

async function main(): Promise<void> {
  const [cmd, ...args] = process.argv.slice(2);
  // The mounted directory IS the working directory (`-v "$PWD:/work"`, WORKDIR /work),
  // and a session cannot cd — so the pinned dir and every command's `.` default are the
  // same directory for the life of the process, and nothing needs rewiring.
  const ctx: Ctx = { dir: process.cwd(), interactive: cmd === undefined };

  if (cmd === undefined) {
    // No arguments and no terminal is the wrapper being invoked without `-t` (or from a
    // script). Printing usage beats opening a session that reads EOF and vanishes —
    // which is exactly how the missing `-t` used to make `init` look half-broken.
    if (!process.stdin.isTTY || !process.stdout.isTTY) {
      console.error(
        "error: no command given, and this is not a terminal.\n" +
          "  Interactive session needs a TTY — run the wrapper with `docker run -it`.\n" +
          "  Otherwise pass a command: `fh-toolkit help` lists them."
      );
      process.exit(1);
    }
    process.exit(await session(ctx));
  }

  try {
    process.exit(await runCommand(cmd, args, ctx));
  } catch (e) {
    if (e instanceof CliError) {
      console.error(`error: ${e.message}`);
      process.exit(1);
    }
    throw e;
  }
}

// Only when this file IS the program. Importing it (the session tests do) must not
// launch a second CLI — the ENTRYPOINT runs `tsx /pkg/src/cli.ts`, so argv[1] is this
// file there and the guard is transparent in the image.
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main();
}
