import { readFile } from "node:fs/promises";
import {
  isClientSlot,
  isViewport,
  type ClientSessionLabel,
  type ClientSlot,
  type Viewport,
} from "@mirror/protocol";
import { jsonFileWriter, saveFields } from "./json-file";
import { CodedError } from "../http-errors";

/** A session's tabs, as they were when last saved. */
export interface SavedWindows {
  urls: string[];
  /** Shown while all but the active one wait asleep to be opened. */
  titles: string[];
  /** Which of them was in front; -1 when it was none that is kept. */
  active: number;
  /** Open none of them, but the start page: the browser died soon after it had opened one. */
  unopened?: boolean;
}

export interface ClientRecord {
  /** Never given to another session, as an old page may still ask for this one. */
  sid: ClientSlot;
  /** What people know it by; free again once it ended. Up to 0.18 that was the number of the sid. */
  number?: number;
  owner: string;
  clientKey: string;
  createdAt: number;
  sleepingSince?: number;
  /** Opened from a phone, so it lives in the browser that asks for Claude's phone interface. */
  phone?: boolean;
  /** The account it uses, when not the installation's first one (FIRST_PROFILE in profiles.ts). */
  profile?: string;
  /** What opens again when it starts next on the same profile. */
  windows?: SavedWindows;
  /** The room its viewer last had for its pages, at which a new tab opens; saved now and then. */
  view?: Viewport;
}
export class ClientSessionError extends CodedError {}

