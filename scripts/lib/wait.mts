// Polling for the smokes that wait on a value rather than on a page (pages have waitForFunction),
// and the timer that ends a smoke which hangs.
import { basename } from "node:path";

export const delay = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** What waitFor is waiting for right now, for the watchdog. */
const awaited = new Set<string>();

/**
 * Ends the process with timeout(1)'s exit code after ms, saying which smoke hung and what it was
 * waiting for. clearTimeout() the result once the smoke is done.
 */
export function watchdog(ms: number): NodeJS.Timeout {
  return setTimeout(() => {
    const waits = [...awaited].join("; ") || "nothing it had named";
    console.error(`${basename(process.argv[1]!)} hung: stopped after ${ms / 1000} s.`);
    console.error(`It was waiting for: ${waits}`);
    process.exit(124);
  }, ms);
}

/**
 * Calls read() every pollMs until it returns something other than undefined, and returns that.
 * A read that throws is tried again; after timeoutMs the error names what was awaited and the
 * last error read threw.
 */
export async function waitFor<T>(
  description: string,
  read: () => T | undefined | Promise<T | undefined>,
  { timeoutMs, pollMs }: { timeoutMs: number; pollMs: number },
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  let lastError: unknown;
  awaited.add(description);
  try {
    while (Date.now() < deadline) {
      try {
        const value = await read();
        if (value !== undefined) return value;
      } catch (error) {
        lastError = error;
      }
      await delay(pollMs);
    }
  } finally {
    awaited.delete(description);
  }
  const detail =
    lastError === undefined
      ? ""
      : `: ${lastError instanceof Error ? (lastError.stack ?? lastError.message) : String(lastError)}`;
  throw new Error(`Timed out waiting for ${description}${detail}`);
}
