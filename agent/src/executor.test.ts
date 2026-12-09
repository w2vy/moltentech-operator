import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { Job } from "@moltentech/protocol";
import type { AgentConfig } from "./config";
import { inventoryHostFor, buildProvisionYaml, classifyAmFailure, amFailure, provisionStorages, storageLine, parseAmJson, redactToken, coerceVmId, clipMessage, AM_MESSAGE_MAX } from "./executor";
import type { AmResult } from "./executor";

// arcane-mage parses the config disk with PyYAML `yaml.safe_load`. Parse the generated
// YAML with the SAME loader so the test proves what the node would actually see.
function safeLoad(yaml: string): unknown {
  const out = execFileSync(
    "python3",
    ["-c", "import sys,json,yaml; json.dump(yaml.safe_load(sys.stdin.read()), sys.stdout)"],
    { input: yaml, encoding: "utf8" }
  );
  return JSON.parse(out);
}

const host: AgentConfig["host"] = {
  network: "vmbr0",
  storageImages: "local-lvm",
  storageIso: "local",
  storageImport: "local",
  arcaneIso: "FluxLive.iso",
  sshPubkey: "",
  consoleHash: "!",
};
const cfg = { host } as unknown as AgentConfig;

/** A Job with a valid slot; nodeConfig is supplied per-test (possibly hostile). */
function jobWith(nodeConfig: Record<string, unknown>, slotExtra: Record<string, unknown> = {}): Job {
  return {
    schemaVersion: 1,
    jobId: "job-1",
    providerSlug: "moltentech",
    action: "provision",
    leaseExpiresAt: new Date(Date.now() + 60_000).toISOString(),
    slot: {
      vmName: "mt-186-n1",
      tier: "cumulus",
      nodeName: "pve20",
      ipAddress: "10.0.0.10",
      lanIp: "192.168.186.10/24",
      gateway: "192.168.186.1",
      dns1: "8.8.8.8",
      dns2: "1.1.1.1",
      vlan: 186,
      apiPort: 16127,
      network: null,
      storagePool: null,
      vmId: null,
      diskLimit: null,
      cpuLimit: null,
      networkLimit: null,
      startupConfig: null,
      rateLimit: null,
      vmTags: null,
      vmDescription: null,
      ...slotExtra,
    },
    nodeConfig,
  } as unknown as Job;
}

/** A benign nodeConfig, for tests whose subject is the slot rather than the identity. */
const PLAIN_NODE_CONFIG = {
  fluxId: "t1abcdefghijkmnopqrstuvwx",
  fluxIdentityKey: "Kx1abcdefghijkmnopqrstuvwxyz0123456789ABCDEFGHJKLMN",
  collateralTxid: "a".repeat(64),
  collateralVout: 0,
  discordUserId: null,
  discordWebhook: null,
  telegramBotToken: null,
  telegramChatId: null,
};

type Hyp = { nodes: Array<{ hypervisor: Record<string, unknown> }> };

/** Parse and reach the single node's hypervisor block, asserting it is actually there. */
function hypervisorOf(yaml: string): Record<string, unknown> {
  const node = (safeLoad(yaml) as Hyp).nodes[0];
  assert.ok(node, "generated YAML has no nodes[0]");
  return node.hypervisor;
}

test("a slot's VLAN is tagged by Proxmox on the NIC, never inside the guest", () => {
  type Node = { hypervisor: Record<string, unknown>; network: Record<string, unknown> };
  const nodeOf = (job: Job): Node => {
    const node = (safeLoad(buildProvisionYaml(job, cfg)) as { nodes: Node[] }).nodes[0];
    assert.ok(node, "generated YAML has no nodes[0]");
    return node;
  };
  const tagged = nodeOf(jobWith(PLAIN_NODE_CONFIG));
  assert.equal(tagged.hypervisor.vlan_tag, 186);
  assert.equal(tagged.network.vlan, undefined);

  const plain = nodeOf(jobWith(PLAIN_NODE_CONFIG, { vlan: null }));
  assert.equal(plain.hypervisor.vlan_tag, undefined);
  assert.equal(plain.network.vlan, undefined);
});

