import { execFile } from "node:child_process";
import type { ExecFileException } from "node:child_process";
import { writeFileSync, unlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import type { Job, FailureClass, InventoryHost, VmMemoryMb } from "@moltentech/protocol";
import type { AgentConfig } from "./config";
import { forNode, hasOwnEndpoint, reloadInventory } from "./config";
import { credsComplete, hostEnvKeys, hostEnvSuffix, missingHostKeys } from "@moltentech/protocol/proxmox-hosts";
import { checkOwnerAuth } from "./owner-auth";
import { allocateVmId, VMID_MIN, VMID_MAX } from "./vmid";
import { getClusterVmIds, getNodeStatuses, getQemuList, setVmName } from "./health";
import { freshStopDeps, hardStopIfFresh, type FreshStopDeps } from "./fresh-vm-stop";
import { existingVmFence, existingVmFor, planRename, toListing } from "./existing-vm";
import { needsTwinFence, twinVmFence } from "./twin-vm";
import { ensureDatedIso } from "./iso-name";
import type { VmListing } from "./existing-vm";

export type ExecResult = { ok: boolean; message?: string; vmId?: number; failureClass?: FailureClass };
export type Executor = (job: Job, cfg: AgentConfig) => Promise<ExecResult>;

/**
 * Dry-run executor: acknowledges the job without touching Proxmox. Used in tests
 * and whenever the local Proxmox isn't configured, so the agent↔MT control plane
 * can run (and be verified) independently of a live hypervisor.
 */
export const dryRunExecutor: Executor = async (job) => ({
  ok: true,
  message: `[dry-run] ${job.action} ${job.slot.vmName} on ${job.slot.nodeName}`,
});

/**
 * Emit a value as a YAML double-quoted scalar. A JSON string literal is a valid YAML
 * 1.x double-quoted scalar (`\n`, `\"`, `\\`, `\uXXXX` all decode identically under
 * PyYAML `safe_load`), so the parsed value is byte-identical to the input while newlines
 * / quotes / indentation can no longer break out and inject YAML structure. Numeric and
 * boolean fields are emitted bare (they must keep their YAML type and aren't injectable).
 */
function yamlStr(v: string | number): string {
  return JSON.stringify(String(v));
}

/**
 * Build the arcane-mage provision YAML from a Job + the agent's LOCAL host config.
 * Mirrors apps/web/src/lib/yaml-generator.ts, but every hypervisor/host value comes
 * from the operator's own config (MT never sends Proxmox creds or storage IDs) and
 * the identity key arrives already decrypted in the Job. Pure + unit-testable.
 *
 * All string values go through `yamlStr()` — customer-controlled fields (flux_id,
 * identity_key, tx_id, discord/telegram) MUST NOT be interpolated raw, or a crafted
 * value with newlines could inject sibling YAML keys (e.g. override `hypervisor`).
 */
/**
 * The host settings a provision runs with: `slot` → inventory host → `.env.operator`.
 *
 * Until 0.11.24 the inventory's host-level `network` / `storageImages` / `storageIso` were
 * reported to the hub and then IGNORED here — `PROXMOX_*` in .env.operator was the only
 * fallback under the slot. A fleet with different bridges per host (pve20 vmbr186, pve40
 * vmbr184, the rest vmbr0) had to carry the bridge on every slot, and doctor's
 * STORAGE_DECLARED_NOT_USED existed only to shout about the dead fields (tom, 2026-09-19:
 * "the PROXMOX defaults are more trouble than they're worth"). Now the inventory host row
 * for the slot's node is honoured, and the env lines are what they read as: defaults.
 */
export function effectiveHost(cfg: AgentConfig, inventoryHost?: InventoryHost): AgentConfig["host"] {
  if (!inventoryHost) return cfg.host;
  return {
    ...cfg.host,
    network: inventoryHost.network ?? cfg.host.network,
    storageImages: inventoryHost.storageImages ?? cfg.host.storageImages,
    storageIso: inventoryHost.storageIso ?? cfg.host.storageIso,
  };
}

/**
 * The three storages a provision names, resolved exactly as the YAML writes them. One source
 * for both, so the failure message can never report a storage the YAML did not use.
 */
export function provisionStorages(job: Job, h: AgentConfig["host"]): { images: string; iso: string; import: string } {
  return { images: job.slot.storagePool ?? h.storageImages, iso: h.storageIso, import: h.storageImport };
}

/**
 * The failure-message line naming those storages. arcane-mage refuses a wrong one with
 * `Storage type missing on hypervisor`, which names none, and the YAML that held them is
 * deleted after the run — so without this line the admin log cannot say which storage it was
 * (2026-10-05: answering that took a round trip to the operator).
 */
export function storageLine(st: ReturnType<typeof provisionStorages>): string {
  return `[storage] images=${st.images} iso=${st.iso} import=${st.import}`;
}

/** The declared host row for a slot's Proxmox node, by `nodeName` then `name`. */
export function inventoryHostFor(hosts: InventoryHost[], nodeName: string): InventoryHost | undefined {
  return hosts.find((h) => h.nodeName === nodeName) ?? hosts.find((h) => h.name === nodeName);
}

export function buildProvisionYaml(job: Job, cfg: AgentConfig, vmIdOverride?: number, inventoryHost?: InventoryHost): string {
  const { slot, nodeConfig } = job;
  if (!nodeConfig) throw new Error(`Job ${job.jobId} has no nodeConfig (required to provision)`);
  // Fail here, with the fix in the message, rather than emitting `iso_name: ""` and
  // letting arcane-mage fail on empty boot media halfway through creating a VM.
  if (!cfg.host.arcaneIso) {
    throw new Error(
      `Job ${job.jobId}: ARCANE_ISO is not set. Set it to the exact ISO filename on this ` +
        "host (dated, e.g. FluxLive-1775071308.iso — see " +
        "https://images.runonflux.io/arcane/api/latest_release), or declare inventory so " +
        "ISO auto-refresh keeps it current."
    );
  }
  const h = effectiveHost(cfg, inventoryHost);
  const L: string[] = [];
  // D3-B: a rotated id, used only when MT sent no pin. `slot.vmId` still wins — that
  // is the operator's own per-slot `vmId` from inventory.json, a deliberate choice.
  const vmId = slot.vmId ?? vmIdOverride ?? null;

  L.push("nodes:");
  L.push("  - hypervisor:");
  L.push(`      node: ${yamlStr(slot.nodeName)}`);
  L.push(`      vm_name: ${yamlStr(slot.vmName)}`);
  L.push(`      node_tier: ${yamlStr(slot.tier)}`);
  L.push(`      network: ${yamlStr(slot.network ?? h.network)}`);
  L.push(`      iso_name: ${yamlStr(h.arcaneIso)}`);
  const st = provisionStorages(job, h);
  L.push(`      storage_images: ${yamlStr(st.images)}`);
  L.push(`      storage_iso: ${yamlStr(st.iso)}`);
  L.push(`      storage_import: ${yamlStr(st.import)}`);
  L.push("      start_on_creation: true");
  if (vmId != null) L.push(`      vm_id: ${vmId}`);
  if (slot.startupConfig) L.push(`      startup_config: ${yamlStr(slot.startupConfig)}`);
  // Forwarded verbatim, never inspected: see the no-gating rule on JobSlot.vmTags.
  // yamlStr() is mandatory here — vmDescription is multi-line by design.
  if (slot.vmTags) L.push(`      tags: ${yamlStr(slot.vmTags)}`);
  if (slot.vmDescription) L.push(`      description: ${yamlStr(slot.vmDescription)}`);
  if (slot.diskLimit != null) L.push(`      disk_limit: ${slot.diskLimit}`);
  // Host-level, opt-in: only the inventory host row carries it (never .env.operator).
  const memoryMb = inventoryHost?.vmMemoryMb?.[slot.tier as keyof VmMemoryMb];
  if (memoryMb != null) L.push(`      memory_mb: ${memoryMb}`);
  if (slot.cpuLimit != null) L.push(`      cpu_limit: ${slot.cpuLimit}`);
  if (slot.networkLimit != null) L.push(`      network_limit: ${slot.networkLimit}`);
  // Proxmox tags the NIC (`net0` `tag=`); the guest never sees the VLAN. Never also write
  // `network.vlan`: arcane-mage refuses both, since every frame would be tagged twice.
  // In-guest tagging left GCNLab's ion8 node with no network (DG-0003, 2026-12-09).
  if (slot.vlan != null) L.push(`      vlan_tag: ${slot.vlan}`);

  L.push("    system:");
  L.push(`      hostname: ${yamlStr(slot.vmName)}`);
  // A crypt(3) hash sets the console password. Anything else (`!`, the agent's "locked"
  // default, or empty) is a node with no console login, said as arcane-mage asks:
  // `console_login: false`. Since RunOnFlux/arcane-mage#39 a `hashed_console: '!'` reads
  // as "no password given" and the provision is refused (DG-0004, 2026-12-09).
  if (/^\$/.test(h.consoleHash ?? "")) L.push(`      hashed_console: ${yamlStr(h.consoleHash)}`);
  else L.push("      console_login: false");
  if (h.sshPubkey) L.push(`      ssh_pubkey: ${yamlStr(h.sshPubkey)}`);

  L.push("    network:");
  L.push("      ip_allocation: static");
  L.push("      address_config:");
  L.push(`        address: ${yamlStr(slot.lanIp)}`);
  L.push(`        gateway: ${yamlStr(slot.gateway)}`);
  L.push("        dns:");
  L.push(`          - ${yamlStr(slot.dns1)}`);
  L.push(`          - ${yamlStr(slot.dns2)}`);
  if (slot.rateLimit != null) L.push(`      rate_limit: ${slot.rateLimit}`);

  L.push("    fluxnode:");
  L.push("      identity:");
  L.push(`        flux_id: ${yamlStr(nodeConfig.fluxId)}`);
  L.push(`        identity_key: ${yamlStr(nodeConfig.fluxIdentityKey)}`);
  L.push(`        output_id: ${nodeConfig.collateralVout}`);
  L.push(`        tx_id: ${yamlStr(nodeConfig.collateralTxid)}`);
  L.push("      network:");
  L.push(`        upnp_port: ${slot.apiPort}`);
  L.push(`        router_address: ${yamlStr(slot.gateway)}`);

  const hasDiscord = nodeConfig.discordUserId && nodeConfig.discordWebhook;
  const hasTelegram = nodeConfig.telegramBotToken && nodeConfig.telegramChatId;
  if (hasDiscord || hasTelegram) {
    L.push("      notifications:");
    if (hasDiscord) {
      L.push("        discord:");
      L.push(`          user_id: ${yamlStr(nodeConfig.discordUserId!)}`);
      L.push(`          webhook_url: ${yamlStr(nodeConfig.discordWebhook!)}`);
    }
    if (hasTelegram) {
      L.push("        telegram:");
      L.push(`          bot_token: ${yamlStr(nodeConfig.telegramBotToken!)}`);
      L.push(`          chat_id: ${yamlStr(nodeConfig.telegramChatId!)}`);
    }
  }

  return L.join("\n") + "\n";
}

/** One entry of arcane-mage's per-stage provisioning trace. */
type AmStep = { ok?: boolean; message?: string };

export type AmResult = {
  error: ExecFileException | null;
  stdout: string;
  stderr: string;
  json: {
    ok?: boolean;
    error?: string;
    vm_id?: number;
    changed?: boolean;
    iso?: string;
    build?: string;
    severity?: string;
    release?: string;
    /**
     * Per-host provisioning trace. arcane-mage has always emitted this under
     * `--json` (`__main__.py` builds it from the provisioner's step callback),
     * but the agent never declared it and so silently dropped it — which is why
     * a failure only ever reported the hardcoded generic `error: "Provisioning
     * failed"` plus whatever noise was on stderr.
     */
    nodes?: Array<{
      hostname?: string;
      ok?: boolean;
      /** May arrive as a STRING on the provision path — see `coerceVmId`. */
      vm_id?: number | string;
      steps?: AmStep[];
    }>;
    /** `deprovision --vm-name` answers for one VM: its steps are here, with no `nodes[]`. */
    steps?: AmStep[];
  } | null;
};

/** Invoke the arcane-mage CLI with the LOCAL Proxmox creds as subcommand options. */
/**
 * Replace every occurrence of the Proxmox token secret with a placeholder.
 *
 * Found live on staging 2026-08-09: a failed provision stored
 * `Command failed: arcane-mage provision --url … --token mt-agent@pve!agent=<secret> …`
 * in `ProvisionLog.output`, which renders verbatim in `/admin/logs`. `execFile` builds
 * its error message from the full argv, so ANY non-zero exit leaked the credential into
 * MT's database — on prod as well as staging, for every operator.
 *
 * Substring replacement rather than a pattern: the secret is known exactly here, and a
 * `--token \S+` regex would miss it wherever arcane-mage echoes the value on its own
 * (tracebacks, request logs) without the flag in front of it.
 */
export function redactToken(text: string, secret?: string): string {
  // A one- or two-character "secret" would turn the whole text into placeholders; only
  // redact something long enough to actually be a credential.
  if (!secret || secret.length < 8) return text;
  return text.split(secret).join("<redacted>");
}

/**
 * argv for an arcane-mage call. The token is deliberately NOT here: argv is readable by any
 * process on the host (`/proc/<pid>/cmdline`, `ps`), and on 2026-09-26 the pve50 onboarding
 * showed `--token fh-agent@pve!agent=<secret>` in the agent container's process list for the
 * whole 9-minute ISO refresh. arcane-mage reads the token from stdin when `--token` is absent
 * and stdin is not a terminal (`_resolve_connection`), so `runArcaneMage` writes it there.
 */
export function arcaneMageArgv(args: string[], url: string): string[] {
  const [subcommand, ...rest] = args;
  return [subcommand!, "--url", url, ...rest];
}

/**
 * Why Proxmox cannot be called for `nodeName`, or null when its credentials are all there. A host
 * with some of its own three is refused, never sent to the plain endpoint: that is another machine.
 */
export function credsProblem(cfg: AgentConfig, nodeName: string): string | null {
  const creds = forNode(cfg, nodeName).proxmox;
  if (credsComplete(creds)) return null;
  return hasOwnEndpoint(cfg, nodeName)
    ? `Proxmox credentials for ${nodeName} are incomplete: set ${missingHostKeys(hostEnvSuffix(nodeName), creds).join(", ")} in .env.operator, then fh-agent restart`
    : `Proxmox creds not configured for ${nodeName} (set PROXMOX_URL/TOKEN_ID/TOKEN_SECRET or AGENT_DRY_RUN=1)`;
}

/** arcane-mage against the endpoint that has `nodeName`. */
function runArcaneMage(args: string[], agentCfg: AgentConfig, nodeName: string, timeoutMs: number): Promise<AmResult> {
  const cfg = forNode(agentCfg, nodeName);
  const token = `${cfg.proxmox.tokenId}=${cfg.proxmox.tokenSecret}`;
  const fullArgs = arcaneMageArgv(args, cfg.proxmox.url!);
  return new Promise((resolve) => {
    const child = execFile("arcane-mage", fullArgs, { timeout: timeoutMs }, (error, stdout, stderr) => {
      // Scrub HERE, at the single choke point, rather than at each of the ~6 call sites
      // that build a message — every one of them (success and failure, message, stdout,
      // stderr) is downstream of this, so one redaction covers all of them and a future
      // seventh call site inherits it for free.
      const scrub = (s: string) => redactToken(s, cfg.proxmox.tokenSecret);
      let scrubbed: ExecFileException | null = null;
      if (error) {
        // Rebuild rather than mutate: `error.message` is what carries the argv, but
        // `code`/`killed`/`signal` are what classifyAmFailure reads, so they must survive
        // exactly (killed/signal ⇒ "unknown", ENOENT ⇒ "permanent").
        scrubbed = Object.assign(new Error(scrub(error.message)), error, {
          message: scrub(error.message),
        }) as ExecFileException;
      }
      const out = scrub(stdout);
      resolve({ error: scrubbed, stdout: out, stderr: scrub(stderr), json: parseAmJson(out) });
    });
    // The token, then EOF: arcane-mage reads stdin to the end, so it must be closed.
    // An EPIPE (the child died before reading) surfaces through the exit callback above.
    child.stdin?.on("error", () => {});
    child.stdin?.end(token + "\n");
  });
}

// delete: arcane-mage gives a running VM a 120 s graceful shutdown before the hard stop, then
// stops and deletes it — ~200 s worst case.
const TIMEOUT = { provision: 300_000, delete: 240_000, reprovision: 420_000, refreshIso: 1_200_000 };

/**
 * Recover arcane-mage's `--json` payload from stdout.
 *
 * A bare `JSON.parse(stdout)` is too brittle: any stray line written to stdout by
 * a Python dependency (a warning, a progress line) drops the ENTIRE structured
 * payload and silently degrades us to stderr-only — exactly the blindness this
 * phase exists to remove. So fall back to scanning for the last line that parses
 * as a JSON object.
 */
export function parseAmJson(stdout: string): AmResult["json"] {
  const whole = stdout.trim();
  if (!whole) return null;
  try {
    return JSON.parse(whole);
  } catch {
    /* fall through to the line scan */
  }
  const lines = whole.split("\n");
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i]!.trim();
    if (!line.startsWith("{")) continue;
    try {
      const parsed = JSON.parse(line);
      if (parsed && typeof parsed === "object") return parsed;
    } catch {
      /* not this line */
    }
  }
  return null;
}

