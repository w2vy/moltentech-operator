import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { BURNER_VERSION, burnScript, burnVms, parseBurnPlan, type BurnOptions } from "./burn";
import type { HostCheckInput } from "./host-check";
import { tmpDir } from "./test-tmp";

const V = BURNER_VERSION;
const IMG = `fh-burner-${V}.qcow2`;
const CTL = `fh-burner-${V}-host.sh`;

/**
 * A fake Proxmox host: `qm list` rows, a fake GitHub release served by a stub wget, and
 * a fake controller that records the arguments it was handed instead of burning.
 */
interface Fake {
  /** `qm list` rows: [vmid, name, status]. */
  vms?: [number, string, string][];
  /** The release's files are corrupted (checksum no longer matches). */
  badChecksum?: boolean;
  /** The release does not exist (wget fails). */
  unreleased?: boolean;
  /** Files already downloaded into the burn dir. */
  cached?: boolean;
  hostname?: string;
  /** Template 9900 exists with this tags line (burn's own is `fh-burn`). */
  template?: string;
}

function run(host: HostCheckInput, fake: Fake = {}, opts: BurnOptions = {}) {
  const root = tmpDir("fh-burn-");
  const put = (rel: string, text: string, mode = 0o644) => {
    mkdirSync(dirname(join(root, rel)), { recursive: true });
    writeFileSync(join(root, rel), text);
    chmodSync(join(root, rel), mode);
  };
  const sha = (text: string) => createHash("sha256").update(text).digest("hex");
  const release = {
    [IMG]: "qcow2 bytes\n",
    [CTL]: `#!/bin/bash\necho "CONTROLLER $*" > "$FH_BURN_DIR/../controller-args"\necho controller ran\n`,
  };
  for (const [name, body] of Object.entries(release)) {
    put(`release/${name}`, fake.badChecksum && name === IMG ? "tampered\n" : body);
    put(`release/${name}.sha256`, `${sha(body)}  ${name}\n`);
    if (fake.cached) {
      put(`burn/${name}`, body);
      put(`burn/${name}.sha256`, `${sha(body)}  ${name}\n`);
    }
  }
  const rows = (fake.vms ?? []).map(([id, name, st]) => `${String(id).padStart(10)} ${name.padEnd(20)} ${st.padEnd(10)} 2048  32.00 0`);
  put(
    "bin/qm",
    `#!/bin/bash\n[ "$1" = list ] && printf '%s\\n' "      VMID NAME                 STATUS     MEM(MB)    BOOTDISK(GB) PID" ${rows.map((r) => `'${r}'`).join(" ")}\n` +
      (fake.template !== undefined ? `[ "$1 $2" = "config 9900" ] && echo 'tags: ${fake.template}'\n` : "") +
      `[ "$1" = destroy ] && echo "$*" >> "$FH_BURN_DIR/../qm.log"\nexit 0\n`,
    0o755
  );
  put(
    "bin/wget",
    `#!/bin/bash\necho "$*" >> "$FH_BURN_DIR/../wget.log"\n${fake.unreleased ? "exit 8" : 'out=$3; cp "$FAKE_RELEASE/$(basename "$4")" "$out"'}\n`,
    0o755
  );
  put("bin/id", "#!/bin/bash\necho 0\n", 0o755);
  put("bin/hostname", `#!/bin/bash\necho ${fake.hostname ?? host.name}\n`, 0o755);
  mkdirSync(join(root, "burn"), { recursive: true });
  const r = spawnSync("bash", ["-c", burnScript(host, "0.0.0-test", opts)], {
    env: { ...process.env, PATH: `${join(root, "bin")}:${process.env.PATH}`, FH_BURN_DIR: join(root, "burn"), FAKE_RELEASE: join(root, "release") },
    encoding: "utf8",
  });
  const args = join(root, "controller-args");
  const qmLog = join(root, "qm.log");
  return {
    out: r.stdout + r.stderr,
    status: r.status,
    controller: existsSync(args) ? readFileSync(args, "utf8").trim() : undefined,
    wget: existsSync(join(root, "wget.log")) ? readFileSync(join(root, "wget.log"), "utf8") : "",
    destroyed: existsSync(qmLog) ? readFileSync(qmLog, "utf8").trim() : "",
    burnDirLeft: existsSync(join(root, "burn")),
  };
}