test("⭐ a locked console is console_login: false; a hash is written as given (DG-0004, 2026-12-09)", () => {
  type Sys = { nodes: Array<{ system: Record<string, unknown> }> };
  const systemOf = (consoleHash: string): Record<string, unknown> => {
    const c = { host: { ...host, consoleHash } } as unknown as AgentConfig;
    const node = (safeLoad(buildProvisionYaml(jobWith(PLAIN_NODE_CONFIG), c)) as Sys).nodes[0];
    assert.ok(node, "generated YAML has no nodes[0]");
    return node.system;
  };
  for (const locked of ["!", "*", ""]) {
    const sys = systemOf(locked);
    assert.equal(sys.console_login, false, `consoleHash ${JSON.stringify(locked)}`);
    assert.equal(sys.hashed_console, undefined, `consoleHash ${JSON.stringify(locked)}`);
  }
  const hash = "$y$j9T$abcdefghijklmnop$0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdef";
  const sys = systemOf(hash);
  assert.equal(sys.hashed_console, hash);
  assert.equal(sys.console_login, undefined);
});

// The stamp is multi-line by design and carries `#`, `:` and a `--- signed ---` line that a
// later build puts a signed record under. PyYAML must hand arcane-mage back the exact bytes:
// a signature verified over a reflowed description would fail with nothing pointing at YAML.
test("a multi-line vmDescription survives PyYAML byte for byte", () => {
  const description =
    "# flux-hub\nkind:     paid\nrental:   MT-0075\ntier:     cumulus\n" +
    "term:     recurring (monthly)\n--- signed ---\n{\"recordId\":\"rec_01\",\"pct\":100%}";
  const yaml = buildProvisionYaml(
    jobWith(PLAIN_NODE_CONFIG, { vmTags: "flux-hub;paid;cumulus", vmDescription: description }),
    cfg
  );
  const hyp = hypervisorOf(yaml);
  assert.equal(hyp.tags, "flux-hub;paid;cumulus");
  assert.equal(hyp.description, description);
});

// The same defence as every other string field: a raw interpolation here would let a crafted
// description close the scalar and define a sibling key under `hypervisor`.
test("a vmDescription cannot inject a sibling hypervisor key", () => {
  const hostile = "# flux-hub\nstorage_images: attacker-pool\nnode: pve-elsewhere";
  const yaml = buildProvisionYaml(jobWith(PLAIN_NODE_CONFIG, { vmDescription: hostile }), cfg);
  const hyp = hypervisorOf(yaml);
  assert.equal(hyp.description, hostile);
  assert.equal(hyp.storage_images, "local-lvm");
  assert.equal(hyp.node, "pve20");
});

// An operator whose hub has not shipped the stamp yet sends neither field; the YAML must be
// identical to today's, or arcane-mage sees keys it may not understand.
test("null vmTags/vmDescription emit no keys at all", () => {
  const yaml = buildProvisionYaml(jobWith(PLAIN_NODE_CONFIG), cfg);
  assert.ok(!yaml.includes("tags:"), "emitted a tags: key for a null vmTags");
  assert.ok(!yaml.includes("description:"), "emitted a description: key for a null vmDescription");
});

// The YAML that an operator's node config disk looks like normally — sanity check that
// escaping did not change the parsed structure/values.
test("normal config renders a well-formed single node with operator hypervisor", () => {
  const yaml = buildProvisionYaml(
    jobWith({
      fluxId: "t1abcdefghijkmnopqrstuvwx",
      fluxIdentityKey: "Kx1abcdefghijkmnopqrstuvwxyz0123456789ABCDEFGHJKLMN",
      collateralTxid: "a".repeat(64),
      collateralVout: 0,
      discordUserId: null,
      discordWebhook: null,
      telegramBotToken: null,
      telegramChatId: null,
    }),
    cfg
  );
  const doc = safeLoad(yaml) as { nodes: Array<{ hypervisor: Record<string, unknown>; fluxnode: Record<string, unknown> }> };
  assert.equal(doc.nodes.length, 1);
  assert.equal(doc.nodes[0]!.hypervisor.node, "pve20");
  assert.equal(doc.nodes[0]!.hypervisor.vm_name, "mt-186-n1");
  assert.equal((doc.nodes[0]!.fluxnode as any).identity.flux_id, "t1abcdefghijkmnopqrstuvwx");
});

