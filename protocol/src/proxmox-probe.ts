/**
 * Proxmox probe — the checks that need the operator's API token, in a form both the
 * scaffolder and the agent can run.
 *
 * ## Why this is in `protocol`
 *
 * The token is created in Step 0.1 of onboarding and, until now, first exercised in
 * Step 6 by `fh-agent doctor` — five steps and a Docker image later. An operator who
 * mistyped the secret, or scoped the token to a path (which cannot work: VM.Allocate is
 * checked on /vms or /pool, and the tooling passes neither), found out long after the
 * moment that produced it.
 *
 * `fh-toolkit init` now asks for the token, so it can prove it there and then — and
 * reuse the same connection to offer the operator their real node and storage names
 * instead of asking them to transcribe them.
 *
 * The implementation is the agent's, moved rather than copied: `agent/src/preflight.ts`
 * imports `proxmoxGet` and `classifyRotational` from here. Two implementations of "does
 * this storage spin?" would be one too many — that question has already been answered
 * wrong once, in production, by a `local-lvm` default sitting on a WD Red.
 *
 * Everything here is READ-ONLY: it lists, it never creates. It is also opt-in — the
 * file-level `doctor` holds no credentials and reaches no network unless asked
 * (`--check-proxmox`), the same line `--check-stripe` draws.
 */

import https from "node:https";
import { TIER_SQUEEZED_MB } from "./vm-memory";

/** Proxmox self-signs by default; there is no CA to check against on a LAN hypervisor,
 * and refusing here would mean refusing every real deployment. */
const insecureAgent = new https.Agent({ rejectUnauthorized: false });

export interface ProxmoxCreds {
  /** Base URL including the port, e.g. `https://pve30:8006`. */
  url: string;
  /** e.g. `fh-agent@pve!agent` */
  tokenId: string;
  tokenSecret: string;
}

export type ProbeStatus = "pass" | "fail" | "skip";

export interface ProbeResult {
  name: string;
  status: ProbeStatus;
  detail: string;
  /** A `fail` that does not stop anything today: reported (doctor: a warning), but it never
   *  makes `ProxmoxProbe.ok` false, so no flow that gates on the probe starts refusing a
   *  token that worked yesterday. */
  advisory?: boolean;
}

/**
 * GET a Proxmox path, surfacing the status code and separating the failure modes that
 * look identical from the outside: a wrong token (401), a privilege the role lacks
 * (403), a wrong storage id (404), a host that is not there (ECONNREFUSED), and — the
 * one that bites inside a container — a name that does not resolve.
 */
export function proxmoxGet<T>(creds: ProxmoxCreds, path: string): Promise<T> {
  return new Promise((resolve, reject) => {
    const url = new URL(`${creds.url}${path}`);
    const req = https.request(
      url,
      {
        method: "GET",
        agent: insecureAgent,
        headers: { Authorization: `PVEAPIToken=${creds.tokenId}=${creds.tokenSecret}` },
      },
      (res) => {
        let data = "";
        res.on("data", (c) => (data += c));
        res.on("end", () => {
          if (res.statusCode && res.statusCode >= 400) {
            return reject(new Error(`HTTP ${res.statusCode}`));
          }
          try {
            resolve((JSON.parse(data).data ?? []) as T);
          } catch (e) {
            reject(e as Error);
          }
        });
      }
    );
    req.on("error", (e) => reject(e));
    req.setTimeout(10_000, () => req.destroy(new Error("timed out after 10s")));
    req.end();
  });
}

export interface LvmNode {
  name?: string;
  children?: LvmNode[];
}

export interface DiskInfo {
  devpath?: string;
  type?: string;
  /** ⚠️ Proxmox returns this as a STRING for spinning disks ("5400") and the number 0
   * for solid state. Coerce before comparing, or every HDD reads as 0 rpm. */
  rpm?: number | string;
}

/**
 * Resolve a storage id to its physical media and decide whether it spins.
 *
 * `DOC_DEFAULT_STORAGE_IS_HDD` is the worst failure in the onboarding set: silent,
 * costs a full provision plus benchmark cycle, and reports no cause. Proxmox does not
 * expose rotational-ness on the storage object, so this walks the real chain:
 *
 *   storage id --vgname--> LVM volume group --children--> /dev/sdaN --> disk rpm/type
 *
 * Verified against pve30, the host that proved the failure: `ssd` -> VG `ssd` ->
 * /dev/sdb (WD Blue SSD, rpm 0) and `local-lvm` -> VG `pve` -> /dev/sda3 -> /dev/sda
 * (WD Red, rpm 5400). Returns null only when the chain genuinely cannot be followed —
 * an honest "cannot tell" beats a confident wrong answer here.
 */
