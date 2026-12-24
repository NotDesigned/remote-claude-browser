/**
 * Asking a tab's page for a fresh snapshot: one request at a time, with a deadline, and with
 * bounded backoff when the page does not deliver one. Reasons that come up meanwhile wait for the
 * next request.
 */
import type { SnapshotReason } from "@mirror/protocol";
import type { PageSnapshotCause } from "./live-tree/metrics";

export type NeedSnapshotListener = (reason: SnapshotReason) => unknown;

export interface SnapshotRequestLimits {
  timeoutMs: number;
  /** The first retry's delay; it doubles up to retryMaxMs. */
  retryMs: number;
  retryMaxMs: number;
}

/** What the snapshot that has just arrived settled. */
export interface SettledRequest {
  /** Null when nobody had asked: the page sent it by itself. */
  asked: { cause: PageSnapshotCause; ms: number } | null;
  reason: SnapshotReason | null;
  /** Came up while the page was being asked, for another reason. */
  queued: SnapshotReason | null;
}

interface Asked {
  is: "asked";
  cause: PageSnapshotCause;
  at: number;
  timer: NodeJS.Timeout;
}

type Phase = { is: "idle" } | Asked | { is: "retrying"; timer: NodeJS.Timeout };

const PRIORITY: Record<SnapshotReason, number> = { resync: 1, viewport: 2, nav: 3 };

export class SnapshotRequests {
  private phase: Phase = { is: "idle" };
  /** The strongest reason not yet settled: a viewport request that failed is not asked again. */
  private reason: SnapshotReason | null = null;
  private queued: SnapshotReason | null = null;
  private retryDelayMs: number;
  private readonly listeners = new Set<NeedSnapshotListener>();
  private disposed = false;

  constructor(
    private readonly limits: SnapshotRequestLimits,
    private readonly now: () => number,
  ) {
    this.retryDelayMs = limits.retryMs;
  }

  /** The page was asked and has not delivered yet. */
  get open(): boolean {
    return this.phase.is === "asked";
  }

  onAsk(listener: NeedSnapshotListener): void {
    this.listeners.add(listener);
  }

  owes(reason: SnapshotReason): boolean {
    return this.reason === reason || this.queued === reason;
  }

  /**
   * A new document's recorder begins with a snapshot by itself: only one that does not come is asked
   * for. Asked at once, a page that had just sent it took and sent a second, and every viewer built
   * the page twice.
   */
  expect(reason: SnapshotReason, cause: PageSnapshotCause): void {
    this.begin(reason, cause);
  }

  ask(reason: SnapshotReason, cause: PageSnapshotCause): void {
    const phase = this.begin(reason, cause);
    if (phase === null) return;
    for (const listener of this.listeners) {
      try {
        Promise.resolve(listener(this.reason!)).catch(() => this.fail(phase));
      } catch {
        this.fail(phase);
      }
    }
  }

  /** Null while another request is open, whose turn this reason waits for. */
  private begin(reason: SnapshotReason, cause: PageSnapshotCause): Asked | null {
    if (this.disposed) return null;
    if (this.phase.is === "asked") {
      if (reason !== this.reason) this.queued = stronger(this.queued, reason);
      return null;
    }
    // A fresh request supersedes a waiting retry. Its backoff stays until a snapshot arrives or a
    // new document starts the recovery over.
    this.toIdle();
    this.reason = stronger(this.reason, reason);
    const phase: Asked = {
      is: "asked",
      cause,
      at: this.now(),
      timer: setTimeout(() => this.fail(phase), this.limits.timeoutMs),
    };
    phase.timer.unref();
    this.phase = phase;
    return phase;
  }

  /** As `ask`, but an open request is given this cause instead of a second one. */
  askBecause(reason: SnapshotReason, cause: PageSnapshotCause): void {
    if (this.phase.is === "asked") this.phase.cause = cause;
    else this.ask(reason, cause);
  }

  /** A snapshot has arrived: nothing is asked for any more. */
  settle(): SettledRequest {
    const { phase, reason, queued } = this;
    this.reset();
    return {
      asked: phase.is === "asked" ? { cause: phase.cause, ms: this.now() - phase.at } : null,
      reason,
      queued,
    };
  }

  /** The document is gone, and every reason with it. */
  reset(): void {
    this.toIdle();
    this.reason = null;
    this.queued = null;
    this.retryDelayMs = this.limits.retryMs;
  }

  cancelRetry(): void {
    if (this.phase.is === "retrying") this.toIdle();
  }

  dispose(): void {
    this.disposed = true;
    this.toIdle();
    this.listeners.clear();
  }

  private toIdle(): void {
    if (this.phase.is !== "idle") clearTimeout(this.phase.timer);
    this.phase = { is: "idle" };
  }

  private fail(asked: Asked): void {
    if (this.phase !== asked) return;
    this.toIdle();
    const { reason } = this;
    // The viewport agreement asks again by itself (hub/viewport.ts).
    if (reason === null || reason === "viewport") return;
    const timer = setTimeout(() => {
      this.toIdle();
      this.ask(reason, asked.cause);
    }, this.retryDelayMs);
    timer.unref();
    this.phase = { is: "retrying", timer };
    this.retryDelayMs = Math.min(this.retryDelayMs * 2, this.limits.retryMaxMs);
  }
}

function stronger(current: SnapshotReason | null, candidate: SnapshotReason): SnapshotReason {
  return current === null || PRIORITY[candidate] > PRIORITY[current] ? candidate : current;
}