/** Every step arcane-mage reported: per host under `nodes[]`, or for the one VM of a teardown. */
function amSteps(r: AmResult): AmStep[] {
  return [...(r.json?.steps ?? []), ...(r.json?.nodes ?? []).flatMap((n) => n.steps ?? [])];
}

/** Messages of the failed steps in arcane-mage's trace, outermost first. */
export function failedSteps(r: AmResult): string[] {
  return amSteps(r).flatMap((s) => (s.ok === false && s.message?.trim() ? [s.message.trim()] : []));
}

/**
 * Failures that are safe AND worth retrying. Every one of these is raised by
 * arcane-mage's PRE-FLIGHT checks — before anything on the hypervisor has been
 * mutated — so a retry cannot leave a half-built VM behind, and the condition
 * (quorum, node reachability, API availability) is exactly the kind that clears
 * on its own. MT-0010 was this class: a cluster-proxy wobble that also dropped
 * the agent's health pass from 22 nodes to 17 in the same tick.
 */
const TRANSIENT = [
  /lost quorum/i,
  /is offline in cluster/i,
  /Unable to get Proxmox api version/i,
  /Unable to get Proxmox storage state/i,
  /Unable to list VMs/i,
  /**
   * Teardown's equivalent of the API-unreachable cases above. `deprovision` against
   * an unreachable Proxmox dies during node discovery with NO `nodes[]` trace, so it
   * matched nothing and classified `unknown` — meaning a teardown could never
   * auto-retry a fault a provision retries happily. Discovery is strictly read-only,
   * so nothing can be half-mutated when it fails; this is caught by `json.error`
   * rather than a failed step, which the haystack already covers.
   */
  /Unable to discover hypervisor nodes/i,
  /**
   * The two uploads into `local:import` run AFTER the pre-flight checks but BEFORE
   * `create_vm`, so a failure leaves no VM — at most a stray `<vmid>_arcane_config.raw`
   * or EFI image, and Proxmox's upload handler overwrites an existing file, so the
   * retry is not blocked by it. Prod 09-28 (`fh-mt-187-c4`, pve35) was the config
   * case: the file landed but the task wait failed; a manual Retry worked (hub #482).
   */
  /Unable to upload Config image to hypervisor/i,
  /Unable to upload EFI image to hypervisor/i,
  /**
   * A create whose import file was missing. Proxmox's create task fails before it
   * allocates anything it keeps (qemu-server removes the half-made VM), arcane-mage
   * then deletes the install images, and a plain Retry worked on staging 08-26. Only
   * visible since arcane-mage appends the task error to the step; a bare "Unable to
   * create VM on hypervisor" is still `unknown`.
   */
  /Unable to create VM on hypervisor: .*cannot import from '[^']*:import\//i,
];

