/**
 * Times an input the whole way to the screen, and where that time goes.
 *
 * A key press, a pointer press, text or a value after a pause in input starts a probe; any
 * input before its answer gives it up. Typing on, the next key would go out while the last one's change is still on its way back
 * and take that as its answer, so only the first input after QUIET_BEFORE_MS is timed. The first
 * page change after it (an rrweb mutation or input event recorded once the input could have
 * reached the server, on the server clock) is taken as its answer: its timestamp is when the page
 * changed, the delta's `sentAt` when the gateway sent it, and a marker after it in the replay says
 * when it was played here. Something else on the page can change first (a streaming reply), which
 * makes a sample shorter than the input's own; the median of recent samples keeps that from
 * showing much.
 *
 * The total uses this device's clock alone. The parts use the server clock as estimated from the
 * ping round trip, assuming the network takes the same time each way:
 * - page: from the input reaching the gateway (sent + half a round trip) to the page changing,
 *   which is the gateway dispatching it into Chrome and the page reacting;
 * - record: from the page changing to the gateway sending it (recorder, live tree, batching);
 * - network: the round trip, half of it each way;
 * - replay: from the delta arriving to its being played here.
 */
import { EventType, IncrementalSource, type Down, type TabId, type Up } from "@mirror/protocol";

/** Samples the medians are taken over: recent enough to follow a changing link. */
export const LATENCY_SAMPLES = 20;
/** A probe with no page change this long is given up: the input changed nothing on the page. */
export const PROBE_TIMEOUT_MS = 3_000;
/** How far the estimated server clock may be off and a page change still count as an answer. */
const CLOCK_SLACK_MS = 20;
/** Only an input after this long without input is timed (see above). */
export const QUIET_BEFORE_MS = 300;

export interface LatencySample {
  total: number;
  page: number | null;
  record: number | null;
  replay: number;
}

export interface LatencyBreakdown {
  /** Inputs measured, at most LATENCY_SAMPLES. */
  count: number;
  total: number;
  page: number | null;
  record: number | null;
  network: number | null;
  replay: number;
}

export interface LatencyProbeOptions {
  now: () => number;
  /** This device's estimate of the server's wall clock. */
  serverNow: () => number;
  /** The current network round trip, or null before one was measured. */
  rtt: () => number | null;
  /** Calls back once everything the tab's replay has been given so far was played (true). */
  mark(tab: TabId, played: (played: boolean) => void): boolean;
}

interface Probe {
  tab: TabId;
  sentAt: number;
  sentServer: number;
}

/** Whether an outgoing message is an input worth timing: one that may change the page. */
export function startsProbe(message: Up): message is Extract<Up, { tab: TabId }> {
  if (message.t === "ptr" || message.t === "key") return message.kind === "down";
  return message.t === "text" || message.t === "value";
}

/** The page's first change in a delta no earlier than `after`, as its timestamp. */
export function firstPageChange(
  message: Extract<Down, { t: "delta" }>,
  after: number,
): number | null {
  for (const event of message.data) {
    if (event.type !== EventType.IncrementalSnapshot) continue;
    const source = (event.data as { source: number }).source;
    if (source !== IncrementalSource.Mutation && source !== IncrementalSource.Input) continue;
    if (event.timestamp >= after - CLOCK_SLACK_MS) return event.timestamp;
  }
  return null;
}

const median = (values: readonly number[]): number => {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.floor(sorted.length / 2)]!;
};

/** Medians over the samples, or null before any. */
function summarize(samples: readonly LatencySample[], rtt: number | null): LatencyBreakdown | null {
  if (samples.length === 0) return null;
  const known = (pick: (sample: LatencySample) => number | null) => {
    const values = samples.map(pick).filter((value): value is number => value !== null);
    return values.length === 0 ? null : Math.round(median(values));
  };
  return {
    count: samples.length,
    total: Math.round(median(samples.map((sample) => sample.total))),
    page: known((sample) => sample.page),
    record: known((sample) => sample.record),
    network: rtt === null ? null : Math.round(rtt),
    replay: Math.round(median(samples.map((sample) => sample.replay))),
  };
}

