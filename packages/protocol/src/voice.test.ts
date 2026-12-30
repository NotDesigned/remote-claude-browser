import { describe, expect, it } from "vitest";
import {
  VOICE_SAMPLE_RATE,
  createVoiceQueue,
  decodeVoiceSamples,
  encodeVoiceSamples,
} from "./voice";

describe("voice samples", () => {
  it("survive the trip, including negative values", () => {
    const samples = new Float32Array([0, 0.5, -0.5, 1, -1]);
    const decoded = decodeVoiceSamples(encodeVoiceSamples(samples));
    expect(decoded).toHaveLength(5);
    samples.forEach((sample, index) => expect(decoded[index]).toBeCloseTo(sample, 3));
  });

  it("clip what is out of range instead of wrapping around", () => {
    const decoded = decodeVoiceSamples(encodeVoiceSamples(new Float32Array([2, -2])));
    expect(decoded[0]).toBeCloseTo(1, 3);
    expect(decoded[1]).toBeCloseTo(-1, 3);
  });
});

/** The queue on a clock of its own, and what it plays: each frame's number, start and end. */
function playedBy(leadS: number, maxLagS: number) {
  const queue = createVoiceQueue(leadS, maxLagS);
  const sounds = new Set<{ frame: number; from: number; to: number }>();
  const lengthS = 2048 / VOICE_SAMPLE_RATE;
  let now = 0;
  return {
    queue,
    lengthS,
    wait: (seconds: number) => void (now += seconds),
    add(frame: number, level = 0.5) {
      const samples = new Float32Array(2048).fill(level);
      queue.add(now, samples, () => {
        const sound = { frame, from: 0, to: 0 };
        return {
          start(at) {
            expect(at).toBeGreaterThanOrEqual(now);
            Object.assign(sound, { from: at, to: at + lengthS });
            sounds.add(sound);
          },
          stop() {
            // Only a sound that has not begun: one cut in the middle would click.
            expect(sound.from).toBeGreaterThan(now);
            sounds.delete(sound);
          },
        };
      });
    },
    late: () => queue.endsAt() - now,
    /** The frames in the order they are heard, after checking that none plays over another. */
    heard() {
      const all = [...sounds].sort((a, b) => a.from - b.from);
      for (let index = 1; index < all.length; index++)
        expect(all[index]!.from).toBeGreaterThanOrEqual(all[index - 1]!.to - 1e-9);
      return all.map(({ frame }) => frame);
    },
  };
}

describe("voice queue", () => {
  const upTo = (count: number) => Array.from({ length: count }, (_, frame) => frame);

  it("plays the burst after a stall one frame after another, whole", () => {
    const player = playedBy(0.15, 2);
    for (const frame of upTo(5)) {
      player.add(frame);
      player.wait(player.lengthS);
    }
    player.wait(1.5);
    for (const frame of upTo(17)) player.add(5 + frame);
    for (const frame of upTo(20)) {
      player.wait(player.lengthS);
      player.add(22 + frame);
    }
    expect(player.heard()).toEqual(upTo(42));
  });

  it("starts further ahead where the sound broke off, and less so again after pauses", () => {
    const player = playedBy(0.15, 2);
    const stall = () => {
      player.add(0);
      player.wait(0.5);
      player.add(1);
      return player.late() - player.lengthS;
    };
    const first = stall();
    expect(player.queue.breaks()).toBe(1);
    expect(first).toBeCloseTo(0.15 + 0.5 - 0.15 - player.lengthS, 3);
    // The next that is as late is covered by it.
    player.wait(0.4);
    expect(player.late()).toBeGreaterThan(0);
    for (let turn = 0; turn < 20; turn++) {
      player.add(2, 0.001);
      player.wait(3);
    }
    player.add(3);
    expect(player.late() - player.lengthS).toBeCloseTo(0.15, 2);
  });

  it("does not take a new sentence for one that broke off, where the quiet before it was left out", () => {
    const player = playedBy(0.15, 2);
    for (let sentence = 0; sentence < 4; sentence++) {
      for (const frame of upTo(12)) player.add(frame);
      player.add(12, 0.001);
      player.wait(player.late() + 0.4);
    }
    player.add(0);
    expect(player.late() - player.lengthS).toBeCloseTo(0.15, 3);
  });

  it("leaves pauses out until it is back at its pace, and keeps them then", () => {
    const player = playedBy(0.15, 2);
    for (const frame of upTo(12)) player.add(frame);
    const late = player.late();
    for (const pause of [100, 101, 102]) player.add(pause, 0.001);
    expect(player.late()).toBe(late);
    player.wait(late - 0.2);
    player.add(103, 0.001);
    expect(player.heard()).toEqual([...upTo(12), 103]);
  });

  it("gives up the oldest that waits when it would be too late, never what is new", () => {
    const player = playedBy(0.15, 2);
    player.add(0);
    player.wait(0.2);
    for (const frame of upTo(60)) player.add(1 + frame);
    const heard = player.heard();
    // The one that was playing, then what is left, without a gap in the numbers.
    expect(heard[0]).toBe(0);
    expect(heard.slice(1)).toEqual(upTo(61).slice(-(heard.length - 1)));
    expect(heard.length * player.lengthS).toBeGreaterThan(1.4);
    expect(player.late()).toBeLessThanOrEqual(2 + player.lengthS);
  });

  it("starts anew after a silence", () => {
    const player = playedBy(0.15, 2);
    player.add(0);
    player.wait(3);
    player.add(1);
    expect(player.late()).toBeCloseTo(0.15 + player.lengthS);
  });
});