/** Stable device ownership is separate from the workspace selected in a browser tab. */
export async function createClientSessions(options: { file?: string; now?: () => number } = {}) {
  const records = new Map<ClientSlot, ClientRecord>();
  const now = options.now ?? Date.now;
  if (options.file) {
    try {
      const parsed: unknown = JSON.parse(await readFile(options.file, "utf8"));
      if (!Array.isArray(parsed)) throw new Error("Invalid client session store");
      for (const record of parsed) {
        if (!isRecord(record) || records.has(record.sid))
          throw new Error("Invalid client session record");
        records.set(record.sid, record);
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
  }
  const write = jsonFileWriter(options.file);
  const persist = () => write(() => [...records.values()]);
  // At startup there are no running windows. Keep any sleep time the previous gateway recorded.
  const untracked = [...records.values()].filter((record) => record.sleepingSince === undefined);
  if (untracked.length > 0) {
    const startedAt = now();
    for (const record of untracked) record.sleepingSince = startedAt;
    await persist();
  }
  const owns = (owner: string | undefined, sid: string) =>
    !!owner && records.get(sid as ClientSlot)?.owner === owner;
  const describe = (record: ClientRecord): ClientSessionLabel => ({
    sid: record.sid,
    label: `独立会话 ${numberOf(record)}`,
  });
  let lastId = Math.max(0, ...[...records.keys()].map(idOf));
  const findExisting = (owner: string, clientKey: unknown, requested?: unknown) => {
    if (!owner || typeof clientKey !== "string" || !/^[A-Za-z0-9_-]{1,128}$/.test(clientKey))
      throw new ClientSessionError(400, "INVALID_CLIENT_KEY", "客户端标识无效，请刷新重试");
    if (requested !== undefined) {
      if (!isClientSlot(requested))
        throw new ClientSessionError(403, "CLIENT_FORBIDDEN", "这个独立会话不属于当前客户端");
      const hinted = records.get(requested);
      if (hinted && hinted.owner !== owner)
        throw new ClientSessionError(403, "CLIENT_FORBIDDEN", "这个独立会话不属于当前客户端");
      if (hinted) return hinted;
    }
    return [...records.values()].find((r) => r.owner === owner && r.clientKey === clientKey);
  };
  return {
    owns,
    all() {
      return [...records.values()];
    },
    get(sid: string) {
      return records.get(sid as ClientSlot);
    },
    owned(owner: string) {
      return [...records.values()].filter((r) => r.owner === owner).map(describe);
    },
    /** Rebind legacy device identities during user-account migration, retaining every session. */
    async migrateOwners(mapper: (owner: string) => string): Promise<void> {
      const changes = [...records.values()].map((record) => ({
        record,
        previous: record.owner,
        next: mapper(record.owner),
      }));
      if (changes.some(({ next }) => typeof next !== "string" || next.length === 0))
        throw new Error("Invalid migrated session owner");
      if (changes.every(({ previous, next }) => previous === next)) return;
      for (const { record, next } of changes) record.owner = next;
      try {
        await persist();
      } catch (error) {
        for (const { record, previous } of changes) record.owner = previous;
        throw error;
      }
    },
    describe,
    findExisting,
    async acquire(owner: string, clientKey: unknown, requested?: unknown, phone = false) {
      const current = findExisting(owner, clientKey, requested);
      if (current) return current;
      const taken = new Set([...records.values()].map(numberOf));
      let number = 1;
      while (taken.has(number)) number++;
      // By the clock, which nothing has to remember across a restart.
      const sid: ClientSlot = `client-${(lastId = Math.max(lastId + 1, now()))}`;
      const record: ClientRecord = {
        sid,
        number,
        owner,
        clientKey: clientKey as string,
        createdAt: now(),
        ...(phone ? { phone } : {}),
      };
      records.set(sid, record);
      try {
        await persist();
      } catch (error) {
        if (records.get(sid) === record) records.delete(sid);
        throw error;
      }
      return record;
    },
    /** The account a session uses. */
    profileOf(sid: string): string {
      return records.get(sid as ClientSlot)?.profile ?? "default";
    },
    /** Its pages do not come along: they are of the profile it leaves. */
    async setProfile(owner: string, sid: string, profile: string) {
      if (!owns(owner, sid))
        throw new ClientSessionError(403, "CLIENT_FORBIDDEN", "这个独立会话不属于当前客户端");
      if (!PROFILE_ID.test(profile))
        throw new ClientSessionError(404, "PROFILE_UNKNOWN", "没有这个账号");
      await saveFields(
        records.get(sid as ClientSlot)!,
        { profile: profile === "default" ? undefined : profile, windows: undefined },
        persist,
      );
    },
    async setSleeping(record: ClientRecord, sleeping: boolean) {
      if (sleeping === (record.sleepingSince !== undefined)) return;
      await saveFields(record, { sleepingSince: sleeping ? now() : undefined }, persist);
    },
    setWindows: (record: ClientRecord, windows: SavedWindows | undefined) =>
      saveFields(record, { windows }, persist),
    async release(owner: string, sid: string) {
      if (!owns(owner, sid))
        throw new ClientSessionError(403, "CLIENT_FORBIDDEN", "这个独立会话不属于当前客户端");
      const record = records.get(sid as ClientSlot)!;
      records.delete(sid as ClientSlot);
      try {
        await persist();
      } catch (error) {
        if (!records.has(record.sid)) records.set(record.sid, record);
        throw error;
      }
    },
  };
}
const idOf = (sid: ClientSlot): number => Number(sid.slice("client-".length));
const numberOf = ({ sid, number }: ClientRecord): number => number ?? idOf(sid);
const PROFILE_ID = /^(default|p-[0-9a-f]{10})$/;
function isRecord(value: unknown): value is ClientRecord {
  if (!value || typeof value !== "object") return false;
  const r = value as ClientRecord;
  return (
    isClientSlot(r.sid) &&
    (r.number === undefined || Number.isSafeInteger(r.number)) &&
    typeof r.owner === "string" &&
    r.owner.length > 0 &&
    typeof r.clientKey === "string" &&
    /^[A-Za-z0-9_-]{1,128}$/.test(r.clientKey) &&
    Number.isFinite(r.createdAt) &&
    (r.sleepingSince === undefined || Number.isFinite(r.sleepingSince)) &&
    (r.profile === undefined || (typeof r.profile === "string" && PROFILE_ID.test(r.profile))) &&
    (r.windows === undefined || isSavedWindows(r.windows)) &&
    (r.view === undefined || isViewport(r.view))
  );
}
function isSavedWindows(value: unknown): value is SavedWindows {
  const texts = (list: unknown) =>
    Array.isArray(list) && list.every((item) => typeof item === "string");
  const { urls, titles, active, unopened } = (value ?? {}) as Partial<SavedWindows>;
  return (
    texts(urls) &&
    urls!.length > 0 &&
    texts(titles) &&
    Number.isSafeInteger(active) &&
    (unopened === undefined || typeof unopened === "boolean")
  );
}