export function classifyRotational(
  disks: DiskInfo[],
  storageName: string,
  vgname?: string,
  lvmTree?: LvmNode
): { rotational: boolean | null; why: string } {
  const spins = (d: DiskInfo): boolean => Number(d.rpm ?? 0) > 0 || d.type === "hdd";

  // Preferred path: follow vgname through the LVM tree to the actual PVs.
  const vg = vgname ? (lvmTree?.children ?? []).find((c) => c.name === vgname) : undefined;
  if (vg) {
    const pvPaths = (vg.children ?? []).map((c) => c.name ?? "").filter(Boolean);
    // A PV is a PARTITION (/dev/sda3); the disk list reports whole devices (/dev/sda).
    const backing = disks.filter((d) => (d.devpath ? pvPaths.some((pv) => pv.startsWith(d.devpath!)) : false));
    if (backing.length > 0) {
      const spinning = backing.filter(spins);
      if (spinning.length > 0) {
        return {
          rotational: true,
          why: `${storageName} -> VG ${vgname} -> ${spinning.map((d) => d.devpath).join(", ")} (rotational)`,
        };
      }
      return {
        rotational: false,
        why: `${storageName} -> VG ${vgname} -> ${backing.map((d) => d.devpath).join(", ")} (solid state)`,
      };
    }
  }

  // Fallback: no VG mapping available (dir/zfs storage, or an API that did not answer).
  const spinning = disks.filter(spins);
  if (spinning.length === 0) return { rotational: false, why: "no rotational devices reported on this node" };
  const named = spinning.find((d) => (d.devpath ?? "").includes(storageName));
  if (named) return { rotational: true, why: `${storageName} matches spinning device ${named.devpath}` };
  if (disks.length > 0 && spinning.length === disks.length) {
    return { rotational: true, why: "every device on this node is rotational" };
  }
  return {
    rotational: null,
    why: `node has both spinning and solid-state devices; could not resolve "${storageName}" to one of them`,
  };
}

/** One storage id, with everything the operator needs to choose between them. */
export interface StorageOption {
  id: string;
  type: string;
  /** true = spins, false = solid state, null = could not be resolved. */
  rotational: boolean | null;
  why: string;
  /** What Proxmox says it can hold: `images`, `iso`, `vztmpl`, ... */
  content: string[];
  /**
   * The same bytes on every node. For ISO storage this is the answer you WANT: the agent
   * stages the ArcaneOS ISO once and the whole cluster sees it, instead of a copy per host
   * that each have to be refreshed.
   */
  shared: boolean;
  /**
   * Usable from THIS node right now. Proxmox lists cluster-wide storages on every node's
   * storage endpoint whether or not they are reachable there, which is why a fleet full of
   * per-host VGs shows up on each host as a list of storages it cannot actually use.
   */
  active: boolean;
}

export interface ProxmoxSurvey {
  nodes: string[];
  /** Node name -> its storages. */
  storages: Record<string, StorageOption[]>;
  /**
   * Node name -> its VMs (`GET /nodes/<node>/qemu`). Best-effort: a node whose listing fails
   * is simply absent, so the existing-node scan offers nothing there rather than failing init.
   */
  vms?: Record<string, QemuVm[]>;
  /** Node name -> total RAM in MB (`GET /nodes/<node>/status`). Best-effort, like `vms`. */
  memoryMb?: Record<string, number>;
  /** Node name -> its processor (`GET /nodes/<node>/status`). Best-effort, like `vms`. */
  cpu?: Record<string, HostCpu>;
}

/** Two endpoints' surveys as one (a cluster and the standalone hosts beside it). */
export function mergeSurveys(a: ProxmoxSurvey | undefined, b: ProxmoxSurvey | undefined): ProxmoxSurvey | undefined {
  if (!a || !b) return a ?? b;
  return {
    nodes: [...new Set([...a.nodes, ...b.nodes])].sort(),
    storages: { ...a.storages, ...b.storages },
    vms: a.vms || b.vms ? { ...a.vms, ...b.vms } : undefined,
    memoryMb: a.memoryMb || b.memoryMb ? { ...a.memoryMb, ...b.memoryMb } : undefined,
    cpu: a.cpu || b.cpu ? { ...a.cpu, ...b.cpu } : undefined,
  };
}

/** The host's processor, as `cpuinfo` reports it. The clock speed is left out: it moves. */
export interface HostCpu {
  model: string;
  sockets: number;
  /** Physical cores across every socket: 32 on a 4-socket, 8-core host (pve40). */
  cores: number;
  /** Logical CPUs across every socket. */
  threads: number;
}

