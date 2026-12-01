import { test } from "node:test";
import assert from "node:assert/strict";
import type { Job } from "@moltentech/protocol";
import { toListing } from "./existing-vm";
import { twinKey, twinVmFence } from "./twin-vm";

function job(action: Job["action"], vmName = "mt-183-c3"): Job {
  return {
    schemaVersion: 1,
    jobId: "job-1",
    providerSlug: "moltentech",
    action,
    leaseExpiresAt: new Date(Date.now() + 60_000).toISOString(),
    slot: { vmName, nodeName: "pve31" },
  } as unknown as Job;
}

test("twinKey drops the prefix, and only for slot-shaped names", () => {
  assert.equal(twinKey("mt-183-c3"), "183-c3");
  assert.equal(twinKey("mt2-183-c3"), "183-c3");
  assert.equal(twinKey("mt1-187-c12"), "187-c12");
  assert.equal(twinKey("ms-186-n6"), "186-n6");
  assert.equal(twinKey("flux-node-1"), null);
  assert.equal(twinKey("mt-183"), null);
  assert.equal(twinKey(""), null);
});

test("a twin from the other stack refuses every build, permanently", () => {
  const listing = toListing([{ vmid: 101, name: "mt2-183-c3" }]);
  for (const a of ["provision", "reprovision", "move"] as const) {
    const r = twinVmFence(job(a), listing);
    assert.equal(r?.failureClass, "permanent", a);
    assert.match(r!.message, /VM 101 mt2-183-c3 is its twin/);
  }
});

test("the slot's own VM is not a twin (reprovision)", () => {
  assert.equal(twinVmFence(job("reprovision"), toListing([{ vmid: 101, name: "mt-183-c3" }])), null);
});

test("unrelated VMs on the host don't block", () => {
  const listing = toListing([
    { vmid: 101, name: "mt2-183-n6" },
    { vmid: 102, name: "mt-183-c33" },
    { vmid: 103, name: "flux-node-1" },
  ]);
  assert.equal(twinVmFence(job("provision"), listing), null);
});

test("an unreadable listing refuses transient: never guess 'no twin'", () => {
  assert.equal(twinVmFence(job("provision"), null)?.failureClass, "transient");
});

test("deletes, renames and odd slot names are not fenced", () => {
  const listing = toListing([{ vmid: 101, name: "mt2-183-c3" }]);
  assert.equal(twinVmFence(job("delete"), listing), null);
  assert.equal(twinVmFence(job("rename"), listing), null);
  assert.equal(twinVmFence(job("provision", "flux-node-1"), listing), null);
  assert.equal(twinVmFence(job("provision", "flux-node-1"), null), null);
});
