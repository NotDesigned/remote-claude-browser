/**
 * Large messages on the WebSocket, in pieces.
 *
 * A browser hands a message over when its last byte is there. While a large one is on its way over a
 * slow link, a page hears nothing, and could not tell that from a connection that is lost. So a page
 * that asks for it (`pieces` in its address) gets a message longer than PIECE_SIZE as several, one
 * right after the other: "+" and a piece, and "=" and the last one. After some of a text, "-" says that
 * the rest does not come. No whole message begins like that: JSON begins with "{", a binary frame with
 * "P" or "V".
 */
import { isHighSurrogate } from "./chunk";

/**
 * UTF-16 units of a text and bytes of a binary message: half a second at 1 Mbit/s. A large message in
 * smaller ones arrives later than whole, as each is compressed by itself.
 */
export const PIECE_SIZE = 64 * 1024;
const MORE = "+";
const LAST = "=";
export const GIVEN_UP = "-";

/** The message as it is sent: whole, or in pieces. */
export function piecesOf(message: string | Uint8Array): (string | Uint8Array)[] {
  if (message.length <= PIECE_SIZE) return [message];
  const pieces: (string | Uint8Array)[] = [];
  for (let start = 0; start < message.length;) {
    let end = Math.min(message.length, start + PIECE_SIZE);
    const mark = end < message.length ? MORE : LAST;
    if (typeof message === "string") {
      // Sent apart as UTF-8, the halves of a surrogate pair would be lost.
      if (mark === MORE && isHighSurrogate(message.charCodeAt(end - 1))) end--;
      pieces.push(mark + message.slice(start, end));
    } else {
      const piece = new Uint8Array(1 + end - start);
      piece[0] = mark.charCodeAt(0);
      piece.set(message.subarray(start, end), 1);
      pieces.push(piece);
    }
    start = end;
  }
  return pieces;
}

export interface PieceJoiner {
  /** One WebSocket message: what it completes, or null while more is to come. */
  add(data: string | ArrayBuffer): string | ArrayBuffer | null;
  /** The first of a large message is here, and the last is not. */
  readonly joining: boolean;
}

/** Puts the messages of one connection together again. */
export function joinPieces(): PieceJoiner {
  // The pieces of a binary message may come between those of a text.
  let text = "";
  let buffers: Uint8Array[] = [];
  const joinedBuffers = () => {
    const whole = new Uint8Array(buffers.reduce((size, { length }) => size + length, 0));
    let at = 0;
    for (const buffer of buffers) {
      whole.set(buffer, at);
      at += buffer.length;
    }
    return whole.buffer;
  };
  return {
    add(data) {
      if (data === GIVEN_UP) {
        text = "";
        return null;
      }
      const isText = typeof data === "string";
      const mark = isText ? data[0] : String.fromCharCode(new Uint8Array(data)[0] ?? 0);
      if (mark !== MORE && mark !== LAST) return data;
      if (isText) text += data.slice(1);
      else buffers.push(new Uint8Array(data, 1));
      if (mark === MORE) return null;
      const whole = isText ? text : joinedBuffers();
      if (isText) text = "";
      else buffers = [];
      return whole;
    },
    get joining() {
      return text !== "" || buffers.length > 0;
    },
  };
}