/** Null when the reply has no usable `cpuinfo`: a partial answer would read as a small host. */
export function hostCpu(info: unknown): HostCpu | null {
  const { model, sockets, cores, cpus } = (info ?? {}) as Record<string, unknown>;
  if (typeof model !== "string" || !model.trim()) return null;
  if (![sockets, cores, cpus].every((n) => typeof n === "number" && n > 0)) return null;
  return { model: model.trim(), sockets: sockets as number, cores: cores as number, threads: cpus as number };
}

/** One VM from `GET /nodes/<node>/qemu`, narrowed to what the existing-node scan reads. */
export interface QemuVm {
  vmid: number;
  name: string;
  status: string;
  cpus: number;
  /** Bytes. */
  maxmem: number;
  /** Bytes — the boot disk. */
  maxdisk: number;
  /** Lowercased `tags` chips. */
  tags: string[];
}

interface QemuRow {
  vmid?: number | string;
  name?: string;
  status?: string;
  cpus?: number;
  maxmem?: number;
  maxdisk?: number;
  tags?: string;
}

/** Narrow raw qemu rows; rows without a usable VMID are dropped. */
export function qemuVms(rows: QemuRow[]): QemuVm[] {
  const out: QemuVm[] = [];
  for (const r of rows) {
    const vmid = typeof r.vmid === "string" ? Number(r.vmid) : r.vmid;
    if (typeof vmid !== "number" || !Number.isInteger(vmid) || vmid <= 0) continue;
    out.push({
      vmid,
      name: r.name ?? "",
      status: r.status ?? "unknown",
      cpus: r.cpus ?? 0,
      maxmem: r.maxmem ?? 0,
      maxdisk: r.maxdisk ?? 0,
      tags: (r.tags ?? "").split(";").map((t) => t.trim().toLowerCase()).filter(Boolean),
    });
  }
  return out.sort((a, b) => a.vmid - b.vmid);
}

/**
 * The VM size each tier is built at — arcane-mage's `TIER_CONFIG` (`provisioner.py`), which is
 * also FluxOS's floor. Largest first, so the first match is the best tier a VM can hold.
 */
export const TIER_VM_SIZES: Array<{ tier: string; cores: number; memMb: number; diskGb: number }> = [
  { tier: "stratus", cores: 16, memMb: 65536, diskGb: 880 },
  { tier: "nimbus", cores: 8, memMb: 32768, diskGb: 440 },
  { tier: "cumulus", cores: 4, memMb: 8192, diskGb: 220 },
];

/**
 * The least memory a VM of each tier is still a node at: FluxOS reports RAM in whole GB rounded
 * down and passes a cumulus at 7 (a 7424 MB VM, pve31 12-04), and the small-RAM squeeze builds
 * under the default size (`TIER_SQUEEZED_MB`). The lower of the two, so a squeezed node an
 * operator already runs is still offered for Adopt.
 */
export function tierMemFloorMb(t: { tier: string; memMb: number }): number {
  return Math.min(t.memMb - 1024, TIER_SQUEEZED_MB[t.tier] ?? t.memMb);
}

/** The largest tier this VM is sized for, or undefined when it is under cumulus. */
export function tierForVm(vm: Pick<QemuVm, "cpus" | "maxmem" | "maxdisk">): string | undefined {
  const MiB = 1024 * 1024;
  const GiB = 1024 * MiB;
  return TIER_VM_SIZES.find(
    (t) => vm.cpus >= t.cores && vm.maxmem >= tierMemFloorMb(t) * MiB && vm.maxdisk >= t.diskGb * GiB
  )?.tier;
}

/**
 * VMs on a node that could be Flux nodes the operator already runs: sized at or above a tier,
 * not already a slot in the inventory, and not built by the hub (`flux-hub` tag). A guess to
 * offer, never a verdict — the operator picks.
 */
export function existingNodeCandidates(
  vms: QemuVm[],
  inventoryNames: Set<string>
): Array<{ vm: QemuVm; tier: string }> {
  const out: Array<{ vm: QemuVm; tier: string }> = [];
  for (const vm of vms) {
    if (inventoryNames.has(vm.name) || vm.tags.includes("flux-hub")) continue;
    const tier = tierForVm(vm);
    if (tier) out.push({ vm, tier });
  }
  return out;
}