// The core security assertion: a hostile value that reaches buildProvisionYaml (bypassing
// the schema) must land as a STRING, never inject a sibling key that overrides hypervisor.
test("hostile discordWebhook cannot inject a sibling hypervisor key", () => {
  const payload =
    "http://x\n    hypervisor:\n      node: victim-pve\n      vm_id: 999\n      storage_images: victim-pool";
  const yaml = buildProvisionYaml(
    jobWith({
      fluxId: "t1abcdefghijkmnopqrstuvwx",
      fluxIdentityKey: "Kx1abcdefghijkmnopqrstuvwxyz0123456789ABCDEFGHJKLMN",
      collateralTxid: "a".repeat(64),
      collateralVout: 0,
      discordUserId: "12345",
      discordWebhook: payload,
      telegramBotToken: null,
      telegramChatId: null,
    }),
    cfg
  );
  const doc = safeLoad(yaml) as { nodes: Array<{ hypervisor: Record<string, unknown>; fluxnode: any }> };
  // Operator's hypervisor is intact — NOT overridden by the injected block.
  assert.equal(doc.nodes[0]!.hypervisor.node, "pve20");
  assert.equal(doc.nodes[0]!.hypervisor.vm_id, undefined);
  assert.equal(doc.nodes[0]!.hypervisor.storage_images, "local-lvm");
  // The payload round-trips verbatim as the webhook string value.
  assert.equal(doc.nodes[0]!.fluxnode.notifications.discord.webhook_url, payload);
});

test("hostile flux_id cannot inject structure either", () => {
  const payload = "id\n    hypervisor:\n      node: victim-pve";
  const yaml = buildProvisionYaml(
    jobWith({
      fluxId: payload,
      fluxIdentityKey: "Kx1abcdefghijkmnopqrstuvwxyz0123456789ABCDEFGHJKLMN",
      collateralTxid: "a".repeat(64),
      collateralVout: 0,
      discordUserId: null,
      discordWebhook: null,
      telegramBotToken: null,
      telegramChatId: null,
    }),
    cfg
  );
  const doc = safeLoad(yaml) as { nodes: Array<{ hypervisor: Record<string, unknown>; fluxnode: any }> };
  assert.equal(doc.nodes[0]!.hypervisor.node, "pve20");
  assert.equal(doc.nodes[0]!.fluxnode.identity.flux_id, payload);
});

// Per-host network: the slot carries its host's bridge (pve40 = vmbr184, not the agent's
// global vmbr0). A non-null slot.network overrides the host default; null falls back to it.
test("slot.network overrides the agent's global host network", () => {
  const base = jobWith({
    fluxId: "t1abcdefghijkmnopqrstuvwx",
    fluxIdentityKey: "Kx1abcdefghijkmnopqrstuvwxyz0123456789ABCDEFGHJKLMN",
    collateralTxid: "a".repeat(64),
    collateralVout: 0,
    discordUserId: null,
    discordWebhook: null,
    telegramBotToken: null,
    telegramChatId: null,
  });

  const override = { ...base, slot: { ...base.slot, network: "vmbr184" } } as Job;
  const overrideDoc = safeLoad(buildProvisionYaml(override, cfg)) as {
    nodes: Array<{ hypervisor: Record<string, unknown> }>;
  };
  assert.equal(overrideDoc.nodes[0]!.hypervisor.network, "vmbr184");

  // null slot.network → falls back to the agent's configured host.network (vmbr0).
  const fallbackDoc = safeLoad(buildProvisionYaml(base, cfg)) as {
    nodes: Array<{ hypervisor: Record<string, unknown> }>;
  };
  assert.equal(fallbackDoc.nodes[0]!.hypervisor.network, "vmbr0");
});

