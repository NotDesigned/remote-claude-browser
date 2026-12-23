/**
 * The fences a page answered (input/acks.ts asks for them), and who waits for one. A fence marks
 * a place in the page's stream for the input relay; viewers never see it.
 */
import type { EditState } from "@mirror/protocol";

/**
 * A fence the page answered: everything it reported before the fence is in the hub's stream up
 * to `seq` of `epoch`. `text` is the submit guard's and never leaves the gateway.
 */
export interface FenceResult {
  n: number;
  epoch: number;
  seq: number;
  edit: EditState | null;
  text?: string;
}

/** Fences answered before anyone waited for them, kept this many deep. */
const FENCE_MEMORY = 32;
/**
 * Submit-guard texts not yet taken, kept this many deep: each is handed out once, by `when`, and
 * is never kept with the fence it came with.
 */
const FENCE_TEXT_MEMORY = 4;

export class FenceLog {
  private readonly listeners = new Set<(fence: FenceResult) => void>();
  /** Recent fences by number, oldest first. */
  private readonly fences = new Map<number, FenceResult>();
  private readonly texts = new Map<number, string>();
  private disposed = false;

  note(fence: Omit<FenceResult, "text">, text: unknown): void {
    keep(this.fences, fence.n, fence, FENCE_MEMORY);
    this.texts.delete(fence.n);
    if (typeof text === "string") keep(this.texts, fence.n, text, FENCE_TEXT_MEMORY);
    for (const listener of [...this.listeners]) listener(fence);
  }

  on(listener: (fence: FenceResult) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /**
   * Fence `n`, when the page answers it, even if it already did before anyone waited; "timeout"
   * after `timeoutMs`, or at once when the log is already disposed. A submit-guard fence's text
   * comes with it to the first caller only: none of it is kept.
   */
  when(n: number, timeoutMs: number): Promise<FenceResult | "timeout"> {
    const known = this.fences.get(n);
    if (known !== undefined) return Promise.resolve(this.withText(known));
    if (this.disposed) return Promise.resolve("timeout");
    return new Promise((resolve) => {
      const stop = this.on((fence) => {
        if (fence.n !== n) return;
        clearTimeout(timer);
        stop();
        resolve(this.withText(fence));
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
    this.texts.clear();
  }

  private withText(fence: FenceResult): FenceResult {
    const text = this.texts.get(fence.n);
    if (text === undefined) return fence;
    this.texts.delete(fence.n);
    return { ...fence, text };
  }
}

/** Puts an entry last, letting the oldest go past `limit`. */
function keep<T>(entries: Map<number, T>, key: number, value: T, limit: number): void {
  entries.delete(key);
  entries.set(key, value);
  if (entries.size > limit) entries.delete(entries.keys().next().value!);
}
