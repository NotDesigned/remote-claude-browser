/**
 * Exit checks start a probe egress (a proxy process) per request. These bound how many run at
 * once, per user and in all, so that repeated clicks or scripted requests cannot start them
 * without limit.
 */
import { randomBytes } from "node:crypto";
import { ProxyCatalogError } from "./catalog";
import type { MihomoProxy } from "./mihomo";
import type { createRuntimeClient } from "./runtime-client";
import type { ExitHealth } from "@mirror/protocol";

export const MAX_EXIT_CHECKS_PER_USER = 2;
export const MAX_EXIT_CHECKS = 8;

export type ExitCheckLimiter = ReturnType<typeof createExitCheckLimiter>;

export function createExitCheckLimiter(limits: { perUser?: number; total?: number } = {}) {
  const perUser = limits.perUser ?? MAX_EXIT_CHECKS_PER_USER;
  const total = limits.total ?? MAX_EXIT_CHECKS;
  const running = new Map<string, number>();
  let all = 0;
  return {
    /** Runs one check for the user, or refuses with 429 when too many are already running. */
    async run<T>(userId: string, check: () => Promise<T>): Promise<T> {
      const mine = running.get(userId) ?? 0;
      if (mine >= perUser || all >= total)
        throw new ProxyCatalogError(
          429,
          "EXIT_CHECK_BUSY",
          "出口检查进行中，请等当前检查完成后再试",
        );
      running.set(userId, mine + 1);
      all++;
      try {
        return await check();
      } finally {
        all--;
        const left = (running.get(userId) ?? 1) - 1;
        if (left > 0) running.set(userId, left);
        else running.delete(userId);
      }
    },
    /** Checks running now (tests). */
    get running() {
      return all;
    },
  };
}

/** How many (user, node) zones the exit checker remembers; the least recently found go first. */
export const MAX_CHECKED_ZONES = 1000;
const CHECK_FAILED = "出口检测失败，请检查节点后重试";

/**
 * Checks a node's exit through a throwaway probe egress and remembers the zone each user's latest
 * check of each node found, so a profile created on that node can start sooner.
 */
export function createExitChecker(options: {
  runtime: Pick<
    ReturnType<typeof createRuntimeClient>,
    "startEgress" | "checkEgress" | "stopEgress"
  >;
  limiter: ExitCheckLimiter;
}) {
  const checkedZones = new Map<string, { timeZone: string; checkedAt: number }>();
  return {
    /**
     * The caller looks the node up first, so a node the user may not use is refused before any
     * probe starts. The probe always stops again, and any failure gets the same answer, which
     * never carries the node's settings.
     */
    check(userId: string, nodeId: string, node: MihomoProxy): Promise<ExitHealth> {
      return options.limiter.run(userId, async () => {
        const probeId = `probe-${randomBytes(16).toString("hex")}`;
        try {
          try {
            await options.runtime.startEgress(probeId, node);
            const health = await options.runtime.checkEgress(probeId);
            if (health.status === "healthy" && health.timeZone) {
              const key = `${userId}/${nodeId}`;
              checkedZones.delete(key);
              checkedZones.set(key, {
                timeZone: health.timeZone,
                checkedAt: health.checkedAt ?? Date.now(),
              });
              if (checkedZones.size > MAX_CHECKED_ZONES)
                checkedZones.delete(checkedZones.keys().next().value!);
            }
            return health;
          } finally {
            await options.runtime.stopEgress(probeId);
          }
        } catch {
          return { status: "error", checkedAt: Date.now(), error: CHECK_FAILED };
        }
      });
    },
    /** The zone the user's latest healthy check of the node found, if it is still remembered. */
    checkedZone: (userId: string, nodeId: string) => checkedZones.get(`${userId}/${nodeId}`),
  };
}
