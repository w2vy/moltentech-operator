import { test } from "node:test";
import assert from "node:assert/strict";
import { askHosts, hostsFromInventory, type Ask, type AskUntil } from "./cli";
import { describeVm, parseKeepList, retireAdoptedMarks } from "./existing-nodes";
import { parseFluxNodeStatus } from "./flux-node-status";
import { existingNodeCandidates, qemuVms, slotCanTakeExistingVm, tierForVm, REQUIRED_PRIVS, type ProxmoxSurvey } from "./proxmox-probe";
import { renderInventoryJson, type Answers, type HostAnswer } from "./scaffold";
import { InventoryHost } from "./messages";

const GiB = 1024 ** 3;
const MiB = 1024 ** 2;
// Measured on pve40 2026-09-23: an ArcaneOS cumulus VM lists 4 cpus, 8 GiB, 220 GiB.
const cumulusRow = { vmid: 104, name: "flux-node-1", status: "running", cpus: 4, maxmem: 8 * GiB, maxdisk: 220 * GiB };

test("tier sizing matches arcane-mage's TIER_CONFIG, largest tier first", () => {
  assert.equal(tierForVm({ cpus: 4, maxmem: 8 * GiB, maxdisk: 220 * GiB }), "cumulus");
  assert.equal(tierForVm({ cpus: 8, maxmem: 32 * GiB, maxdisk: 440 * GiB }), "nimbus");
  assert.equal(tierForVm({ cpus: 16, maxmem: 64 * GiB, maxdisk: 880 * GiB }), "stratus");
  assert.equal(tierForVm({ cpus: 16, maxmem: 64 * GiB, maxdisk: 300 * GiB }), "cumulus", "disk caps it");
  assert.equal(tierForVm({ cpus: 2, maxmem: 8 * GiB, maxdisk: 220 * GiB }), undefined);
  // Squeezed VMs are still nodes (pve31 oldnode, 12-04: 7424 MB benched CUMULUS).
  assert.equal(tierForVm({ cpus: 4, maxmem: 7424 * MiB, maxdisk: 220 * GiB }), "cumulus");
  assert.equal(tierForVm({ cpus: 4, maxmem: 7168 * MiB, maxdisk: 220 * GiB }), "cumulus");
  assert.equal(tierForVm({ cpus: 4, maxmem: 7167 * MiB, maxdisk: 220 * GiB }), undefined);
  assert.equal(tierForVm({ cpus: 8, maxmem: 31744 * MiB, maxdisk: 440 * GiB }), "nimbus");
  assert.equal(tierForVm({ cpus: 16, maxmem: 64000 * MiB, maxdisk: 880 * GiB }), "stratus");
});

test("candidates skip undersized, already-declared and hub-built VMs", () => {
  const vms = qemuVms([
    cumulusRow,
    { vmid: "105", name: "mt-184-c2", cpus: 4, maxmem: 8 * GiB, maxdisk: 220 * GiB },
    { vmid: 106, name: "fh-mt-184-c7", cpus: 4, maxmem: 8 * GiB, maxdisk: 220 * GiB, tags: "cumulus;flux-hub;foundation" },
    { vmid: 126, name: "desktop", cpus: 2, maxmem: 8 * GiB, maxdisk: 128 * GiB },
    { name: "no-vmid" },
  ]);
  assert.equal(vms.length, 4, "a row with no VMID is dropped");
  const got = existingNodeCandidates(vms, new Set(["mt-184-c2"]));
  assert.deepEqual(got.map((c) => [c.vm.vmid, c.tier]), [[104, "cumulus"]]);
  assert.match(describeVm(vms[0]!), /^104 flux-node-1 · running · 4c\/8 GB\/220 GB → cumulus\?$/);
});

test("the probe's privilege check covers listing and renaming", () => {
  assert.ok(REQUIRED_PRIVS.includes("VM.Audit"));
  assert.ok(REQUIRED_PRIVS.includes("VM.Config.Options"));
});

test("getfluxnodestatus: parsed from the shapes measured on prod", () => {
  const txid = "dc68c94765b5db32482f10aef6a135e12ab9dc48bc8edae8916d2bb5c9ce51cc";
  const base = { status: "CONFIRMED", tier: "CUMULUS", txhash: txid, outidx: "0" };
  assert.deepEqual(parseFluxNodeStatus({ status: "success", data: { ...base, ip: "47.206.56.185" } }), {
    status: "CONFIRMED",
    tier: "cumulus",
    ip: "47.206.56.185",
    apiPort: 16127,
    collateral: { txid, vout: 0 },
  });
  const nonDefault = parseFluxNodeStatus({ status: "success", data: { ...base, ip: "47.206.56.184:16197" } });
  assert.equal(nonDefault?.ip, "47.206.56.184");
  assert.equal(nonDefault?.apiPort, 16197);
});