const pve25: HostCheckInput = { name: "pve25", storageImages: "ssd", vmMemoryMb: { nimbus: 31744 }, slots: [{ tier: "nimbus", vmName: "mt-186-n5" }] };
const pve40: HostCheckInput = {
  name: "pve40",
  storageImages: "local-lvm",
  vmMemoryMb: { cumulus: 7424 },
  slots: [
    { tier: "cumulus", vmName: "mt-185-c1", storagePool: "ss1" },
    { tier: "cumulus", vmName: "mt-185-c2", storagePool: "ss3" },
    { tier: "cumulus", vmName: "mt-185-c3" },
  ],
};

test("one burn VM per slot: the host's size, the tier's cores, the slot's pool else the host's", () => {
  assert.deepEqual(burnVms(pve40), [
    { tier: "cumulus", mb: 7424, cores: 4, pool: "ss1" },
    { tier: "cumulus", mb: 7424, cores: 4, pool: "ss3" },
    { tier: "cumulus", mb: 7424, cores: 4, pool: "local-lvm" },
  ]);
  assert.deepEqual(burnVms(pve25), [{ tier: "nimbus", mb: 31744, cores: 8, pool: "ssd" }]);
});

test("--plan replaces the slots; tier defaults where the host has no size; bad plans say why", () => {
  assert.deepEqual(parseBurnPlan("nimbus:1,cumulus:2").plan, [
    { tier: "nimbus", count: 1 },
    { tier: "cumulus", count: 2 },
  ]);
  assert.deepEqual(parseBurnPlan("stratus").plan, [{ tier: "stratus", count: 1 }]);
  assert.deepEqual(burnVms(pve25, parseBurnPlan("cumulus:2").plan), [
    { tier: "cumulus", mb: 8192, cores: 4, pool: "ssd" },
    { tier: "cumulus", mb: 8192, cores: 4, pool: "ssd" },
  ]);
  assert.match(parseBurnPlan("mystery:1").error!, /tier one of cumulus, nimbus, stratus/);
  assert.match(parseBurnPlan("nimbus:0").error!, /count 1\.\.64/);
});

test("empty host: fetches and checks the release, hands the controller the plan, lists the gateway", () => {
  const r = run(pve40, { vms: [[100, "OPNsense-185", "running"], [102, "LiveCD", "stopped"]] });
  assert.equal(r.status, 0, r.out);
  assert.match(r.out, /burn: fetching fh-burner-.*\.qcow2/);
  assert.match(r.out, /also running \(they stay on, as they will under the real nodes\): OPNsense-185$/m);
  assert.doesNotMatch(r.out, /LiveCD/);
  assert.match(r.out, /3 VM\(s\): cumulus:7424:4:ss1 cumulus:7424:4:ss3 cumulus:7424:4:local-lvm/);
  assert.match(r.out, /about 9 min \(up to 18 if all-memory FAILs and it re-runs at 90%\)/);
  assert.match(r.controller!, new RegExp(`^CONTROLLER --image .*/burn/${IMG.replace(/\./g, "\\.")} --plan cumulus:7424:4:ss1 cumulus:7424:4:ss3 cumulus:7424:4:local-lvm --fill max$`));
  assert.match(r.wget, new RegExp(`releases/download/fh-burner-v${V.replace(/\./g, "\\.")}/${IMG.replace(/\./g, "\\.")}\\.sha256`));
});

test("a node VM on the host (with or without the fh- prefix) stops it before anything is fetched", () => {
  for (const name of ["mt-185-c2", "fh-mt-185-c2"]) {
    const r = run(pve40, { vms: [[110, name, "stopped"]] });
    assert.equal(r.status, 1);
    assert.match(r.out, new RegExp(`pve40 is not empty — these node VMs exist: ${name}\\(stopped\\)`));
    assert.equal(r.wget, "");
    assert.equal(r.controller, undefined);
  }
});

test("leftover burn VMs are not node VMs (the controller refuses those itself)", () => {
  const r = run(pve25, { vms: [[9900, "fh-burner-tmpl", "stopped"]] });
  assert.equal(r.status, 0, r.out);
});