export function createLatencyProbe(options: LatencyProbeOptions) {
  let probe: Probe | null = null;
  let lastInputAt = -Infinity;
  const samples: LatencySample[] = [];

  return {
    /** Every message on its way to the gateway. */
    sent(message: Up) {
      if (!startsProbe(message)) return;
      const at = options.now();
      const quiet = at - lastInputAt >= QUIET_BEFORE_MS;
      lastInputAt = at;
      // Another input before the page answered: a change from now on may be this one's, so the
      // pending probe is given up (an input that changes nothing, such as placing the caret,
      // would otherwise take the answer to a later key).
      probe = quiet ? { tab: message.tab, sentAt: at, sentServer: options.serverNow() } : null;
    },
    /** A delta, once the mirror has been given it. */
    received(message: Extract<Down, { t: "delta" }>) {
      const current = probe;
      if (current === null || message.tab !== current.tab) return;
      const receivedAt = options.now();
      if (receivedAt - current.sentAt >= PROBE_TIMEOUT_MS) {
        probe = null;
        return;
      }
      const rtt = options.rtt();
      // The input cannot have changed the page before it got there.
      const changedAt = firstPageChange(message, current.sentServer + (rtt ?? 0) / 2);
      if (changedAt === null) return;
      probe = null;
      const gatewaySent = typeof message.sentAt === "number" ? message.sentAt : null;
      options.mark(message.tab, (played) => {
        if (!played) return;
        const playedAt = options.now();
        samples.push({
          total: playedAt - current.sentAt,
          page: rtt === null ? null : changedAt - (current.sentServer + rtt / 2),
          record: gatewaySent === null ? null : gatewaySent - changedAt,
          replay: playedAt - receivedAt,
        });
        if (samples.length > LATENCY_SAMPLES) samples.shift();
      });
    },
    /** Medians over the recent samples, or null before any. */
    breakdown: (): LatencyBreakdown | null => summarize(samples, options.rtt()),
  };
}

/** In the picture, only a change this long after the input can be its answer, as a share of the round trip. */
const PICTURE_MIN_RTT_SHARE = 0.8;

/**
 * Times an input in the picture: from leaving here to the first new picture after it being
 * painted. The picture is grabbed without the pointer and only a picture that changed is sent, so
 * that is the page's answer (a menu item lighting up) unless the page was changing anyway. A
 * pointer move counts too, as hovering is what this view is slowest at. Only an input after
 * QUIET_BEFORE_MS without input is timed, and only a picture that arrived most of a round trip
 * after it. The parts, with no clock of the server's:
 * - page: the page reacting, the picture grabbed and encoded (the rest of the total);
 * - network: the round trip;
 * - replay: the picture decoded and painted here.
 */
export function createPictureLatencyProbe(options: Pick<LatencyProbeOptions, "now" | "rtt">) {
  let probe: { tab: TabId; sentAt: number; receivedAt: number | null } | null = null;
  let lastInputAt = -Infinity;
  const samples: LatencySample[] = [];

  return {
    /** Every message on its way to the gateway. */
    sent(message: Up) {
      const move = message.t === "ptr" && message.kind === "move";
      if (!move && !startsProbe(message)) return;
      const { tab } = message as Extract<Up, { tab: TabId }>;
      const at = options.now();
      const quiet = at - lastInputAt >= QUIET_BEFORE_MS;
      lastInputAt = at;
      // Moves keep coming while the pointer travels: a probe waits for its picture regardless.
      if (probe !== null && at - probe.sentAt < PROBE_TIMEOUT_MS) return;
      probe = quiet ? { tab, sentAt: at, receivedAt: null } : null;
    },
    /** A picture that changed (not a repeat) arrived for a tab. */
    received(tab: TabId) {
      const current = probe;
      if (current === null || current.tab !== tab || current.receivedAt !== null) return;
      const at = options.now();
      if (at - current.sentAt >= PROBE_TIMEOUT_MS) {
        probe = null;
        return;
      }
      if (at - current.sentAt < (options.rtt() ?? 0) * PICTURE_MIN_RTT_SHARE) return;
      current.receivedAt = at;
    },
    /** A picture was painted. */
    painted() {
      const current = probe;
      if (current === null || current.receivedAt === null) return;
      probe = null;
      const at = options.now();
      const total = at - current.sentAt;
      const replay = at - current.receivedAt;
      const rtt = options.rtt();
      samples.push({
        total,
        page: rtt === null ? null : total - rtt - replay,
        record: null,
        replay,
      });
      if (samples.length > LATENCY_SAMPLES) samples.shift();
    },
    breakdown: (): LatencyBreakdown | null => summarize(samples, options.rtt()),
  };
}