test("getfluxnodestatus: a starting daemon or junk is null, a bad outpoint is omitted", () => {
  assert.equal(parseFluxNodeStatus({ status: "error", data: { code: -28, message: "Loading block index..." } }), null);
  assert.equal(parseFluxNodeStatus("nope"), null);
  const noTx = parseFluxNodeStatus({ status: "success", data: { status: "STARTED", ip: "1.2.3.4", txhash: "", outidx: "0" } });
  assert.equal(noTx?.collateral, undefined);
  assert.equal(noTx?.tier, undefined);
});

test("keep list: VMIDs on the host, in order, 'none' = nothing", () => {
  const vms = qemuVms([cumulusRow, { vmid: 107, name: "flux-node-2" }]);
  assert.deepEqual(parseKeepList("none", vms), []);
  assert.deepEqual((parseKeepList("107, 104, 107", vms) as { vmid: number }[]).map((v) => v.vmid), [107, 104]);
  assert.match(parseKeepList("999", vms) as string, /not a VMID on this host/);
});

const slot = (vmName: string, existingVm?: { vmid: number; name: string }) => ({
  tier: "cumulus",
  vmName,
  ipAddress: "47.206.56.184",
  lanIp: "192.168.184.9/24",
  gateway: "192.168.184.1",
  apiPort: 16197,
  ...(existingVm ? { existingVm } : {}),
});

test("a mark is retired once Adopt renamed the VM, or the VM is gone; kept when unknown", () => {
  const hosts: HostAnswer[] = [
    {
      name: "pve40",
      storageImages: "local-lvm",
      storageIso: "local",
      slots: [
        slot("mt-184-c9", { vmid: 104, name: "flux-node-1" }),
        slot("mt-184-c8", { vmid: 105, name: "flux-node-2" }),
        slot("mt-184-c7", { vmid: 106, name: "flux-node-3" }),
      ],
    },
  ];
  const listing = { pve40: qemuVms([{ vmid: 104, name: "mt-184-c9" }, { vmid: 106, name: "flux-node-3" }]) };
  const { hosts: out, notes } = retireAdoptedMarks(hosts, listing);
  assert.deepEqual(out[0]!.slots.map((s) => s.existingVm?.vmid), [undefined, undefined, 106]);
  assert.equal(notes.length, 2);
  assert.match(notes[0]!, /adopted/);
  assert.match(notes[1]!, /no longer on pve40/);
  assert.deepEqual(retireAdoptedMarks(hosts, undefined).hosts, hosts, "no listing: keep every mark");
});

test("inventory.json carries existingVm, and the agent's schema keeps it", () => {
  const a = {
    hosts: [{ name: "pve40", storageImages: "local-lvm", storageIso: "local", slots: [slot("mt-184-c9", { vmid: 104, name: "flux-node-1" })] }],
  } as unknown as Answers;
  const parsed = InventoryHost.array().parse(JSON.parse(renderInventoryJson(a)));
  assert.deepEqual(parsed[0]!.slots[0]!.existingVm, { vmid: 104, name: "flux-node-1" });
});

/** Answer prompts by pattern; anything unmatched takes its default. */
function scripted(rules: Array<[RegExp, string]>): { ask: Ask; askUntil: AskUntil; asked: string[] } {
  const asked: string[] = [];
  const answer = (q: string, def?: string) => {
    asked.push(q);
    if (asked.length > 200) throw new Error(`prompt loop at "${q}"`);
    const hit = rules.find(([re]) => re.test(q));
    return hit ? hit[1] : def ?? "";
  };
  const ask: Ask = async (q, def) => answer(q, def);
  const askUntil: AskUntil = async (q, problem, def) => {
    const a = answer(q, def);
    const p = await problem(a);
    if (p) throw new Error(`prompt "${q}" refused "${a}": ${p}`);
    return a;
  };
  return { ask, askUntil, asked };
}

const hub = { check: async () => null, blocking: async () => undefined, advise: () => {} };

