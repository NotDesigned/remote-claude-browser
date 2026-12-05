/**
 * Keeps Claude's stylesheets on this device. They make up most of what a page load transfers, rarely
 * change, and are known by content hash, so a device that has them need not receive them again.
 * Losing them costs nothing but that, so every failure here just means starting without them.
 */
const DATABASE = "mirror-sheets";
const STORE = "sheets";
const READ_TIMEOUT_MS = 300;
/**
 * WebKit sometimes never answers an open (the first after launch or resume). Every write waits on
 * the one shared open, so past this it counts as failed and the next use asks again.
 */
const OPEN_TIMEOUT_MS = 3_000;

/**
 * The page's one connection, opened on first use and shared by every read and write. Null when
 * there is none yet, or the last one failed, closed or never answered: the next use opens a new one.
 */
let connection: Promise<IDBDatabase> | null = null;

const drop = (opening: Promise<IDBDatabase>) => {
  if (connection === opening) connection = null;
};

function openDatabase(onGone: () => void): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(DATABASE, 1);
    let abandoned = false;
    const timer = setTimeout(() => {
      abandoned = true;
      reject(new Error("IndexedDB did not answer the open"));
    }, OPEN_TIMEOUT_MS);
    request.onupgradeneeded = () => request.result.createObjectStore(STORE);
    request.onsuccess = () => {
      clearTimeout(timer);
      const db = request.result;
      // Answered only after it was given up on: later uses open a connection of their own.
      if (abandoned) {
        db.close();
        return;
      }
      // Another tab wants a newer version, or the browser closed the connection (site data
      // cleared): let go of it, and reopen on the next use.
      db.onversionchange = () => {
        onGone();
        db.close();
      };
      db.onclose = onGone;
      resolve(db);
    };
    request.onerror = () => {
      clearTimeout(timer);
      reject(request.error);
    };
  });
}

/** Null when this environment has no IndexedDB. */
const database = (): Promise<IDBDatabase> | null => {
  if (connection !== null) return connection;
  try {
    if (typeof indexedDB === "undefined") return null;
    const opening: Promise<IDBDatabase> = openDatabase(() => drop(opening));
    connection = opening;
    opening.catch(() => drop(opening));
    return opening;
  } catch {
    return null;
  }
};

function withStore<T>(
  mode: IDBTransactionMode,
  use: (store: IDBObjectStore) => T | PromiseLike<T>,
): Promise<T> | null {
  const opening = database();
  if (opening === null) return null;
  return opening.then((db) => {
    let store: IDBObjectStore;
    try {
      store = db.transaction(STORE, mode).objectStore(STORE);
    } catch (error) {
      // A connection closed without a close event (Safari after the page was in the background)
      // throws here: reopen next time rather than never storing again.
      drop(opening);
      throw error;
    }
    return use(store);
  });
}

/** Null when this environment has no storage, so that callers need not wait for anything. */
export function loadStoredSheets(): Promise<[hash: string, text: string][]> | null {
  const reading = withStore(
    "readonly",
    (store) =>
      new Promise<[string, string][]>((resolve, reject) => {
        const keys = store.getAllKeys();
        const values = store.getAll();
        values.onsuccess = () =>
          resolve(keys.result.map((key, index) => [String(key), String(values.result[index])]));
        values.onerror = () => reject(values.error);
      }),
  );
  if (reading === null) return null;
  // A slow disk must not hold up the page: the gateway simply sends what was not offered.
  const timeout = new Promise<[string, string][]>((resolve) =>
    setTimeout(() => resolve([]), READ_TIMEOUT_MS),
  );
  return Promise.race([reading, timeout]).catch(() => []);
}

const write = (change: (store: IDBObjectStore) => void): void => {
  void withStore("readwrite", change)?.catch(() => undefined);
};

export function storeSheet(hash: string, text: string): void {
  write((store) => store.put(text, hash));
}

export function forgetSheet(hash: string): void {
  write((store) => store.delete(hash));
}

export function forgetAllSheets(): void {
  write((store) => store.clear());
}