/**
 * May this slot be asked "existing VM on this slot?" — operator#197.
 *
 * A NEW slot (`slot` undefined) or one the file already marks: yes, as before. An existing,
 * unmarked slot: only when a listing proves no VM carries its name anywhere in the cluster —
 * nothing was ever built there, so marking it is placing a node, not adopting over one. A slot
 * whose VM exists (the hub runs a node on it) stays refused: asking there is how the wrong slot
 * got marked on staging 2026-09-23. No listing (`vms` undefined) cannot prove it: refused.
 */
export function slotCanTakeExistingVm(
  slot: { vmName: string; existingVm?: unknown } | undefined,
  vms: QemuVm[] | undefined
): boolean {
  if (!slot || slot.existingVm) return true;
  if (!vms) return false;
  const name = slot.vmName.toLowerCase();
  return !vms.some((v) => v.name.toLowerCase() === name);
}

interface NodeRow {
  node?: string;
}
/** One row of `GET /nodes/<node>/network`. */
interface NetworkRow {
  iface?: string;
  /** `bridge`, `eth`, `vlan`, `bond`, … — the field SDN filtering acts on. */
  type?: string;
}
interface StorageRow {
  storage?: string;
  type?: string;
  content?: string;
  /** 1 = the same bytes are visible from every node in the cluster. */
  shared?: number;
  /** 0 = defined cluster-wide but not usable from THIS node right now. */
  active?: number;
  enabled?: number;
}

/**
 * Explain a connection failure in the operator's terms.
 *
 * ⚠️ The `fh-toolkit` wrapper runs the container on Docker's default bridge, so a
 * hostname is resolved by the CONTAINER, not by the shell that typed it. `pve30` works
 * on the host and fails inside — and reporting that as "token invalid" sends the
 * operator to regenerate a credential that was never wrong.
 */
/** `127.0.0.0/8` or IPv6 `::1` — inside a container these are the container itself. */
function isLoopbackAddress(addr: string): boolean {
  return /^127\./.test(addr) || addr === "::1";
}

export function explainProxmoxError(err: Error, url: string): string {
  const msg = err.message;
  if (/EAI_AGAIN|ENOTFOUND|getaddrinfo/i.test(msg)) {
    return (
      `cannot resolve the hostname in ${url}. Inside a container, names resolve in the ` +
      `CONTAINER — use an IP address, or a name this container can resolve. The token is not implicated.`
    );
  }
  // The name resolved, but to a loopback address — which the URL string alone cannot
  // show. Debian maps a bare hostname to `127.0.1.1` in /etc/hosts, so mounting the
  // host's /etc/hosts to make names resolve can hand the container an address that
  // points back at ITSELF. Left to the generic ECONNREFUSED text below this reads as a
  // wrong port, and the operator changes the one thing that was right.
  const addr = (err as Error & { address?: string }).address;
  if (addr && isLoopbackAddress(addr)) {
    return (
      `the name in ${url} resolved to ${addr}, which inside a container is the CONTAINER, ` +
      `not the hypervisor. Its /etc/hosts maps that name to loopback — use the ` +
      `hypervisor's LAN IP in the URL. The token is not implicated.`
    );
  }
  if (/ECONNREFUSED/i.test(msg)) {
    return `${url} refused the connection — wrong port, or Proxmox is not listening there.`;
  }
  if (/EHOSTUNREACH|ENETUNREACH/i.test(msg)) {
    return (
      `no route to ${url} from inside this container. The name resolved, so the address ` +
      `is probably right and the network is not: check that this host can reach the ` +
      `hypervisor's LAN. The token is not implicated.`
    );
  }
  if (/timed out/i.test(msg)) {
    return `${url} did not answer within 10s — usually a firewall or a wrong address.`;
  }
  if (/127\.0\.0\.1|localhost/.test(url)) {
    return `${url} is loopback, which inside a container is the container itself, not the hypervisor.`;
  }
  if (msg.includes("401")) return "the token id or secret is wrong (401).";
  if (msg.includes("403")) return "the token authenticated but lacks permission (403).";
  return msg;
}

export interface ProxmoxProbe {
  ok: boolean;
  checks: ProbeResult[];
  survey?: ProxmoxSurvey;
  /** Privileges the token lacks at `/`, required and advisory alike — what
   *  `fh-toolkit doctor` offers to add to the FluxHubAgent role. */
  missingPrivs?: string[];
}

/** The privileges the agent uses on every provision. `Datastore.AllocateSpace` is the
 * one a hand-built role most often lacks, and its absence looks like a broken image
 * import rather than a permission. */