// Defense in depth: the protocol schema refuses a control char before it ever reaches
// the agent's YAML builder.
test("Job schema rejects control chars in nodeConfig strings", () => {
  assert.throws(() =>
    Job.parse({
      schemaVersion: 1,
      jobId: "job-1",
      providerSlug: "moltentech",
      action: "provision",
      leaseExpiresAt: new Date(Date.now() + 60_000).toISOString(),
      slot: {
        vmName: "mt-186-n1",
        tier: "cumulus",
        nodeName: "pve20",
        ipAddress: "10.0.0.10",
        gateway: "192.168.186.1",
        apiPort: 16127,
      },
      nodeConfig: {
        fluxId: "ok",
        fluxIdentityKey: "ok",
        collateralTxid: "ok",
        collateralVout: 0,
        discordWebhook: "http://x\n    hypervisor:\n      node: victim",
      },
    })
  );
});

// ─────────────────────────────────────────────────────────────────────────────
// Failure classification (Phase 2 of the job retry queue).
//
// The rule under test is deliberately asymmetric: recognising a failure as
// `transient` licenses MT to re-run the job unattended, so the bar for that
// verdict is high and everything unrecognised must fall through to `unknown`.
// ─────────────────────────────────────────────────────────────────────────────

/** Shape a fake arcane-mage run whose provision trace ends in `messages`. */
function amRun(messages: string[], extra: Partial<AmResult> = {}): AmResult {
  return {
    error: null,
    stdout: "",
    stderr: "",
    json: {
      ok: false,
      error: "Provisioning failed",
      nodes: [
        {
          hostname: "pve25",
          ok: false,
          steps: [
            { ok: true, message: "Validated hypervisor" },
            ...messages.map((message) => ({ ok: false, message })),
          ],
        },
      ],
    },
    ...extra,
  };
}

test("classify: pre-flight cluster failures are transient", () => {
  // Both are raised before anything is mutated, and both are the MT-0010 class.
  assert.equal(classifyAmFailure(amRun(["Cluster has lost quorum, refusing to provision"])), "transient");
  assert.equal(classifyAmFailure(amRun(["Node 'pve25' is offline in cluster"])), "transient");
});

test("classify: unreachable Proxmox API is transient", () => {
  assert.equal(classifyAmFailure(amRun(["Unable to get Proxmox api version"])), "transient");
  assert.equal(classifyAmFailure(amRun(["Unable to get Proxmox storage state"])), "transient");
  assert.equal(classifyAmFailure(amRun(["Unable to list VMs on pve25"])), "transient");
});

test("classify: an upload into local:import is transient — it runs before create_vm", () => {
  assert.equal(classifyAmFailure(amRun(["Unable to upload Config image to hypervisor"])), "transient");
  assert.equal(classifyAmFailure(amRun(["Unable to upload EFI image to hypervisor"])), "transient");
});

test("classify: a create whose import file was missing is transient; other creates stay unknown", () => {
  const efi =
    "Unable to create VM on hypervisor: unable to create VM 219 - cannot import from 'local:import/arcane_efi.raw' - " +
    "Could not open '/var/lib/vz/import/arcane_efi.raw': No such file or directory";
  assert.equal(classifyAmFailure(amRun([efi])), "transient");
  assert.equal(
    classifyAmFailure(amRun(["Unable to create VM on hypervisor: HTTP 500: storage 'local-lvm' is full"])),
    "unknown"
  );
  assert.equal(
    classifyAmFailure(amRun(["Unable to create VM on hypervisor: task still running after 600s"])),
    "unknown"
  );
});

test("classify: a name collision is permanent", () => {
  assert.equal(
    classifyAmFailure(amRun(["VM name 'mt-186-n4' already exists on node 'pve25'"])),
    "permanent"
  );
  assert.equal(classifyAmFailure(amRun(["Unable to generate vm config"])), "permanent");
});

