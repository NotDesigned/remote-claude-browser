import { describe, expect, it } from "vitest";
import {
  encodeMsg,
  PASSKEY_MAX_JSON,
  readPasskeyAnswer,
  tryDecodeDown,
  tryDecodeNotify,
  tryDecodeUp,
  type Down,
  type Up,
} from "./index";

const SAVED = "A".repeat(43);

describe("passkey messages", () => {
  it("travel on the WebSocket, not on the notification feed", () => {
    const asks: Down[] = [
      {
        t: "passkey-ask",
        id: "p1",
        tab: "T1",
        origin: "https://claude.ai",
        kind: "get",
        options: '{"rpId":"claude.ai"}',
        saved: [{ id: SAVED, name: "me@example.com" }],
      },
      { t: "passkey-ask-end", id: "p1" },
    ];
    for (const ask of asks) {
      expect(tryDecodeDown(encodeMsg(ask))).toEqual(ask);
      expect(tryDecodeNotify(encodeMsg(ask))).toBeNull();
    }
    const answer: Up = { t: "passkey-answer", id: "p1", answer: { error: "NotAllowedError" } };
    expect(tryDecodeUp(encodeMsg(answer))).toEqual(answer);
  });
});

describe("readPasskeyAnswer", () => {
  it("takes the three answers, and only their own fields", () => {
    const response = '{"id":"AA","type":"public-key"}';
    expect(readPasskeyAnswer({ by: "device", response, extra: 1 })).toEqual({
      by: "device",
      response,
    });
    expect(readPasskeyAnswer({ by: "profile" })).toEqual({ by: "profile" });
    expect(readPasskeyAnswer({ by: "profile", credential: SAVED })).toEqual({
      by: "profile",
      credential: SAVED,
    });
    expect(readPasskeyAnswer({ error: "InvalidStateError" })).toEqual({
      error: "InvalidStateError",
    });
  });

  it.each([
    ["nothing", undefined],
    ["null", null],
    ["a string", "device"],
    ["an unknown way", { by: "cloud" }],
    ["a device without a response", { by: "device" }],
    ["a response that is no JSON", { by: "device", response: "{" }],
    ["a response that is no object", { by: "device", response: "[]" }],
    ["a response as an object", { by: "device", response: {} }],
    [
      "a response past the limit",
      { by: "device", response: JSON.stringify({ id: "A".repeat(PASSKEY_MAX_JSON) }) },
    ],
    ["a credential of another shape", { by: "profile", credential: `${SAVED}/` }],
    ["a credential that is no string", { by: "profile", credential: 1 }],
    ["an error a site must not see", { error: "SecurityError" }],
    ["an answer and an error", { by: "cloud", error: "NotAllowedError" }],
  ])("refuses %s", (_, value) => {
    expect(readPasskeyAnswer(value)).toBeNull();
  });
});