test("a tampered download is refused; an unreleased version says so; a cached release is not fetched again", () => {
  const bad = run(pve25, { badChecksum: true });
  assert.equal(bad.status, 1);
  assert.match(bad.out, /does not match its \.sha256/);
  assert.equal(bad.controller, undefined);

  const missing = run(pve25, { unreleased: true });
  assert.equal(missing.status, 1);
  assert.match(missing.out, new RegExp(`is fh-burner ${V.replace(/\./g, "\\.")} released\\?`));

  const cached = run(pve25, { cached: true });
  assert.equal(cached.status, 0, cached.out);
  assert.equal(cached.wget, "");
  assert.doesNotMatch(cached.out, /fetching/);
});

test("options reach the controller; no slots and no --plan says what to do; another hostname is noted", () => {
  const r = run(pve25, {}, { fill: "90", keep: true, noRetry: true });
  assert.match(r.controller!, /--fill 90 --keep --no-retry$/);
  assert.match(r.out, /about 3 min\. Ctrl-C/);

  const none = run({ ...pve25, slots: [] });
  assert.equal(none.status, 1);
  assert.match(none.out, /pve25 has no node slots in the inventory — say what to burn: fh-toolkit burn pve25 --plan nimbus:1/);

  const other = run(pve25, { hostname: "pve26" });
  assert.match(other.out, /this plan is for pve25, and this host calls itself pve26/);
});

test("at the end the template and the download go too; --keep leaves them; a foreign 9900 is never touched", () => {
  const r = run(pve25, { template: "fh-burn" });
  assert.equal(r.status, 0, r.out);
  assert.equal(r.destroyed, "destroy 9900 --purge 1");
  assert.equal(r.burnDirLeft, false);
  assert.match(r.out, /burn: removed template 9900 and the fh-burner download$/m);

  const kept = run(pve25, { template: "fh-burn" }, { keep: true });
  assert.equal(kept.destroyed, "");
  assert.equal(kept.burnDirLeft, true);
  assert.match(kept.out, /--keep: template 9900 and .* left in place/);

  const foreign = run(pve25, { template: "customer" });
  assert.equal(foreign.status, 0, foreign.out);
  assert.equal(foreign.destroyed, "");
});

test("burn-host.sh (the released controller) rejects a malformed plan before touching the host", () => {
  const ctl = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "burner", "burn-host.sh");
  const img = join(tmpDir("fh-burn-ctl-"), "fh-burner-9.9.9.qcow2");
  writeFileSync(img, "x");
  const r = spawnSync("bash", [ctl, "--image", img, "--plan", "nimbus:31744:8"], { encoding: "utf8" });
  assert.equal(r.status, 2);
  assert.match(r.stderr, /bad plan entry 'nimbus:31744:8'/);
  const noPlan = spawnSync("bash", [ctl, "--image", img], { encoding: "utf8" });
  assert.equal(noPlan.status, 2);
  assert.match(noPlan.stderr, /usage: burn-host\.sh/);
});

/** A finished run's saved files, as burn-host.sh writes them, for `--summarize`. */
function savedRun(ramps: { fill: string; status: string; stats?: string; perf?: string; abort?: string }[], n = 2) {
  const run = tmpDir("fh-burn-run-");
  writeFileSync(join(run, "n"), `${n}\n`);
  writeFileSync(join(run, "verdicts"), ramps.map((r) => `${r.fill}|${r.status}|detail`).join("\n") + "\n");
  for (const r of ramps) {
    const d = join(run, `fill-${r.fill}`);
    mkdirSync(d, { recursive: true });
    if (r.stats) writeFileSync(join(d, "stats"), `${r.stats}\n`);
    if (r.perf) writeFileSync(join(d, "perf"), r.perf);
    if (r.abort) writeFileSync(join(d, ".abort"), `${r.abort}\n`);
  }
  const ctl = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "burner", "burn-host.sh");
  const r = spawnSync("bash", [ctl, "--summarize", run], { encoding: "utf8" });
  return { out: r.stdout + r.stderr, status: r.status };
}