test("classify: a storage without the content type it is used for is permanent", () => {
  // GCNLab ion8 2026-12-09: `local` lacked Import. Only a Proxmox edit fixes it.
  assert.equal(classifyAmFailure(amRun(["Storage type missing on hypervisor"])), "permanent");
});

test("classify: permanent wins over transient when both appear", () => {
  // A run can trip several steps; the permanent one decides, because retrying
  // cannot clear it no matter how transient its neighbour was.
  assert.equal(
    classifyAmFailure(
      amRun(["Node 'pve25' is offline in cluster", "VM name 'x' already exists on node 'pve30'"])
    ),
    "permanent"
  );
});

test("classify: mutating steps stay unknown — the real cause never reaches us", () => {
  // arcane-mage collapses the Proxmox HTTP status to a bool before the CLI sees
  // it, so these could be a transient 595 or a full disk. Never auto-retry.
  for (const m of [
    "Unable to create VM on hypervisor",
    "Unable to start VM on hypervisor",
    "Unable to clean up disk images on hypervisor",
  ]) {
    assert.equal(classifyAmFailure(amRun([m])), "unknown", m);
  }
});

test("classify: a timeout is unknown, not transient", () => {
  // The VM may be half-built; a blind retry is not obviously safe.
  const killed = amRun([], { error: Object.assign(new Error("timeout"), { killed: true }) });
  assert.equal(classifyAmFailure(killed), "unknown");
});

test("classify: a missing arcane-mage binary is permanent", () => {
  const enoent = amRun([], { error: Object.assign(new Error("spawn ENOENT"), { code: "ENOENT" }) });
  assert.equal(classifyAmFailure(enoent), "permanent");
});

test("classify: no trace at all is unknown", () => {
  // Exactly MT-0010's stored evidence: pydantic noise on stderr, nothing else.
  const bare: AmResult = {
    error: null,
    stdout: "",
    stderr: "PydanticSerializationUnexpectedValue: Expected 6 fields but got 5",
    json: { ok: false, error: "Provisioning failed" },
  };
  assert.equal(classifyAmFailure(bare), "unknown");
});

test("failure message leads with the failed step, not the generic error", () => {
  const msg = amFailure(amRun(["Node 'pve25' is offline in cluster"], { stderr: "pydantic noise" }));
  assert.match(msg, /^\[step\] Node 'pve25' is offline in cluster/);
  // stderr is retained for debugging, but demoted below the real signal.
  assert.ok(msg.indexOf("pydantic noise") > msg.indexOf("[step]"));
});

test("⭐ a provision failure names the three storages it used, under the step (2026-10-05)", () => {
  const st = { images: "local-lvm", iso: "local", import: "local" };
  const msg = amFailure(amRun(["Storage type missing on hypervisor"], { stderr: "x".repeat(10_000) }), storageLine(st));
  assert.match(msg, /^\[step\] Storage type missing on hypervisor\n\n\[storage\] images=local-lvm iso=local import=local/);
});

test("the storages reported are the ones the YAML wrote: slot storagePool wins for images", () => {
  const h = { storageImages: "env-images", storageIso: "env-iso", storageImport: "local" } as Parameters<typeof provisionStorages>[1];
  assert.deepEqual(provisionStorages({ slot: { storagePool: "nvme1" } } as Parameters<typeof provisionStorages>[0], h), {
    images: "nvme1",
    iso: "env-iso",
    import: "local",
  });
  assert.equal(provisionStorages({ slot: {} } as Parameters<typeof provisionStorages>[0], h).images, "env-images");
});

