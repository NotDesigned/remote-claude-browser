/**
 * Chunked emission to the gateway.
 *
 * In production the agent hands this the private bridge's handle (main-world-bridge.ts): messages
 * wait in the queue until the gateway's isolated bridge signals ready, and go out the moment it
 * does. Without a handle (the standalone bundle that fixtures and smokes run), the binding is a
 * function on window, possibly a late one, and the queue polls for it.
 *
 * A binding that never comes must not keep every event of a busy page. The queue keeps its first
 * message and drops the oldest after it: the numbers missing between them tell the gateway that
 * messages were lost (AgentLink), and it asks the page for a new snapshot.
 */
import { BINDING_NAME, encodeChunks, type AgentMsg } from "@mirror/protocol";

/** Taken when the bundle starts: every outgoing message passes through it. */
const nativeStringify = JSON.stringify;
const everyArray = Array.prototype as { toJSON?: unknown };
/** Prototype.js 1.6 has arrays write themselves out, as a string: for a message they do not. */
const stringify = (message: unknown): string => {
  const { toJSON } = everyArray;
  if (toJSON === undefined) return nativeStringify(message);
  everyArray.toJSON = undefined;
  try {
    return nativeStringify(message);
  } finally {
    everyArray.toJSON = toJSON;
  }
};

export interface Emitter {
  /** The document epoch every message of this emitter belongs to. */
  readonly docId: number;
  emit(msg: AgentMsg): void;
  /**
   * Holds back every message from now on. What it returns lets them go, in their order, after those
   * that `first` sends.
   */
  hold(): (first: () => void) => void;
  /** Private agent-binding lane; converted to the frozen `clip` Down shape inside AgentLink. */
  emitClipboard(text: string): void;
  /** Private agent-binding lane for voice, carried like the clipboard. */
  emitVoice(message: object): void;
  /** Private agent-binding lane for website notifications (see notifications.ts). */
  emitNotify(message: object): void;
}

/** What waits for the binding at most, in messages and in UTF-16 units of their chunks. */
export const MAX_QUEUED_MESSAGES = 2_000;
export const MAX_QUEUED_CHARS = 32 * 1024 * 1024;

export type BindingFn = (payload: string) => void;

export interface RuntimeBindingHandle {
  get(): BindingFn | undefined;
  /** Calls `listener` each time the binding becomes ready, after get() starts returning it. */
  onReady?(listener: () => void): void;
}

export function createEmitter(
  docId: number,
  bindingHandle?: RuntimeBindingHandle,
  bindingName = BINDING_NAME,
): Emitter {
  let msgId = 0;
  /** Each waiting message's chunks, oldest first; null while the binding takes them directly. */
  let queue: string[][] | null = null;
  let queuedChars = 0;
  const size = (chunks: readonly string[]) =>
    chunks.reduce((total, chunk) => total + chunk.length, 0);

  const binding = (): BindingFn | null => {
    if (bindingHandle !== undefined) return bindingHandle.get() ?? null;
    const scope = window as unknown as Record<string, unknown>;
    const fn = scope[bindingName];
    if (typeof fn !== "function") return null;
    const descriptor = Object.getOwnPropertyDescriptor(scope, bindingName);
    if (descriptor?.enumerable === true) {
      try {
        Object.defineProperty(scope, bindingName, { ...descriptor, enumerable: false });
      } catch {
        // Gateway acquisition repeats the same best-effort descriptor normalization.
      }
    }
    return fn as BindingFn;
  };

  let timer: ReturnType<typeof setInterval> | undefined;
  /** Sends what waited, oldest first, and stops polling. Doing it again sends nothing more. */
  const flush = (fn: BindingFn): void => {
    if (timer !== undefined) clearInterval(timer);
    timer = undefined;
    if (queue === null) return;
    const pending = queue;
    queue = null;
    queuedChars = 0;
    for (const chunks of pending) for (const chunk of chunks) fn(chunk);
  };
  const flushIfBound = (): void => {
    const fn = binding();
    if (fn !== null) flush(fn);
  };
  // The bridge says when the binding is there, which may be many times: what waited goes out then.
  bindingHandle?.onReady?.(flushIfBound);
  /** Nothing tells a binding on window (or a handle without onReady) is there: look now and then. */
  const pollUntilBound = () => {
    timer = setInterval(flushIfBound, 200);
  };

  /** What is held back, oldest first; null while nothing is. */
  let held: unknown[] | null = null;
  const send = (msg: unknown): void => {
    if (held !== null) {
      held.push(msg);
      return;
    }
    const chunks = encodeChunks(docId, msgId++, stringify(msg));
    const fn = binding();
    if (fn !== null && queue === null) {
      for (const chunk of chunks) fn(chunk);
      return;
    }
    if (queue === null) {
      queue = [];
      if (bindingHandle?.onReady === undefined) pollUntilBound();
    }
    queue.push(chunks);
    queuedChars += size(chunks);
    // The first message stays, so that the gap after it shows; the newest stays, as the latest.
    while (
      queue.length > 2 &&
      (queue.length > MAX_QUEUED_MESSAGES || queuedChars > MAX_QUEUED_CHARS)
    ) {
      const [dropped] = queue.splice(1, 1);
      queuedChars -= size(dropped!);
    }
  };

  return {
    docId,
    emit(msg: AgentMsg): void {
      send(msg);
    },
    hold() {
      const mine: unknown[] = (held = []);
      return (first) => {
        held = null;
        first();
        for (const msg of mine) send(msg);
      };
    },
    emitClipboard(text: string): void {
      // AgentMsg is frozen, so this private binding message deliberately remains local to the
      // agent/browser bridge instead of widening the shared protocol package.
      send({ kind: "clip", docId, text });
    },
    emitVoice(message) {
      send({ kind: "voice", docId, ...message });
    },
    emitNotify(message) {
      send({ kind: "notify", docId, ...message });
    },
  };
}