/** Failures where a retry provably cannot help. */
/**
 * `Storage type missing on hypervisor`: a storage the YAML names lacks the content type it
 * is used for (most often `local` without Import). Only the operator's Proxmox edit fixes
 * it, so a retry fails the same way; it was `unknown` until GCNLab's ion8 build 2026-12-09.
 */
const PERMANENT = [/already exists on node/i, /Unable to generate vm config/i, /Storage type missing on hypervisor/i];

/**
 * Classify a failed arcane-mage run for MT's retry queue.
 *
 * Deliberately conservative: anything not positively recognised is `unknown`, and
 * MT never auto-retries `unknown`. That matters because most of arcane-mage's
 * mutating steps collapse their real cause to a bare bool before the CLI sees it
 * — "Unable to create VM on hypervisor" could be a transient 595 or a full disk,
 * and the difference is not recoverable here. Those land in the admin queue with
 * the failed stage named, which is still a large improvement on a generic string.
 *
 * A timeout is `unknown` for the same reason: the VM may be half-created, so a
 * blind retry is not obviously safe.
 */
export function classifyAmFailure(r: AmResult): FailureClass {
  // arcane-mage missing entirely is a deployment fault, not a hypervisor blip.
  if (r.error?.code === "ENOENT") return "permanent";
  if (r.error?.killed || r.error?.signal) return "unknown";

  const haystack = [...failedSteps(r), r.json?.error ?? ""].join("\n");
  if (PERMANENT.some((re) => re.test(haystack))) return "permanent";
  if (TRANSIENT.some((re) => re.test(haystack))) return "transient";
  return "unknown";
}

