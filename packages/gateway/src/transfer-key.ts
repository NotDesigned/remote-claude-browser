/** A new key for an upload or download link, unlike any in `taken` and safe as a path component. */
export function uniqueKey(createKey: () => string, taken: { has(key: string): boolean }): string {
  for (let attempt = 0; attempt < 16; attempt += 1) {
    const key = createKey();
    if (/^[A-Za-z0-9_-]+$/.test(key) && !taken.has(key)) return key;
  }
  throw new Error("could not mint a unique transfer key");
}