export const REQUIRED_PRIVS = [
  "VM.Allocate",
  "VM.Config.Disk",
  "VM.Config.Network",
  "VM.PowerMgmt",
  "Datastore.AllocateSpace",
  "Sys.Audit",
  // Adopting an existing node: `VM.Audit` lists the host's VMs (the scan, and the agent's
  // health pass already needs it), `VM.Config.Options` renames the adopted VM. Both are in
  // the documented FluxHubAgent role (docs/operator-onboarding.md); only this check lacked them.
  "VM.Audit",
  "VM.Config.Options",
  // ⭐ On PVE 8+, bridges are behind SDN permissions: without these, GET
  // /nodes/<node>/network FILTERS the bridge out of the response rather than erroring, and
  // arcane-mage's `validate_network` finds no match and fails with "Network not present on
  // hypervisor" — a message that sends you to check a bridge which is present, up, and
  // correctly configured.
  //
  // Missing here until 2026-08-29 because no provision had ever RUN as this role. Every
  // provision on the reference fleet used a PVEAdmin token (`arcane-mage@pam!provisioner`,
  // `mt-agent@pve`), and PVEAdmin carries SDN.* incidentally. The first least-privilege
  // provision failed on it, four other failures deep.
  "SDN.Use",
  "SDN.Audit",
];

/**
 * The FluxLive ISO refresh has Proxmox fetch the ISO itself (`download-url`, arcane-mage
 * 6.x). Proxmox checks `Sys.AccessNetwork` on the node, or `Sys.Modify` on `/` for backwards
 * compatibility. Either one satisfies it; the role gets the narrow one.
 *
 * Advisory, not required: without it nothing breaks today — the host keeps the ISO it has —
 * and the refresh fails with a 403 on the next FluxLive release. Found 2026-11-12: the old
 * arcane-mage fork downloaded into the container and UPLOADED (needs only
 * `Datastore.AllocateTemplate`), so no FluxHubAgent role ever had it.
 */
export const ISO_DOWNLOAD_PRIV = "Sys.AccessNetwork";

/** The one line that ADDS privileges to the role. ⚠️ `-append 1` matters: without it
 *  `pveum role modify -privs` REPLACES the role's list with the one given. */
export function roleAppendCommand(privs: string[]): string {
  return `pveum role modify FluxHubAgent -privs "${privs.join(",")}" -append 1`;
}

/**
 * Connect, prove the token, prove the privileges the agent actually needs, and list
 * what is there.
 *
 * The privilege check reads `/access/permissions`, which is what the token can see
 * about ITSELF — no guessing, and it names the missing privilege rather than leaving a
 * 403 to surface inside a provision months later.
 *
 * ⚠️ That check is a CLAIM, and it has been wrong. Two per-node checks exercise it instead:
 * a real storage content read, and a real bridge listing. Both exist because the privilege
 * check passed a token that could not do the thing it claimed.
 */