/**
 * Build the richest failure message for a failed arcane-mage run. The structured
 * `json.error` is usually a one-liner; the real diagnostic (Python traceback,
 * Proxmox API detail) lands on stderr. Combine both (plus any spawn/timeout error)
 * so ProvisionLog.output carries enough to debug — the old code dropped stderr
 * whenever json.error was present, blind-siding Phase 0 debugging.
 *
 * The failed STEP messages lead, because they name which stage actually broke.
 * `json.error` on a provision failure is the hardcoded string "Provisioning
 * failed", which says nothing; stderr is where the pydantic noise lives and is
 * therefore last, so a verbose warning stream can no longer push the real signal
 * past the 4000-char cap.
 */
/** The most of an arcane-mage message the hub is sent. */
export const AM_MESSAGE_MAX = 4000;

/**
 * Fit `text` into `max` chars keeping its HEAD and its TAIL. A Python traceback (rich-
 * rendered frames, several KB) carries the one line that matters — the exception — at the
 * very END; a head-only cut kept frames and dropped it (MT-0091 2026-10-02: the stored
 * output stopped mid-traceback, and the real error, a rejected `iso_name`, took a container
 * repro to find). Step lines and the first error stay in the head.
 */
export function clipMessage(text: string, max = AM_MESSAGE_MAX): string {
  if (text.length <= max) return text;
  const marker = "\n…[cut]…\n";
  const head = Math.floor((max - marker.length) / 3);
  const tail = max - marker.length - head;
  return text.slice(0, head) + marker + text.slice(text.length - tail);
}