test("askHosts: a picked existing VM becomes a marked slot, pre-filled from FluxOS on the WAN", async () => {
  const survey: ProxmoxSurvey = {
    nodes: ["pve40"],
    storages: {},
    vms: { pve40: qemuVms([cumulusRow, { vmid: 200, name: "w2vy", cpus: 2, maxmem: 16 * GiB, maxdisk: 180 * GiB }]) },
  };
  const probed: string[] = [];
  const { ask, askUntil } = scripted([
    [/host name/, "pve40"],
    [/storage pool for VM images/, "local-lvm"],
    [/ArcaneOS ISO/, "local"],
    [/which are Flux nodes/, "104"],
    [/how many node slots/, "1"],
    [/^\s*WAN IP/, "47.206.56.184"],
    [/LAN gateway/, "192.168.184.1/24"],
    [/Flux API port/, "16197"],
    [/VM name suffix/, "184-c9"],
    [/LAN address/, "9"],
  ]);
  const txid = "fe44a38dfb958e35f41722e7c7fccc66eb1d95f7b12623c9fdee287ef842cb1b";
  const hosts = await askHosts(ask, askUntil, {
    prefix: "mt-",
    tiers: [],
    minimums: { cumulus: 250, nimbus: 700, stratus: 1400 },
    survey,
    hub,
    portInUse: async () => false,
    nodeStatus: async (ip, port) => {
      probed.push(`${ip}:${port}`);
      return { status: "CONFIRMED", tier: "cumulus", ip, apiPort: port, collateral: { txid, vout: 0 } };
    },
  });
  assert.deepEqual(probed, ["47.206.56.184:16197"], "probed on the WAN, never the LAN");
  const s = hosts[0]!.slots[0]!;
  assert.equal(s.vmName, "mt-184-c9");
  assert.deepEqual(s.existingVm, { vmid: 104, name: "flux-node-1", collateral: { txid, vout: 0 } });
});

test("askHosts: 'none' for the existing VM leaves an ordinary new slot", async () => {
  const survey: ProxmoxSurvey = { nodes: ["pve40"], storages: {}, vms: { pve40: qemuVms([cumulusRow]) } };
  const { ask, askUntil, asked } = scripted([
    [/host name/, "pve40"],
    [/storage pool for VM images/, "local-lvm"],
    [/ArcaneOS ISO/, "local"],
    [/which are Flux nodes/, "none"],
    [/how many node slots/, "1"],
    [/^\s*WAN IP/, "47.206.56.184"],
    [/LAN gateway/, "192.168.184.1/24"],
    [/Flux API port/, "16197"],
    [/VM name suffix/, "184-c9"],
    [/LAN address/, "9"],
  ]);
  const hosts = await askHosts(ask, askUntil, {
    prefix: "mt-",
    tiers: [],
    minimums: { cumulus: 250 },
    survey,
    hub,
    portInUse: async () => false,
    nodeStatus: async () => assert.fail("no existing VM, no probe"),
  });
  assert.equal(hosts[0]!.slots[0]!.existingVm, undefined);
  assert.ok(!asked.some((q) => /existing VM on this slot/.test(q)), "not asked when nothing is kept");
});

test("askHosts re-run: Enter all the way keeps an existing mark", async () => {
  const survey: ProxmoxSurvey = { nodes: ["pve40"], storages: {}, vms: { pve40: qemuVms([cumulusRow]) } };
  const current: HostAnswer[] = [
    { name: "pve40", storageImages: "local-lvm", storageIso: "local", slots: [slot("mt-184-c9", { vmid: 104, name: "flux-node-1" })] },
  ];
  const { ask, askUntil } = scripted([]);
  const hosts = await askHosts(ask, askUntil, {
    prefix: "mt-",
    tiers: [],
    minimums: { cumulus: 250 },
    survey,
    hub,
    current,
    portInUse: async () => false,
    nodeStatus: async () => null,
  });
  assert.deepEqual(hosts[0]!.slots.map((s) => [s.vmName, s.existingVm]), [["mt-184-c9", { vmid: 104, name: "flux-node-1" }]]);
});

