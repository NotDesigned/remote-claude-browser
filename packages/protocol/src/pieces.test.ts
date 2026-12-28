import { describe, expect, it } from "vitest";
import { GIVEN_UP, joinPieces, PIECE_SIZE, piecesOf } from "./pieces";

/** As a WebSocket carries it: a text as UTF-8, bytes in a buffer of their own. */
const carried = (piece: string | Uint8Array): string | ArrayBuffer =>
  typeof piece === "string"
    ? new TextDecoder().decode(new TextEncoder().encode(piece))
    : piece.slice().buffer;

describe("a large message in pieces", () => {
  it.each([
    ["a text", "x".repeat(3 * PIECE_SIZE + 5)],
    ["a text of exactly two pieces", "x".repeat(2 * PIECE_SIZE)],
    ["pairs that no cut may part", `a${"😀".repeat(PIECE_SIZE)}`],
    ["a text with the marks in it", "+=".repeat(PIECE_SIZE)],
  ])("is whole again with its last one: %s", (_, text) => {
    const joiner = joinPieces();
    const pieces = piecesOf(text);
    expect(pieces.length).toBeGreaterThan(1);
    pieces.forEach((piece, index) => {
      expect(piece.length).toBeLessThanOrEqual(PIECE_SIZE + 1);
      expect(joiner.joining).toBe(index > 0);
      const whole = joiner.add(carried(piece));
      if (index < pieces.length - 1) expect(whole).toBeNull();
      else expect(whole === text).toBe(true);
    });
    expect(joiner.joining).toBe(false);
  });

  it("is whole again when it is a picture", () => {
    const joiner = joinPieces();
    const frame = Uint8Array.from({ length: 2 * PIECE_SIZE + 9 }, (_, at) => (at * 7) % 251);
    const wholes = piecesOf(frame).map((piece) => joiner.add(carried(piece)));
    expect(wholes.slice(0, -1)).toEqual([null, null]);
    expect(Buffer.from(wholes.at(-1) as ArrayBuffer).equals(frame)).toBe(true);
  });

  it("is whole again when a picture in pieces, or anything small, comes between its own", () => {
    const joiner = joinPieces();
    const text = "x".repeat(2 * PIECE_SIZE + 1);
    const frame = new Uint8Array(PIECE_SIZE + 1).fill(7);
    const [first, ...others] = piecesOf(text).map(carried);
    expect(joiner.add(first!)).toBeNull();
    expect(joiner.add('{"t":"pong"}')).toBe('{"t":"pong"}');
    const between = piecesOf(frame).map((piece) => joiner.add(carried(piece)));
    expect((between.at(-1) as ArrayBuffer).byteLength).toBe(frame.length);
    expect(joiner.joining).toBe(true);
    expect(others.map((piece) => joiner.add(piece)).at(-1)).toBe(text);
    expect(joiner.joining).toBe(false);
  });

  it("is none of the next when its rest does not come", () => {
    const joiner = joinPieces();
    const [first] = piecesOf("x".repeat(PIECE_SIZE + 1));
    expect(joiner.add(first as string)).toBeNull();
    expect(joiner.add(GIVEN_UP)).toBeNull();
    expect(joiner.joining).toBe(false);
    const next = "y".repeat(PIECE_SIZE + 1);
    expect(piecesOf(next).map((piece) => joiner.add(piece as string))).toEqual([null, next]);
  });

  it("leaves a small one as it is", () => {
    const joiner = joinPieces();
    for (const message of ['{"t":"pong"}', Uint8Array.of(0x56, 1, 2)]) {
      expect(piecesOf(message)).toEqual([message]);
      const data = carried(message);
      expect(joiner.add(data)).toBe(data);
      expect(joiner.joining).toBe(false);
    }
  });
});
