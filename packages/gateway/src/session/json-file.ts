/**
 * The file behind a store that rewrites its whole state as JSON: atomically (a temporary file,
 * then rename), readable by the gateway's user only, one write at a time in call order. A failed
 * write does not stop the next one, while its own caller still sees the failure.
 */
import { mkdir, rename, writeFile } from "node:fs/promises";
import { dirname } from "node:path";

/**
 * Returns `write(data)`: queues a write of `data()` to `file`, read when the write starts so it
 * saves the state as it is by then. Without a file, writes do nothing.
 */
export function jsonFileWriter(file?: string): (data: () => unknown) => Promise<void> {
  let tail = Promise.resolve();
  return (data) => {
    tail = tail
      .catch(() => undefined)
      .then(async () => {
        if (!file) return;
        await mkdir(dirname(file), { recursive: true, mode: 0o700 });
        const temporary = file + ".next";
        await writeFile(temporary, JSON.stringify(data()), { mode: 0o600 });
        await rename(temporary, file);
      });
    return tail;
  };
}

/**
 * Sets fields of a record and saves them. When saving fails the record is as it was, so memory
 * never claims more than the file holds and the same change can be made again.
 */
export async function saveFields<T extends object>(
  record: T,
  changes: Partial<T>,
  persist: () => Promise<void>,
): Promise<void> {
  const previous = Object.fromEntries(
    Object.keys(changes).map((key) => [key, record[key as keyof T]]),
  ) as Partial<T>;
  Object.assign(record, changes);
  try {
    await persist();
  } catch (error) {
    Object.assign(record, previous);
    throw error;
  }
}