export function amFailure(r: AmResult, context?: string): string {
  const parts: string[] = [];
  const steps = failedSteps(r);
  if (steps.length) parts.push(steps.map((s) => `[step] ${s}`).join("\n"));
  // Right under the steps, inside clipMessage's kept head.
  if (context) parts.push(context);
  for (const s of [r.json?.error, r.error?.message, r.stderr]) {
    const t = s?.trim();
    if (t && !parts.includes(t)) parts.push(t);
  }
  return clipMessage(parts.join("\n\n") || r.stdout.trim() || "arcane-mage failed with no output");
}

/** What `notFoundDoubt` asks Proxmox. Injected in tests. */
export type AbsenceDeps = { nodes: typeof getNodeStatuses; vms: typeof getQemuList };
const absenceDeps: AbsenceDeps = { nodes: getNodeStatuses, vms: getQemuList };

/**
 * Why a teardown's "not found" must not be believed, or null when it can be.
 *
 * arcane-mage answers `VM '…' not found` in three cases, and only the first means the VM is gone:
 *
 *   1. it listed the node's VMs and this one is not there;
 *   2. the node's VMs could not be listed — a cluster member that is powered off — and it skips
 *      such a node without a word;
 *   3. the endpoint has no node by that name: a standalone host whose `PROXMOX_URL_<NODE>` line
 *      was lost falls back to the plain one.
 *
 * Reported as success, 2 and 3 have the hub end the rental while the VM is still on the host (it
 * parks the slot, or frees it after a loan). In case 2 the VM comes back when the host does, with
 * the same identity key as the node that replaced it.
 *
 * So the agent lists the VMs itself. A listing it cannot read is `transient`: nothing was touched,
 * and a host comes back. The wording must never match the hub's own "VM was already absent" test
 * (`VM '<name>' not found`), which would read the failure as the thing it denies.
 */
