// The live-tree options of the in-process smokes' TabHubs, taken from the gateway's own
// configuration (packages/gateway/src/hub/live-tree/config.ts) instead of copies of its numbers.
import {
  liveTreeConfig,
  type LiveTreeConfig,
} from "../../packages/gateway/src/hub/live-tree/config";
import { TreeBudget } from "../../packages/gateway/src/hub/live-tree/budget";
import type { LiveTreeOptions } from "../../packages/gateway/src/hub/tabhub";

const MiB = 1024 * 1024;

/** A configuration's TabHub limits, with a fixed budget of their own (not the host's total). */
export function treeOptions(config: LiveTreeConfig, budgetBytes: number): LiveTreeOptions {
  const { ringEvents, ringBytes, maxNodes, maxBytes, maxSidecar, verify } = config;
  return {
    ringEvents,
    ringBytes,
    maxNodes,
    maxBytes,
    maxSidecar,
    verify,
    budget: new TreeBudget(budgetBytes),
  };
}

/**
 * MIRROR_LIVE_TREE and its limits read as the gateway reads them (a malformed value throws, as
 * the gateway refuses to start), or false when it is off. The budget stays 256 MiB whatever the
 * host's memory, so runs do not depend on the machine.
 */
export function smokeLiveTree(
  budgetBytes = 256 * MiB,
  env: Record<string, string | undefined> = process.env,
): LiveTreeOptions | false {
  const config = liveTreeConfig(env);
  return config.enabled ? treeOptions(config, budgetBytes) : false;
}