export async function probeProxmox(
  creds: ProxmoxCreds,
  get: typeof proxmoxGet = proxmoxGet
): Promise<ProxmoxProbe> {
  const checks: ProbeResult[] = [];
  const missingPrivs: string[] = [];

  try {
    await get<unknown>(creds, "/api2/json/version");
    checks.push({ name: "Proxmox reachable and token accepted", status: "pass", detail: creds.url });
  } catch (e) {
    checks.push({
      name: "Proxmox reachable and token accepted",
      status: "fail",
      detail: explainProxmoxError(e as Error, creds.url),
    });
    return { ok: false, checks }; // nothing else is knowable without a working API
  }

  try {
    const perms = await get<Record<string, Record<string, number>>>(creds, "/api2/json/access/permissions");
    const atRoot = perms["/"] ?? {};
    const missing = REQUIRED_PRIVS.filter((p) => !atRoot[p]);
    checks.push(
      missing.length === 0
        ? {
            name: "token holds the privileges the agent needs",
            status: "pass",
            // Says where the answer came from, because this line has been WRONG in practice:
            // /access/permissions is the token describing itself, and on 2026-08-29 it listed
            // the full Datastore set for a token that could not read a single storage. The
            // `storage readable` check below is the one that exercises it.
            detail: `${REQUIRED_PRIVS.length} checked at / (self-reported by /access/permissions)`,
          }
        : {
            name: "token holds the privileges the agent needs",
            status: "fail",
            detail:
              `missing at /: ${missing.join(", ")}. Add them with ` +
              `\`${roleAppendCommand(missing)}\` (or \`fh-toolkit doctor --check-proxmox\`) ` +
              `rather than escalating the token to PVEAdmin.`,
          }
    );
    missingPrivs.push(...missing);
    const canDownload = Boolean(atRoot[ISO_DOWNLOAD_PRIV] || atRoot["Sys.Modify"]);
    checks.push(
      canDownload
        ? {
            name: "token can have Proxmox download the FluxLive ISO",
            status: "pass",
            detail: `${atRoot[ISO_DOWNLOAD_PRIV] ? ISO_DOWNLOAD_PRIV : "Sys.Modify"} at /`,
          }
        : {
            name: "token can have Proxmox download the FluxLive ISO",
            status: "fail",
            advisory: true,
            detail:
              `missing ${ISO_DOWNLOAD_PRIV} at /. Nothing fails today; the next FluxLive release ` +
              `will not reach this host (ISO refresh: HTTP 403). Add it with ` +
              `\`${roleAppendCommand([ISO_DOWNLOAD_PRIV])}\` on any node of the cluster, or ` +
              `\`fh-toolkit doctor --check-proxmox\`, which offers to do it.`,
          }
    );
    if (!canDownload) missingPrivs.push(ISO_DOWNLOAD_PRIV);
  } catch (e) {
    // A path-scoped token is the usual reason this read fails, and that is itself the
    // finding: VM.Allocate is checked on /vms or /pool, so a /nodes-scoped token cannot
    // provision no matter what it lists.
    checks.push({
      name: "token holds the privileges the agent needs",
      status: "skip",
      detail:
        `could not read /access/permissions (${(e as Error).message}) — if this token is ` +
        `PATH-SCOPED, that is the problem: scope it cluster-wide.`,
    });
  }

  const survey: ProxmoxSurvey = { nodes: [], storages: {} };
  try {
    const nodes = await get<NodeRow[]>(creds, "/api2/json/nodes");
    survey.nodes = nodes
      .map((n) => n.node ?? "")
      .filter(Boolean)
      .sort();
    checks.push({
      name: "cluster nodes visible",
      status: survey.nodes.length > 0 ? "pass" : "fail",
      detail: survey.nodes.join(", ") || "none — the token can authenticate but sees no node",
    });
  } catch (e) {
    checks.push({ name: "cluster nodes visible", status: "fail", detail: (e as Error).message });
    return { ok: false, checks, survey, missingPrivs };
  }

  for (const node of survey.nodes) {
    // Host RAM, for sizing VMs on a host that cannot fit the tier's default (askHosts).
    // The processor is for `fh-toolkit diagnose`.
    try {
      const st = await get<{ memory?: { total?: number }; cpuinfo?: unknown }>(creds, `/api2/json/nodes/${node}/status`);
      const total = st?.memory?.total;
      if (typeof total === "number" && total > 0) (survey.memoryMb ??= {})[node] = Math.floor(total / 1048576);
      const cpu = hostCpu(st?.cpuinfo);
      if (cpu) (survey.cpu ??= {})[node] = cpu;
    } catch {
      /* best-effort */
    }
    try {
      const rows = await get<StorageRow[]>(creds, `/api2/json/nodes/${node}/storage`);
      const disks = await get<DiskInfo[]>(creds, `/api2/json/nodes/${node}/disks/list`).catch(
        () => [] as DiskInfo[]
      );
      const lvmTree = await get<LvmNode>(creds, `/api2/json/nodes/${node}/disks/lvm`).catch(() => undefined);
      const options: StorageOption[] = [];
      for (const row of rows) {
        const id = row.storage;
        if (!id) continue;
        // vgname lives on the CLUSTER storage object, not the per-node status row.
        const vgname = await get<{ vgname?: string }>(creds, `/api2/json/storage/${id}`)
          .then((s) => s.vgname)
          .catch(() => undefined);
        const { rotational, why } = classifyRotational(disks, id, vgname, lvmTree);
        options.push({
          id,
          type: row.type ?? "",
          rotational,
          why,
          content: (row.content ?? "").split(",").filter(Boolean),
          shared: row.shared === 1,
          // Absent means the field was not reported; treat that as usable rather than
          // hiding a storage on a Proxmox version that does not send it.
          active: row.active !== 0 && row.enabled !== 0,
        });
      }
      survey.storages[node] = options;
      try {
        const rows = await get<QemuRow[]>(creds, `/api2/json/nodes/${node}/qemu`);
        (survey.vms ??= {})[node] = qemuVms(rows);
      } catch {
        /* best-effort: no listing = no existing-node candidates on this node */
      }

      // ⭐ EXERCISED, not self-reported. Measured 2026-08-29 on pve50: `/access/permissions`
      // returned the complete `Datastore.*` set while EVERY real storage call failed — the
      // list came back `200 {"data":[]}` and a content read 403'd on `/storage/local`. The
      // privilege check above passed a token that could not do its job, and the operator's
      // first sight of it was an unreadable arcane-mage traceback two failed provisions later.
      //
      // A token describing its own privileges is a claim; a storage it can actually read is a
      // fact. An empty list is the load-bearing case: it does not throw, so before this it
      // produced NO finding at all and the wizard simply offered no storage options.
      if (options.length === 0) {
        checks.push({
          name: `${node}: storage readable`,
          status: "fail",
          detail:
            `the token authenticates and can see ${node}, but that node reports NO storage. ` +
            `That is a permission result, not an empty hypervisor — and note the privilege ` +
            `check above can still PASS, because it asks the token about itself. Known cause: ` +
            `pvedaemon/pveproxy serving a stale ACL after the node was separated from a ` +
            `cluster (\`systemctl restart pvedaemon pveproxy\` on ${node}).`,
        });
      } else {
        // One real read, against a storage the agent will actually use. ISO first: it is the
        // one the provision path needs and the one whose absence surfaces last and worst.
        const target = options.find((o) => o.active && o.content.includes("iso")) ?? options.find((o) => o.active);
        if (target) {
          try {
            await get<unknown>(creds, `/api2/json/nodes/${node}/storage/${target.id}/content`);
            checks.push({
              name: `${node}: storage readable`,
              status: "pass",
              detail: `read ${target.id} (${options.length} storage(s) visible)`,
            });
          } catch (e) {
            checks.push({
              name: `${node}: storage readable`,
              status: "fail",
              detail:
                `${node} lists ${target.id}, but reading it failed: ${(e as Error).message}. ` +
                `The privilege check above is self-reported and does not catch this.`,
            });
          }
        }
      }
    } catch (e) {
      checks.push({ name: `${node}: storage list`, status: "fail", detail: (e as Error).message });
    }

    // ⭐ EXERCISED, for the same reason the storage read above is, and against the same class
    // of failure. `SDN.Use` / `SDN.Audit` are in REQUIRED_PRIVS, but the privilege check that
    // enforces them reads `/access/permissions` — the token describing ITSELF, which was
    // measured wrong on 2026-08-29 (full `Datastore.*` reported for a token that could not
    // read one storage). So a token can pass that check and still have its bridges filtered.
    //
    // 🔴 What makes this worth a second call rather than a comment: SDN filtering does NOT
    // 403. `GET /nodes/<node>/network` returns 200 and simply OMITS the bridge, so the
    // failure lands much later inside arcane-mage's `validate_network` as "Network not
    // present on hypervisor" — naming a bridge that is present, UP, and correct, which sends
    // the operator to debug networking instead of the token. Silence is the whole problem;
    // the only way to see it is to make the call the provision will make.
    //
    // The assertion is "at least one bridge", not "the bridge you configured": `init` runs
    // this before any inventory exists, so the intended bridge is not knowable yet. A node
    // with zero visible bridges cannot host a VM either way, so the weaker claim still
    // catches every case this is here for.
    try {
      const ifaces = await get<NetworkRow[]>(creds, `/api2/json/nodes/${node}/network`);
      const bridges = ifaces.map((i) => (i.type === "bridge" ? i.iface ?? "" : "")).filter(Boolean).sort();
      checks.push(
        bridges.length > 0
          ? {
              name: `${node}: bridges visible`,
              status: "pass",
              detail: bridges.join(", "),
            }
          : {
              name: `${node}: bridges visible`,
              status: "fail",
              detail:
                `${node} reports NO bridge. Proxmox does not 403 a missing SDN privilege — it ` +
                `returns 200 and omits the bridge — so this passes every self-reported check ` +
                `and then fails at provision as "Network not present on hypervisor". Add ` +
                `SDN.Use and SDN.Audit to the role, or (if they are already granted) restart ` +
                `pvedaemon and pveproxy on ${node} to clear a stale ACL. ` +
                `Saw: ${ifaces.map((i) => i.iface).filter(Boolean).join(", ") || "nothing at all"}.`,
            }
      );
    } catch (e) {
      checks.push({
        name: `${node}: bridges visible`,
        status: "fail",
        detail: `could not read ${node}'s network config: ${(e as Error).message}`,
      });
    }
  }

  return { ok: !checks.some((c) => c.status === "fail" && !c.advisory), checks, survey, missingPrivs };
}