export async function notFoundDoubt(
  cfg: AgentConfig,
  nodeName: string,
  vmName: string,
  deps: AbsenceDeps = absenceDeps
): Promise<{ message: string; failureClass: FailureClass } | null> {
  const url = forNode(cfg, nodeName).proxmox.url;
  let nodes: Map<string, string>;
  try {
    nodes = await deps.nodes(cfg, nodeName);
  } catch (err) {
    return {
      message: `${vmName} was not torn down: ${url} could not list its nodes to confirm ${nodeName} is there (${(err as Error).message}).`,
      failureClass: "transient",
    };
  }
  if (!nodes.has(nodeName)) {
    return {
      message:
        `${vmName} was not torn down: Proxmox at ${url} has no node ${nodeName} (it has ${[...nodes.keys()].join(", ") || "none"}). ` +
        `A standalone host needs ${Object.values(hostEnvKeys(nodeName)).join(", ")} in .env.operator.`,
      failureClass: "unknown",
    };
  }
  let vms: Awaited<ReturnType<AbsenceDeps["vms"]>>;
  try {
    vms = await deps.vms(cfg, nodeName);
  } catch (err) {
    const why = nodes.get(nodeName) === "offline" ? `${nodeName} is offline` : `${nodeName} could not list its VMs (${(err as Error).message})`;
    return {
      message: `${vmName} was not torn down: ${why}, so it may still be there. Bring ${nodeName} back, then retry.`,
      failureClass: "transient",
    };
  }
  if (vms.some((v) => v.name === vmName)) {
    return {
      message: `${vmName} was not torn down: arcane-mage did not find it, but it is on ${nodeName}. Retry.`,
      failureClass: "transient",
    };
  }
  return null;
}

/** How long a teardown that failed after its delete was started is watched for the VM to go. */
const GONE_WAIT_MS = 30_000;
const GONE_POLL_MS = 3_000;
const sleepMs = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Did the VM go although arcane-mage reported a failed teardown?
 *
 * arcane-mage fails the teardown on ONE task-status poll it cannot read, while Proxmox carries on:
 * staging 2026-11-24, pve31 busy swapping, `qmdestroy` ended OK a second after the job was reported
 * failed. The operator then signs a second teardown, which finds no VM and parks the slot.
 *
 * Asked only once arcane-mage had found the VM and started the delete (its own step), so this can
 * never turn "never saw it" into "destroyed". The delete may still be running, hence the wait.
 */
async function goneAfterFailedDelete(
  r: AmResult,
  cfg: AgentConfig,
  nodeName: string,
  vmName: string,
  absence: AbsenceDeps,
  sleep: (ms: number) => Promise<void>
): Promise<boolean> {
  if (!amSteps(r).some((s) => s.ok !== false && /^Deleting VM\b/.test(s.message ?? ""))) return false;
  for (let waited = 0; ; waited += GONE_POLL_MS) {
    if ((await notFoundDoubt(cfg, nodeName, vmName, absence)) === null) return true;
    if (waited >= GONE_WAIT_MS) return false;
    await sleep(GONE_POLL_MS);
  }
}

/**
 * Destroy one VM by name and node.
 *
 * Split out of `deprovision` below so the trial self-destruct sweep can reuse it without
 * inventing a fake `Job`. ⚠️ It carries NO owner-auth gate, and must not: the gate belongs to
 * the job path, where MT is asking for something. The sweep is not an MT-relayed job — it is the
 * operator's own agent acting on its own hypervisor, on a marker carried by the VM itself — and
 * routing it through `withOwnerAuthGate` would make it look like one.
 *
 * `not found` counts as success, so a repeat is harmless and the caller needs no state — once
 * `notFoundDoubt` has confirmed it from the node's own VM list.
 *
 * A VM only minutes old is hard-stopped first (`fresh-vm-stop.ts`): it has no FluxOS to give
 * a graceful shutdown to, so arcane-mage's graceful step would only fail or wait.
 */
export async function deprovisionVm(
  vmName: string,
  nodeName: string,
  cfg: AgentConfig,
  fresh: FreshStopDeps = freshStopDeps(cfg),
  absence: AbsenceDeps = absenceDeps,
  sleep: (ms: number) => Promise<void> = sleepMs
): Promise<ExecResult> {
  const note = await hardStopIfFresh(vmName, nodeName, fresh);
  const r = await runArcaneMage(
    ["deprovision", "--json", "--force", "--vm-name", vmName, "--node", nodeName],
    cfg,
    nodeName,
    TIMEOUT.delete
  );
  const notFound = r.json?.ok !== true && !!r.json?.error?.includes("not found");
  if (notFound) {
    const doubt = await notFoundDoubt(cfg, nodeName, vmName, absence);
    if (doubt) {
      return { ok: false, message: (note ? note + "\n" : "") + doubt.message, failureClass: doubt.failureClass };
    }
  }
  const ok = r.json?.ok === true || notFound;
  if (!ok && (await goneAfterFailedDelete(r, cfg, nodeName, vmName, absence, sleep))) {
    // Never "VM '…' not found": the hub reads that as a VM nobody saw destroyed, and parks the slot.
    const why = failedSteps(r).join("; ") || r.json?.error || "no reason given";
    return {
      ok: true,
      message: clipMessage(
        (note ? note + "\n" : "") +
          `${vmName} was destroyed: arcane-mage reported a failure (${why}), but its delete was started and ${nodeName} no longer lists the VM.`
      ),
    };
  }
  return {
    ok,
    message: (note ? note + "\n" : "") + (ok ? clipMessage((r.stdout + "\n" + r.stderr).trim()) : amFailure(r)),
    failureClass: ok ? undefined : classifyAmFailure(r),
  };
}