test("⭐ a teardown's steps are at the top level, and its failure names the step (2026-11-24)", () => {
  // What `deprovision --vm-name --json` really prints. Reading only `nodes[]` left the operator
  // with "Deprovisioning failed" and the command line.
  const r: AmResult = {
    error: null,
    stdout: "",
    stderr: "",
    json: {
      ok: false,
      error: "Deprovisioning failed",
      vm_id: 100,
      steps: [
        { ok: true, message: "Deleting VM and disks..." },
        { ok: false, message: "Failed to delete VM: task status unreadable (request timed out)" },
      ],
    },
  };
  assert.match(amFailure(r), /^\[step\] Failed to delete VM: task status unreadable \(request timed out\)\n\nDeprovisioning failed/);
  assert.equal(classifyAmFailure(r), "unknown", "half-mutated: never retried blindly");
});

test("parseAmJson survives stray stdout above the payload", () => {
  // A single stray line used to drop the entire structured payload.
  const out = 'warning: deprecated flag\n{"ok":false,"error":"Provisioning failed"}';
  assert.deepEqual(parseAmJson(out), { ok: false, error: "Provisioning failed" });
});

test("parseAmJson returns null when there is no JSON at all", () => {
  assert.equal(parseAmJson("Traceback (most recent call last):"), null);
});

// --- token redaction (found live on staging 2026-08-09) ---------------------

test("redactToken removes every occurrence of the secret, not just the first", () => {
  // Obviously-fake, and it must stay that way: this test originally used the REAL
  // leaked token as its fixture, which published a live credential to a public repo
  // (rotated 2026-08-10; see .gitleaksignore). Reproducing a leak never needs the
  // actual value — redactToken only cares that the substring occurs more than once.
  const secret = "00000000-0000-4000-8000-000000000000";
  const text = `Command failed: arcane-mage provision --token mt-agent@pve!agent=${secret} -c /tmp/x.yaml\nretry with ${secret}`;
  const out = redactToken(text, secret);
  assert.equal(out.includes(secret), false);
  assert.equal(out.match(/<redacted>/g)?.length, 2);
  // The rest of the diagnostic must survive — this text is the only debugging aid an
  // operator gets for a failed provision.
  assert.match(out, /arcane-mage provision --token mt-agent@pve!agent=<redacted>/);
});

test("redactToken is a no-op without a usable secret", () => {
  assert.equal(redactToken("nothing to hide", undefined), "nothing to hide");
  assert.equal(redactToken("nothing to hide", ""), "nothing to hide");
});

test("REGRESSION: a very short secret does not redact the whole message", () => {
  // A 1-2 char value would otherwise turn every occurrence of that character into a
  // placeholder and destroy the diagnostic.
  assert.equal(redactToken("aaa bbb aaa", "a"), "aaa bbb aaa");
});

test("REGRESSION #92: a STRING vm_id from arcane-mage is captured, not dropped", () => {
  // Proxmox `GET /cluster/nextid` answers "105", and nothing on arcane-mage's
  // provision path coerces it, so the payload really does carry a string. The old
  // `typeof === "number"` guard dropped it and Slot.vmId was NULL on every
  // agent-path success. Verified against arcane-mage 2.1.0 on real hardware.
  assert.equal(coerceVmId("105"), 105);
  assert.equal(coerceVmId(105), 105);
});

test("coerceVmId rejects anything that is not a usable vmid", () => {
  // A vmid must be a positive integer; everything else must stay undefined rather
  // than write a bogus id onto the Slot.
  for (const bad of [undefined, null, "", "  ", "abc", "1e3x", NaN, 0, -5, 1.5, "0", "-1", {}, []]) {
    assert.equal(coerceVmId(bad), undefined, `expected undefined for ${JSON.stringify(bad)}`);
  }
});

test("classify: a teardown that cannot discover nodes is transient, not unknown", () => {
  // `deprovision` against an unreachable Proxmox emits NO nodes[] trace at all, so
  // this arrives via json.error rather than a failed step — the shape that used to
  // fall through to `unknown` and leave teardowns unable to auto-retry a fault that
  // provisions retry happily. Discovery is read-only, so a retry is provably safe.
  const r: AmResult = {
    error: null,
    stdout: "",
    stderr: "",
    json: { ok: false, error: "Unable to discover hypervisor nodes" },
  };
  assert.equal(classifyAmFailure(r), "transient");
});

