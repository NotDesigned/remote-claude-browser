/**
 * The tail of recent deltas a tab hub keeps beside its live tree, so that a viewer whose cursor
 * is still in it gets only what it lacks. Bounded by a count and by bytes; the oldest go first.
 */
import type { eventWithTime } from "@mirror/protocol";

export interface RingEntry {
  seq: number;
  event: eventWithTime;
  /** Its delta message's JSON size, as sent. */
  bytes: number;
}

export class DeltaRing {
  private entries: (RingEntry | undefined)[] = [];
  /** Index of the oldest entry still held: eviction moves it instead of shifting the array. */
  private head = 0;
  /** Bytes of the entries it holds. */
  bytes = 0;
  /** The seq of the oldest event it holds (the next seq when it holds none). */
  startSeq = 1;

  constructor(
    private readonly maxEvents: number,
    private readonly maxBytes: number,
  ) {}

  get size(): number {
    return this.entries.length - this.head;
  }

  /**
   * Adds the newest entry, then lets the oldest go while there are more than maxEvents, or more
   * than maxBytes in more than one entry: a single delta larger than maxBytes is still kept.
   */
  push(entry: RingEntry): void {
    if (this.size === 0) this.startSeq = entry.seq;
    this.entries.push(entry);
    this.bytes += entry.bytes;
    while (this.size > this.maxEvents || (this.bytes > this.maxBytes && this.size > 1)) {
      const oldest = this.entries[this.head]!;
      // The array is copied only now and then: what left the ring must not stay in memory with it.
      this.entries[this.head] = undefined;
      this.head += 1;
      this.bytes -= oldest.bytes;
      this.startSeq = oldest.seq + 1;
    }
    // Copy the live part out once the dead prefix is both large and most of the array.
    if (this.head > 1024 && this.head * 2 > this.entries.length) {
      this.entries = this.entries.slice(this.head);
      this.head = 0;
    }
  }

  /** Empties it; the next event it could hold is `nextSeq`. */
  clear(nextSeq: number): void {
    this.entries = [];
    this.head = 0;
    this.bytes = 0;
    this.startSeq = nextSeq;
  }

  /** The events from `nextSeq` on; the caller has checked that it is in [startSeq, last + 1]. */
  from(nextSeq: number): eventWithTime[] {
    return this.entries.slice(this.head + (nextSeq - this.startSeq)).map((entry) => entry!.event);
  }
}
