import type { FailureClass, Job } from "@moltentech/protocol";
import type { VmListing } from "./existing-vm";

/**
 * The twin fence: one host, two stacks (prod + staging), one slot address.
 *
 * An operator can list the same slot on two hubs under different prefixes — `mt-183-c3` on prod,
 * `mt2-183-c3` on staging — and park it on one side. The two databases cannot see each other, so
 * parking is the only lock. If both sides end up unparked, both agents would build a VM on the
 * same ip:port and LAN IP: a Flux collision made by us.
 *
 * So before building, the agent looks at the host: a VM whose name has the same twin key (the
 * slot name minus its prefix) under a DIFFERENT name belongs to the other stack, and the build is
 * refused. A VM with the slot's own name is this slot's own VM (a reprovision) and is not a twin.
 */

/** `mt2-183-c3` → `183-c3`. `null` when the name is not `<prefix>-<octet>-<tier letter(s)><n>`. */
export function twinKey(vmName: string): string | null {
  const m = /^[a-z][a-z0-9]*-(\d{1,3}-[a-z]+\d+)$/.exec(vmName);
  return m ? m[1]! : null;
}

export type Refusal = { ok: false; message: string; failureClass: FailureClass };

const BUILDING_ACTIONS = new Set<Job["action"]>(["provision", "reprovision", "move"]);

/** Does this job need the twin fence? Only builds, and only on a slot name that has a twin key. */
export function needsTwinFence(job: Job): boolean {
  return BUILDING_ACTIONS.has(job.action) && twinKey(job.slot.vmName) !== null;
}

/**
 * May this job build on its slot? `null` = yes; otherwise the refusal to report.
 *
 * An unreadable listing refuses as `transient`: presence is unknown, and guessing "no twin" is the
 * one mistake that builds a second VM on the address. A twin refuses as `permanent`: retrying
 * cannot help until a person ends the node on the other stack and its teardown finishes.
 */
export function twinVmFence(job: Job, listing: VmListing): Refusal | null {
  if (!needsTwinFence(job)) return null;
  const own = job.slot.vmName;
  const key = twinKey(own)!;
  if (listing === null) {
    return {
      ok: false,
      message: `slot ${own}: the host listing failed, so a twin VM from another stack can't be ruled out; not building`,
      failureClass: "transient",
    };
  }
  for (const [vmid, name] of listing) {
    if (name !== own && twinKey(name) === key) {
      return {
        ok: false,
        message:
          `slot ${own}: VM ${vmid} ${name} is its twin from the other stack; ` +
          "end that node and wait for its teardown first",
        failureClass: "permanent",
      };
    }
  }
  return null;
}