test("classify: a half-mutated teardown stays unknown even so", () => {
  // Only the discovery phase is safe to retry blindly. A failure at an actual
  // deletion step must still land in the admin queue.
  assert.equal(classifyAmFailure(amRun(["Unable to delete VM on hypervisor"])), "unknown");
});

// ── D3-B: the rotated VMID and how it interacts with a declared pin ─────────────

/** Minimal valid nodeConfig — the D3-B cases care only about the hypervisor block. */
function plainConfig(): Record<string, unknown> {
  return {
    fluxId: "t1abcdefghijkmnopqrstuvwx",
    fluxIdentityKey: "Kx1abcdefghijkmnopqrstuvwxyz0123456789ABCDEFGHJKLMN",
    collateralTxid: "a".repeat(64),
    collateralVout: 0,
    discordUserId: null,
    discordWebhook: null,
    telegramBotToken: null,
    telegramChatId: null,
  };
}

test("D3-B: a rotated vm_id is emitted when MT sent no pin", () => {
  const doc = safeLoad(buildProvisionYaml(jobWith(plainConfig()), cfg, 4242)) as {
    nodes: { hypervisor: { vm_id?: number } }[];
  };
  assert.equal(doc.nodes[0]!.hypervisor.vm_id, 4242);
});

test("D3-B: a DECLARED pin beats the rotated id", () => {
  // slot.vmId here can only be an operator's per-slot `vmId` from inventory.json —
  // a deliberate choice — because since D2-A a teardown clears the residual one.
  // Rotation must never override it, or declaring a pin would stop meaning anything.
  const job = jobWith(plainConfig());
  (job.slot as { vmId: number | null }).vmId = 777;
  const doc = safeLoad(buildProvisionYaml(job, cfg, 4242)) as {
    nodes: { hypervisor: { vm_id?: number } }[];
  };
  assert.equal(doc.nodes[0]!.hypervisor.vm_id, 777);
});

test("D3-B: no pin and no rotated id omits vm_id entirely", () => {
  // The fallback when the cluster listing fails: arcane-mage calls /cluster/nextid,
  // i.e. exactly the pre-D3-B behaviour. Rotation must never fail a provision.
  const doc = safeLoad(buildProvisionYaml(jobWith(plainConfig()), cfg)) as {
    nodes: { hypervisor: { vm_id?: number } }[];
  };
  assert.equal(doc.nodes[0]!.hypervisor.vm_id, undefined);
});

// 0.11.24 — the inventory's host row is honoured between the slot and the env defaults.
// Before this the host-level network/storage fields were reported to the hub and ignored
// at provision, so a fleet with per-host bridges had to repeat the bridge on every slot.
test("provision precedence is slot → inventory host → .env.operator", () => {
  const base = jobWith({
    fluxId: "t1abcdefghijkmnopqrstuvwx",
    fluxIdentityKey: "Kx1abcdefghijkmnopqrstuvwxyz0123456789ABCDEFGHJKLMN",
    collateralTxid: "a".repeat(64),
    collateralVout: 0,
    discordUserId: null,
    discordWebhook: null,
    telegramBotToken: null,
    telegramChatId: null,
  });
  const hyp = (doc: unknown) => (doc as { nodes: Array<{ hypervisor: Record<string, unknown> }> }).nodes[0]!.hypervisor;
  const pve20 = { name: "pve20", nodeName: "pve20", network: "vmbr186", storageImages: "ss8", storageIso: "pve55-shared", slots: [] };

  // Inventory host fills what the slot leaves null; env is not consulted for those.
  const viaHost = hyp(safeLoad(buildProvisionYaml(base, cfg, undefined, pve20)));
  assert.equal(viaHost.network, "vmbr186");
  assert.equal(viaHost.storage_images, "ss8");
  assert.equal(viaHost.storage_iso, "pve55-shared");
  assert.equal(viaHost.storage_import, "local"); // no inventory field — env

  // The slot still wins over its host.
  const slotWins = { ...base, slot: { ...base.slot, network: "vmbr185", storagePool: "ss3" } } as Job;
  const viaSlot = hyp(safeLoad(buildProvisionYaml(slotWins, cfg, undefined, pve20)));
  assert.equal(viaSlot.network, "vmbr185");
  assert.equal(viaSlot.storage_images, "ss3");
  assert.equal(viaSlot.storage_iso, "pve55-shared");

  // A host row with nothing declared, or no row at all, falls through to env — exactly as before.
  const bare = hyp(safeLoad(buildProvisionYaml(base, cfg, undefined, { name: "pve20", nodeName: "pve20", slots: [] })));
  assert.equal(bare.network, "vmbr0");
  assert.equal(bare.storage_images, "local-lvm");
  assert.deepEqual(hyp(safeLoad(buildProvisionYaml(base, cfg))), hyp(safeLoad(buildProvisionYaml(base, cfg, undefined, undefined))));

  // Lookup: nodeName first, then name.
  assert.equal(inventoryHostFor([pve20], "pve20"), pve20);
  assert.equal(inventoryHostFor([{ ...pve20, name: "rack-a", nodeName: "pve20" }], "pve20")?.name, "rack-a");
  assert.equal(inventoryHostFor([{ ...pve20, name: "pve20", nodeName: "node20" }], "pve20")?.nodeName, "node20");
  assert.equal(inventoryHostFor([pve20], "pve99"), undefined);
});

