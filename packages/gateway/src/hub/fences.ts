/**
 * The fences a page answered (input/acks.ts asks for them), and who waits for one. A fence marks
 * a place in the page's stream for the input relay; viewers never see it.
 */
import type { EditState } from "@mirror/protocol";

/**
 * A fence the page answered: everything it reported before the fence is in the hub's stream up
 * to `seq` of `epoch`.
 */
export interface FenceResult {
  n: number;
  epoch: number;
  seq: number;
  edit: EditState | null;
}

/** Fences answered before anyone waited for them, kept this many deep. */
const FENCE_MEMORY = 32;

export class FenceLog {
  private readonly listeners = new Set<(fence: FenceResult) => void>();
  /** Recent fences by number, oldest first. */
  private readonly fences = new Map<number, FenceResult>();
  private disposed = false;

  note(fence: FenceResult): void {
    this.fences.delete(fence.n);
    this.fences.set(fence.n, fence);
    if (this.fences.size > FENCE_MEMORY) this.fences.delete(this.fences.keys().next().value!);
    for (const listener of [...this.listeners]) listener(fence);
  }

  on(listener: (fence: FenceResult) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /**
   * Fence `n`, when the page answers it, even if it already did before anyone waited; "timeout"
   * after `timeoutMs`, or at once when the log is already disposed.
   */
  when(n: number, timeoutMs: number): Promise<FenceResult | "timeout"> {
    const known = this.fences.get(n);
    if (known !== undefined) return Promise.resolve(known);
    if (this.disposed) return Promise.resolve("timeout");
    return new Promise((resolve) => {
      const stop = this.on((fence) => {
        if (fence.n !== n) return;
        clearTimeout(timer);
        stop();
        resolve(fence);
      });
      const timer = setTimeout(() => {
        stop();
        resolve("timeout");
      }, timeoutMs);
      timer.unref();
    });
  }

  dispose(): void {
    this.disposed = true;
  }
}
