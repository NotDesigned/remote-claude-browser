// Polling for the smokes that wait on a value rather than on a page (pages have waitForFunction).

export const delay = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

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
  while (Date.now() < deadline) {
    try {
      const value = await read();
      if (value !== undefined) return value;
    } catch (error) {
      lastError = error;
    }
    await delay(pollMs);
  }
  const detail =
    lastError === undefined
      ? ""
      : `: ${lastError instanceof Error ? (lastError.stack ?? lastError.message) : String(lastError)}`;
  throw new Error(`Timed out waiting for ${description}${detail}`);
}