async function deprovision(job: Job, cfg: AgentConfig): Promise<ExecResult> {
  return deprovisionVm(job.slot.vmName, job.slot.nodeName, cfg);
}

/**
 * Coerce arcane-mage's `vm_id` to a number, accepting the string form.
 *
 * Proxmox's `GET /cluster/nextid` returns the id as a JSON **string** (`"105"`), and
 * nothing on arcane-mage's provision path coerces it: `VmConfig` is a stdlib
 * `@dataclass` so `vmid: int` is an unenforced annotation, and pydantic dataclasses
 * do not validate on assignment, so the string reaches `Hypervisor.vm_id` and is
 * emitted as `"vm_id": "105"`. The previous `typeof === "number"` guard therefore
 * dropped EVERY provision vmid — `Slot.vmId` was NULL on every agent-path success
 * since the path first existed (#92).
 *
 * The deprovision path is unaffected (it reads ints straight from the VM listing),
 * which is exactly why the bug hid for so long. Accepting both shapes keeps this
 * correct whichever way arcane-mage is fixed upstream.
 */
export function coerceVmId(v: unknown): number | undefined {
  const n = typeof v === "string" && v.trim() !== "" ? Number(v) : v;
  return typeof n === "number" && Number.isInteger(n) && n > 0 ? n : undefined;
}

/**
 * D3-B: pick a rotated VMID for a job MT sent no pin for.
 *
 * Best-effort by design. If the cluster listing fails we return undefined and the
 * YAML simply omits `vm_id`, so arcane-mage falls back to `/cluster/nextid` — the
 * exact pre-D3-B behaviour. Rotation makes logs readable; it must never be the reason
 * a customer's node fails to build, so no path here throws into the job result.
 */
async function pickRotatedVmId(job: Job, cfg: AgentConfig): Promise<number | undefined> {
  if (job.slot.vmId != null) return undefined; // operator-declared pin wins
  if (credsProblem(cfg, job.slot.nodeName)) return undefined;
  try {
    const vmId = await allocateVmId(
      () => getClusterVmIds(cfg, job.slot.nodeName),
      forNode(cfg, job.slot.nodeName).proxmox.url
    );
    if (vmId == null) {
      console.error(`[vmid] no free VMID in ${VMID_MIN}-${VMID_MAX}; letting Proxmox allocate`);
      return undefined;
    }
    return vmId;
  } catch (err) {
    console.error(`[vmid] cluster listing failed (${(err as Error).message}); letting Proxmox allocate`);
    return undefined;
  }
}

async function provision(job: Job, cfg: AgentConfig): Promise<ExecResult> {
  const yamlPath = join(tmpdir(), `mt-${job.jobId}-${randomUUID()}.yaml`);
  const rotated = await pickRotatedVmId(job, cfg);
  if (rotated != null) console.log(`[vmid] ${job.slot.vmName}: allocated ${rotated}`);
  const invHost = inventoryHostFor(reloadInventory(cfg), job.slot.nodeName);
  // A bare `FluxLive.iso` (env value after a restart, refresh not yet succeeded) fails
  // arcane-mage's config validation; the node being provisioned is online, so read the real
  // name off its ISO storage first (MT-0091, 2026-10-02).
  const host = effectiveHost(cfg, invHost);
  await ensureDatedIso(cfg, job.slot.nodeName, host.storageIso);
  writeFileSync(yamlPath, buildProvisionYaml(job, cfg, rotated, invHost), { mode: 0o600 });
  try {
    const r = await runArcaneMage(["provision", "--json", "-c", yamlPath], cfg, job.slot.nodeName, TIMEOUT.provision);
    const ok = r.json?.ok === true;
    return {
      ok,
      message: ok ? undefined : amFailure(r, storageLine(provisionStorages(job, host))),
      vmId: coerceVmId(r.json?.vm_id),
      failureClass: ok ? undefined : classifyAmFailure(r),
    };
  } finally {
    // Scrub the YAML — it briefly held the customer's Flux identity key.
    try {
      unlinkSync(yamlPath);
    } catch {
      /* already gone */
    }
  }
}

export type IsoRefreshResult = {
  ok: boolean;
  changed?: boolean;
  iso?: string;
  build?: string;
  severity?: string;
  release?: string;
  error?: string;
};

/** Check the RunOnFlux release feed and stage a newer ArcaneOS/FluxLive ISO on `node`
 * if one isn't already staged. Thin wrapper over `arcane-mage refresh-iso`. */