test("bottom line: PASS with memory OK and disk at or over the floor; EPS is only the drop from the first step", () => {
  const r = savedRun([{ fill: "max", status: "OK", stats: "9000 0.00 0", perf: "1 cumulus 350 400 380\n2 cumulus 20 190 185\n2 cumulus 300 200 180\n" }]);
  assert.equal(r.status, 0, r.out);
  assert.match(r.out, /verdict for .*: PASS ════/);
  assert.match(r.out, /memory, full fill, 2 VMs: OK — lowest free 9000 MB\n/);
  assert.match(r.out, /cpu: 350 EPS per VM with 1 running, 20 with 2 \(-94%\)\n/);
  assert.match(r.out, /disk: 400 MB\/s per VM with 1 running, 190 with 2 \(-52%\)\n/);
  assert.match(r.out, /disk while memory filled: 380 MB\/s per VM with 1 running, 180 with 2 \(-53%\)\n/);
  assert.doesNotMatch(r.out, /floor|do:/);
});

test("bottom line: disk while memory filled under the floor is a condition: burn again, swap if it repeats, Flux decides (pve31, 12-10)", () => {
  const low = savedRun([{ fill: "max", status: "WARN", stats: "59 12.08 1031", perf: "1 cumulus 334.93 249 143\n" }], 1);
  assert.match(low.out, /verdict for .*: PASS WITH CONDITIONS ════/);
  assert.match(low.out, /disk: 249 MB\/s per VM with 1 running\n/);
  assert.match(low.out, /disk while memory filled: 143 MB\/s per VM with 1 running — under the cumulus floor 180\n/);
  assert.match(low.out, /do: burn again — one low disk reading can be a passing slowdown/);
  assert.match(low.out, /\n {6}if it repeats: host swap is slowing the node disk \(Step 0\.6 step 3/);
  assert.match(low.out, /\n {6}Flux's own benchmark is the real test: build, and watch each node's first benchmarks closely\n/);
  assert.doesNotMatch(low.out, /do not build|SATA link|do: build/);

  const ok = savedRun([{ fill: "max", status: "WARN", stats: "109 11.55 1041", perf: "1 cumulus 335 268 258\n" }], 1);
  assert.match(ok.out, /verdict for .*: PASS WITH CONDITIONS ════/);
  assert.match(ok.out, /do: build, and watch each node's first Flux benchmarks closely/);
  assert.doesNotMatch(ok.out, /floor|burn again/);
});

test("bottom line: plain disk under the floor with memory OK is a condition naming the SATA link; a middle step's low is named", () => {
  const r = savedRun([{ fill: "max", status: "OK", stats: "4000 0.00 0", perf: "1 cumulus 330 250 240\n2 cumulus 320 150 200\n3 cumulus 310 190 185\n" }], 3);
  assert.match(r.out, /verdict for .*: PASS WITH CONDITIONS ════/);
  assert.match(r.out, /disk: 250 MB\/s per VM with 1 running, 190 with 3 \(-24%\) — under the cumulus floor 180 \(lowest 150 with 2 running\)\n/);
  assert.match(r.out, /disk while memory filled: 240 MB\/s per VM with 1 running, 185 with 3 \(-23%\)\n/);
  assert.match(r.out, /do: burn again/);
  assert.match(r.out, /if it repeats: the node disk or its SATA link/);
  assert.doesNotMatch(r.out, /host swap/);
});

test("bottom line: stratus's floor is 400; a memory FAIL stays FAIL and also names the slow disk", () => {
  const st = savedRun([{ fill: "max", status: "OK", stats: "20000 0.00 0", perf: "1 stratus 1600 350 420\n" }], 1);
  assert.match(st.out, /verdict for .*: PASS WITH CONDITIONS ════/);
  assert.match(st.out, /disk: 350 MB\/s per VM with 1 running — under the stratus floor 400\n/);

  const both = savedRun([
    { fill: "max", status: "FAIL", abort: "host stalled 9 s" },
    { fill: "90", status: "WARN", stats: "800 4.00 900", perf: "1 nimbus 700 300 120\n" },
  ], 1);
  assert.match(both.out, /verdict for .*: FAIL ════/);
  assert.match(both.out, /disk while memory filled \(90% fill\): 120 MB\/s per VM with 1 running — under the nimbus floor 180/);
  assert.match(both.out, /do: do not build yet — add the Step 0.6 fixes host-check lists, then burn again\n {6}a disk reading was under the floor too; if it stays low after the fixes: host swap/);
  assert.doesNotMatch(both.out, /burn again — one low/);
});

test("bottom line: a WARN is PASS WITH CONDITIONS naming each marginal reading, and says watch the benchmarks", () => {
  const r = savedRun([
    { fill: "max", status: "WARN", stats: "185 5.61 1897", perf: "1 cumulus 351.35 231 218\n2 cumulus 292.21 201 197\n2 cumulus 292.78 205 195\n" },
  ]);
  assert.match(r.out, /verdict for .*: PASS WITH CONDITIONS ════/);
  assert.match(r.out, /memory, full fill, 2 VMs: WARN — lowest free 185 MB \(under 1 GB\), 1897 MB swapped out, memory pressure 5\.61% \(over 5%\)/);
  assert.match(r.out, /disk while memory filled: 218 MB\/s per VM with 1 running, 195 with 2 \(-11%\)/);
  assert.match(r.out, /do: build, and watch each node's first Flux benchmarks closely/);
  assert.doesNotMatch(r.out, /condition:|zram|limit|one node at a time|floor/);
});

test("bottom line: mixed tiers get a line each, first vs last step (a 4-at-a-time ramp starts at 4)", () => {
  const r = savedRun([{ fill: "max", status: "OK", stats: "3000 1.00 0",
    perf: "4 cumulus 350 300 200\n4 nimbus 700 300 200\n16 cumulus 250 170 90\n16 nimbus 630 200 80\n" }], 16);
  assert.match(r.out, /cpu cumulus: 350 EPS per VM with 4 running, 250 with 16 \(-29%\)/);
  assert.match(r.out, /cpu nimbus: 700 EPS per VM with 4 running, 630 with 16 \(-10%\)/);
});

test("bottom line: an all-memory FAIL is FAIL even when 90% passes; FAIL at 90% too says take a slot off", () => {
  const edge = savedRun([
    { fill: "max", status: "FAIL", abort: "memory pressure full 40.2% (thrashing)" },
    { fill: "90", status: "WARN", stats: "5957 3.10 120", perf: "4 nimbus 650 200 190\n" },
  ], 4);
  assert.match(edge.out, /verdict for .*: FAIL ════/);
  assert.match(edge.out, /memory, full fill: FAIL — memory pressure full 40\.2% \(thrashing\)/);
  assert.match(edge.out, /memory, 90% fill, 4 VMs: WARN — lowest free 5957 MB, 120 MB swapped out\n/);
  assert.match(edge.out, /cpu \(90% fill\): 650 EPS per VM with 4 running\n/);
  assert.match(edge.out, /do: do not build yet/);
  assert.doesNotMatch(edge.out, /take a slot off|watch each node/);

  const both = savedRun([
    { fill: "max", status: "FAIL", abort: "host stalled 12 s" },
    { fill: "90", status: "FAIL", abort: "MemAvailable 150 MB with 200 MB swap free" },
  ]);
  assert.match(both.out, /90% fill FAILs too: take a slot off, or add RAM/);
});

test("ramp steps: 1 by 1 up to 8 VMs; above 8, up to 4 per step until the last 4", () => {
  const ctl = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "burner", "burn-host.sh");
  const steps = (n: number) => spawnSync("bash", [ctl, "--steps", String(n)], { encoding: "utf8" }).stdout.trim().split("\n").join(" ");
  assert.equal(steps(1), "1");
  assert.equal(steps(8), "1 2 3 4 5 6 7 8");
  assert.equal(steps(9), "4 5 6 7 8 9");
  assert.equal(steps(10), "4 6 7 8 9 10");
  assert.equal(steps(16), "4 8 12 13 14 15 16");
});

test("bottom line: a burn that could not run is NO VERDICT; a run without saved verdicts is refused", () => {
  const r = savedRun([{ fill: "max", status: "ERROR", abort: "could not start VM 9901 (cumulus on ss8)" }]);
  assert.match(r.out, /verdict for .*: NO VERDICT ════/);
  assert.match(r.out, /why: could not start VM 9901 \(cumulus on ss8\) — the burn could not run/);

  const ctl = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "burner", "burn-host.sh");
  const none = spawnSync("bash", [ctl, "--summarize", tmpDir("fh-burn-old-")], { encoding: "utf8" });
  assert.equal(none.status, 2);
  assert.match(none.stderr, /no verdicts file/);
});