/** Storages that can hold VM disks and are known NOT to spin — the safe answers to
 * "storage pool for VM images". A `null` (unresolved) storage is deliberately NOT
 * offered: this list exists to make the silent-benchmark-failure unpickable. */
export function ssdImageStorages(options: StorageOption[]): StorageOption[] {
  return options.filter((o) => o.active && o.content.includes("images") && o.rotational === false);
}

/**
 * Storages that can hold ISOs, SHARED ONES FIRST.
 *
 * Rotational is irrelevant — an ISO is read once at boot. What matters is whether the
 * cluster shares it: the agent refreshes the ArcaneOS ISO onto the storage each declared
 * host names, so a shared NFS/CIFS target is staged once and every node sees the new
 * release, while per-host storage means N copies and N chances for one host to be left on
 * a stale ISO. Ordering is the recommendation — the wizard offers `[0]` as its default.
 */
export function isoStorages(options: StorageOption[]): StorageOption[] {
  return options
    .filter((o) => o.active && o.content.includes("iso"))
    .sort((a, b) => Number(b.shared) - Number(a.shared));
}

/**
 * How to label a storage in a one-line list.
 *
 * "?" used to be the answer for everything whose media could not be resolved through LVM
 * — which on a real cluster is most of them: NFS, CIFS, dir-backed, and every per-host VG
 * belonging to a DIFFERENT host. That reads as "the tool is broken", when in fact the
 * media question is the wrong question for a network share, and a storage that is not
 * active here is not a choice at all.
 */