export async function refreshIso(
  node: string,
  storageIso: string,
  cfg: AgentConfig
): Promise<IsoRefreshResult> {
  const problem = credsProblem(cfg, node);
  if (problem) return { ok: false, error: problem };
  // Upstream arcane-mage (RunOnFlux 6.x) has no `--current-iso`: passing it fails the refresh.
  const args = ["refresh-iso", "--json", "--node", node, "--storage-iso", storageIso];
  const r = await runArcaneMage(args, cfg, node, TIMEOUT.refreshIso);
  if (r.json && typeof r.json.ok === "boolean") {
    return { ...r.json, ok: r.json.ok };
  }
  return { ok: false, error: amFailure(r) };
}

/**
 * Real executor: provisions/tears down on the LOCAL Proxmox via arcane-mage. The
 * agent injects its own creds (`forNode`: the slot's host's); the Job never carries them.
 */
export const arcaneMageExecutor: Executor = async (job, cfg) => {
  const problem = credsProblem(cfg, job.slot.nodeName);
  if (problem) throw new Error(problem);
  switch (job.action) {
    case "provision":
      return provision(job, cfg);
    case "delete":
      return deprovision(job, cfg);
    case "reprovision": {
      await deprovision(job, cfg); // best-effort remove any existing VM
      return provision(job, cfg);
    }
    case "move":
      // Cross-host move is an MT-internal operation; an operator agent provisions
      // the target (the source teardown, if any, comes as a separate delete job).
      return provision(job, cfg);
    case "rename":
      return rename(job, cfg);
  }
};

/** One node's VMID → name listing, or `null` when Proxmox can't be read. */
async function nodeListing(cfg: AgentConfig, nodeName: string): Promise<VmListing> {
  try {
    return toListing(await getQemuList(cfg, nodeName));
  } catch (err) {
    console.error(`[existing-vm] listing ${nodeName} failed: ${(err as Error).message}`);
    return null;
  }
}

/**
 * Adopt: rename a declared existing VM to its slot's prefixed name. No owner-auth — it is
 * non-destructive and the operator's own Adopt click ordered it; `planRename` holds the
 * real gate (the VM must be the one declared in inventory.json).
 */
async function rename(job: Job, cfg: AgentConfig): Promise<ExecResult> {
  const mark = existingVmFor(reloadInventory(cfg), job.slot.nodeName, job.slot.vmName);
  const plan = planRename(job, mark, await nodeListing(cfg, job.slot.nodeName));
  if ("ok" in plan) return plan;
  if (plan.kind === "done") return { ok: true, message: `already named ${job.slot.vmName}`, vmId: mark!.vmid };
  try {
    await setVmName(cfg, job.slot.nodeName, plan.vmid, job.slot.vmName);
  } catch (err) {
    return { ok: false, message: `rename failed: ${(err as Error).message}`, failureClass: "unknown" };
  }
  return { ok: true, message: `renamed ${job.rename!.from} → ${job.slot.vmName}`, vmId: plan.vmid };
}

/**
 * Refuse to build on a slot whose declared existing VM is still on the host (see
 * `existing-vm.ts`). Applies whatever the hub's version, and in dry-run too — there the
 * listing is unknown, so a marked slot always refuses.
 */
function withExistingVmFence(inner: Executor): Executor {
  return async (job, cfg) => {
    const mark = existingVmFor(reloadInventory(cfg), job.slot.nodeName, job.slot.vmName);
    const fenceMark = !!mark && job.action !== "delete" && job.action !== "rename";
    // The twin fence (`twin-vm.ts`) needs a real listing; dry-run has none, so it is skipped there.
    const fenceTwin = !cfg.dryRun && needsTwinFence(job);
    if (fenceMark || fenceTwin) {
      const listing = cfg.dryRun ? null : await nodeListing(cfg, job.slot.nodeName);
      const refusal = (fenceMark ? existingVmFence(job, mark, listing) : null) ?? (fenceTwin ? twinVmFence(job, listing) : null);
      if (refusal) return refusal;
    }
    return inner(job, cfg);
  };
}

/**
 * Wrap an executor with the owner-authorization gate: privileged actions
 * (delete/reprovision/move) are refused unless a valid owner signature accompanies
 * the job. Applies regardless of dry-run vs real, so the policy holds everywhere.
 */
function withOwnerAuthGate(inner: Executor): Executor {
  return async (job, cfg) => {
    const decision = checkOwnerAuth(job, cfg);
    if (!decision.ok) {
      // `permanent`: re-running the identical job produces the identical refusal.
      // Recovery is a human re-authorizing (which spawns a REPLACEMENT row), not
      // a retry of this one — precisely MT-0010's teardown leg.
      return {
        ok: false,
        message: `owner authorization refused: ${decision.reason}`,
        failureClass: "permanent",
      };
    }
    return inner(job, cfg);
  };
}

export function pickExecutor(cfg: AgentConfig): Executor {
  return withOwnerAuthGate(withExistingVmFence(cfg.dryRun ? dryRunExecutor : arcaneMageExecutor));
}