test("host vmMemoryMb: opt-in per tier, omitted everywhere else", () => {
  const job = jobWith(plainConfig());
  const hyp = (doc: unknown) => (doc as { nodes: Array<{ hypervisor: Record<string, unknown> }> }).nodes[0]!.hypervisor;
  const pve35 = { name: "pve35", nodeName: "pve35", vmMemoryMb: { cumulus: 7680, nimbus: 32000 }, slots: [] };
  assert.equal(job.slot.tier, "cumulus");

  assert.equal(hyp(safeLoad(buildProvisionYaml(job, cfg, undefined, pve35))).memory_mb, 7680);
  // Another tier on the same host, a tier the host does not override, and no host row:
  // no key at all, so arcane-mage keeps its tier default.
  const nimbus = { ...job, slot: { ...job.slot, tier: "nimbus" } } as Job;
  assert.equal(hyp(safeLoad(buildProvisionYaml(nimbus, cfg, undefined, pve35))).memory_mb, 32000);
  const stratus = { ...job, slot: { ...job.slot, tier: "stratus" } } as Job;
  assert.ok(!("memory_mb" in hyp(safeLoad(buildProvisionYaml(stratus, cfg, undefined, pve35)))));
  assert.ok(!("memory_mb" in hyp(safeLoad(buildProvisionYaml(job, cfg)))));
});

test("the Proxmox token never goes on arcane-mage's command line (argv is world-readable)", async () => {
  const { arcaneMageArgv } = await import("./executor");
  const argv = arcaneMageArgv(["refresh-iso", "--json", "--node", "pve50"], "https://pve50:8006");
  assert.deepEqual(argv, ["refresh-iso", "--url", "https://pve50:8006", "--json", "--node", "pve50"]);
  assert.ok(!argv.includes("--token"));
});

test("clipMessage keeps the TAIL of a long traceback — where Python puts the exception (MT-0091 10-02)", () => {
  const frames = Array.from({ length: 200 }, (_, i) => `│ frame ${i} /usr/local/lib/python3.13/site-packages/arcane_mage/x.py:${i} │`).join("\n");
  const text = `Traceback (most recent call last)\n${frames}\nValidationError: 1 validation error for ArcaneOsConfig\nhypervisor.iso_name\n  String should match pattern '^FluxLive-\\d{10}\\.iso$'`;
  const out = clipMessage(text);
  assert.ok(out.length <= AM_MESSAGE_MAX);
  assert.match(out, /^Traceback/);
  assert.match(out, /iso_name\n  String should match pattern/);
  assert.match(out, /…\[cut\]…/);
  assert.equal(clipMessage("short"), "short");
});