/**
 * Can the storage the operator NAMED actually hold what they named it for?
 *
 * This exists because of a real provision failure (2026-08-29, pve50): `PROXMOX_STORAGE_ISO`
 * was set to `local-lvm`, which is LVM-thin and cannot hold ISO content at all. Nothing
 * objected. The agent found no ArcaneOS ISO, emitted a config with an empty `iso_name`, and
 * the operator's first sight of the problem was a Python traceback from `arcane-mage` four
 * hours later — a pydantic pattern failure on `^FluxLive-\d{10}\.iso$`, which names neither
 * the storage nor the setting that caused it.
 *
 * Proxmox states what each storage may hold, so this is *knowable* rather than a heuristic —
 * which is the whole argument for checking it: `content.includes("iso")` is one comparison,
 * and skipping it costs a provision cycle and an unreadable stack trace.
 *
 * Returns `undefined` when there is nothing to say, INCLUDING when it cannot be judged (no
 * survey, e.g. the probe was skipped). Silence here means "not disproved", never "verified" —
 * callers that want to distinguish those must check `options.length` themselves.
 */
export function storageContentProblem(
  id: string,
  options: StorageOption[],
  need: "iso" | "images" | "import"
): string | undefined {
  if (!id || options.length === 0) return undefined;
  const found = options.find((o) => o.id === id);
  if (!found) {
    return `"${id}" is not a storage this token can see. Available: ${options.map((o) => o.id).join(", ") || "none"}.`;
  }
  if (!found.content.includes(need)) {
    return (
      `"${id}" is ${found.type} and cannot hold ${need} content ` +
      `(Proxmox says it holds: ${found.content.join(", ") || "nothing"}). ` +
      (need === "iso"
        ? `The agent would find no ArcaneOS ISO there, and the provision fails later inside ` +
          `arcane-mage on an empty iso_name rather than here.`
        : need === "import"
          ? `arcane-mage imports the EFI and config images through it, and refuses the provision ` +
            `with "Storage type missing on hypervisor", which names no storage. Enable "Import" ` +
            `in Datacenter → Storage → ${id} → Content.`
          : `VM disks cannot be created on it.`)
    );
  }
  // Ordered after the content check on purpose: a storage that is BOTH the wrong type and
  // inactive should be reported as the wrong type, which is the fact that does not change
  // when the node comes back.
  if (!found.active) {
    return `"${id}" is defined but not active on this node, so the agent cannot use it from here.`;
  }
  return undefined;
}

export function describeStorage(o: StorageOption): string {
  if (!o.active) return "elsewhere in the cluster";
  if (o.rotational === true) return "HDD";
  if (o.rotational === false) return "SSD";
  // A network storage has no local spindle to classify; its type IS the useful answer,
  // and `shared` is what decides whether it is the right ISO target.
  if (o.shared) return `${o.type.toUpperCase()}, shared`;
  return o.type ? o.type : "?";
}

export function formatProbe(checks: ProbeResult[]): string {
  const icon: Record<ProbeStatus, string> = { pass: "+", fail: "x", skip: "-" };
  return checks.map((c) => `  ${c.advisory && c.status === "fail" ? "!" : icon[c.status]} ${c.name}: ${c.detail}`).join("\n");
}