test("askHosts re-run: a slot the hub built a VM on is NOT asked about an existing VM", async () => {
  // Both file slots carry a hub-built VM — the staging 2026-09-23 shape the guard exists for.
  const built = (vmid: number, name: string) => ({ vmid, name, cpus: 4, maxmem: 8 * GiB, maxdisk: 220 * GiB, tags: "cumulus;flux-hub" });
  const survey: ProxmoxSurvey = {
    nodes: ["pve40"],
    storages: {},
    vms: { pve40: qemuVms([cumulusRow, built(301, "mt-184-c8"), built(302, "mt-184-c7")]) },
  };
  const current: HostAnswer[] = [
    { name: "pve40", storageImages: "local-lvm", storageIso: "local", slots: [slot("mt-184-c8"), slot("mt-184-c7")] },
  ];
  current[0]!.slots[1]!.apiPort = 16187;
  const { ask, askUntil, asked } = scripted([
    [/which are Flux nodes/, "104"],
    [/how many node slots/, "3"],
    // The new slot's LAN prompt has no default. This answers all three the same; the test is
    // about which prompts are asked, not the addresses.
    [/LAN address — host number \(e\.g\. 5 for 192\.168\.184\.5\) or a full IP$/, "7"],
  ]);
  const hosts = await askHosts(ask, askUntil, {
    prefix: "mt-",
    tiers: [],
    minimums: { cumulus: 250 },
    survey,
    hub,
    current,
    portInUse: async () => false,
    nodeStatus: async () => null,
  });
  // Asked once: for the third (new) slot only, where the kept VM lands by default.
  assert.equal(asked.filter((q) => /existing VM on this slot/.test(q)).length, 1);
  assert.deepEqual(hosts[0]!.slots.map((s) => s.existingVm?.vmid), [undefined, undefined, 104]);
});

test("askHosts: a new slot's default port skips one where a Flux node already answers", async () => {
  const lines: string[] = [];
  const log = console.log;
  console.log = (...a: unknown[]) => void lines.push(a.join(" "));
  const defaults: string[] = [];
  const { askUntil } = scripted([
    [/host name/, "pve40"],
    [/storage pool for VM images/, "local-lvm"],
    [/ArcaneOS ISO/, "local"],
    [/how many node slots/, "1"],
    [/^\s*WAN IP/, "47.206.56.186"],
    [/LAN gateway/, "192.168.186.1/24"],
    [/VM name suffix/, "186-c9"],
    [/LAN address/, "9"],
  ]);
  const ask: Ask = async (q, def) => {
    if (/Flux API port/.test(q)) {
      defaults.push(def ?? "");
      return def ?? "";
    }
    return askUntil(q, () => undefined, def);
  };
  try {
    const hosts = await askHosts(ask, askUntil, {
      prefix: "mt-",
      tiers: [],
      minimums: { cumulus: 250 },
      survey: undefined,
      hub,
      portInUse: async (_ip, port) => port === 16127 || port === 16137,
      nodeStatus: async () => null,
    });
    assert.deepEqual(defaults, ["16147"]);
    assert.equal(hosts[0]!.slots[0]!.apiPort, 16147);
    assert.ok(lines.some((l) => /16127 already answers/.test(l)));
  } finally {
    console.log = log;
  }
});

test("askHosts: typing a live port for a NEW node warns (but does not block)", async () => {
  const lines: string[] = [];
  const log = console.log;
  console.log = (...a: unknown[]) => void lines.push(a.join(" "));
  const { ask, askUntil } = scripted([
    [/host name/, "pve40"],
    [/storage pool for VM images/, "local-lvm"],
    [/ArcaneOS ISO/, "local"],
    [/how many node slots/, "1"],
    [/^\s*WAN IP/, "47.206.56.186"],
    [/LAN gateway/, "192.168.186.1/24"],
    [/Flux API port/, "16127"],
    [/VM name suffix/, "186-c9"],
    [/LAN address/, "9"],
  ]);
  try {
    const hosts = await askHosts(ask, askUntil, {
      prefix: "mt-",
      tiers: [],
      minimums: { cumulus: 250 },
      survey: undefined,
      hub,
      portInUse: async (_ip, port) => port === 16127,
      nodeStatus: async () => null,
    });
    assert.equal(hosts[0]!.slots[0]!.apiPort, 16127);
    assert.ok(lines.some((l) => /already answers on 47\.206\.56\.186:16127/.test(l)));
  } finally {
    console.log = log;
  }
});

test("host vmMemoryMb survives render → agent schema → re-read → re-run", async () => {
  const vmMemoryMb = { cumulus: 7680, nimbus: 32000 };
  const current: HostAnswer[] = [
    { name: "pve40", storageImages: "local-lvm", storageIso: "local", vmMemoryMb, slots: [slot("mt-184-c9")] },
  ];
  const json = renderInventoryJson({ hosts: current } as unknown as Answers);
  assert.deepEqual(InventoryHost.array().parse(JSON.parse(json))[0]!.vmMemoryMb, vmMemoryMb);
  assert.deepEqual(hostsFromInventory(json)[0]!.vmMemoryMb, vmMemoryMb);
  // Never written when unset, and a malformed hand edit is dropped rather than carried.
  assert.ok(!("vmMemoryMb" in JSON.parse(renderInventoryJson({ hosts: [{ ...current[0]!, vmMemoryMb: undefined }] } as unknown as Answers))[0]));
  assert.equal(hostsFromInventory(json.replace('"cumulus": 7680', '"cumulus": "7680"'))[0]!.vmMemoryMb, undefined);

  const { ask, askUntil } = scripted([]);
  const hosts = await askHosts(ask, askUntil, {
    prefix: "mt-",
    tiers: [],
    minimums: { cumulus: 250 },
    survey: { nodes: ["pve40"], storages: {}, vms: { pve40: [] } },
    hub,
    current,
    portInUse: async () => false,
    nodeStatus: async () => null,
  });
  assert.deepEqual(hosts[0]!.vmMemoryMb, vmMemoryMb);
});

test("⭐ askHosts re-run: Enter all the way keeps every bridge — host and per-slot (prod 2026-10-04)", async () => {
  // The shape that broke: pve40 on vmbr184 with its .185 slots overridden to vmbr185. A
  // re-run to change a rental count rewrote all of it as vmbr0, and the next provision on
  // mt-185-c7 failed "Network not present on hypervisor".
  const text = JSON.stringify([
    {
      name: "pve40",
      nodeName: "pve40",
      network: "vmbr184",
      storageImages: "local-lvm",
      storageIso: "pve55-shared",
      slots: [
        { ...slot("mt-184-c2"), network: "vmbr184" },
        { ...slot("mt-185-c7"), lanIp: "192.168.185.7/24", gateway: "192.168.185.1", ipAddress: "47.206.56.185", apiPort: 16127, network: "vmbr185", storagePool: "ss4" },
      ],
    },
  ]);
  const survey: ProxmoxSurvey = { nodes: ["pve40"], storages: {}, vms: { pve40: [] } };
  const { ask, askUntil } = scripted([]);
  const hosts = await askHosts(ask, askUntil, {
    prefix: "mt-",
    tiers: [],
    minimums: { cumulus: 250 },
    survey,
    hub,
    current: hostsFromInventory(text),
    portInUse: async () => false,
    nodeStatus: async () => null,
  });
  const out = InventoryHost.array().parse(JSON.parse(renderInventoryJson({ hosts } as unknown as Answers)));
  assert.equal(out[0]!.network, "vmbr184");
  assert.deepEqual(
    out[0]!.slots.map((s) => [s.vmName, s.network, s.storagePool]),
    [
      ["mt-184-c2", "vmbr184", "local-lvm"],
      ["mt-185-c7", "vmbr185", "ss4"],
    ]
  );
});

test("⭐ askHosts re-run: an existing slot nothing was built on CAN take a kept VM (operator#197)", async () => {
  // Staging 2026-10-08: shrimp-1 (VMID 104 here) already answered on mt-184-c9's ip:port, but the
  // slot was in the file, so it could not be marked — two runs were needed (drop it, re-add it).
  const survey: ProxmoxSurvey = { nodes: ["pve40"], storages: {}, vms: { pve40: qemuVms([cumulusRow]) } };
  const current: HostAnswer[] = [
    { name: "pve40", storageImages: "local-lvm", storageIso: "local", slots: [slot("mt-184-c9")] },
  ];
  const { ask, askUntil, asked } = scripted([
    [/which are Flux nodes/, "104"],
    [/existing VM on this slot/, "104"],
  ]);
  const hosts = await askHosts(ask, askUntil, {
    prefix: "mt-",
    tiers: [],
    minimums: { cumulus: 250 },
    survey,
    hub,
    current,
    portInUse: async () => false,
    nodeStatus: async () => null,
  });
  assert.equal(asked.filter((q) => /existing VM on this slot/.test(q)).length, 1);
  assert.deepEqual(hosts[0]!.slots.map((s) => [s.vmName, s.existingVm?.vmid]), [["mt-184-c9", 104]]);
});

test("slotCanTakeExistingVm: new or marked yes; built-on or unlisted no", () => {
  const vms = qemuVms([cumulusRow, { vmid: 301, name: "mt-184-c8", cpus: 4, maxmem: 8 * GiB, maxdisk: 220 * GiB }]);
  assert.equal(slotCanTakeExistingVm(undefined, undefined), true, "a new slot");
  assert.equal(slotCanTakeExistingVm({ vmName: "mt-184-c8", existingVm: { vmid: 1 } }, vms), true, "already marked");
  assert.equal(slotCanTakeExistingVm({ vmName: "mt-184-c9" }, vms), true, "nothing built on it");
  assert.equal(slotCanTakeExistingVm({ vmName: "MT-184-C8" }, vms), false, "the hub runs a node on it");
  assert.equal(slotCanTakeExistingVm({ vmName: "mt-184-c9" }, undefined), false, "no listing proves nothing");
});

