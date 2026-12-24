import { describe, expect, it } from "vitest";
import type { BrowserHandle } from "../browser/launch";
import { createFrameAddresses } from "./frame-addresses";

function harness() {
  type Events = Record<string, (session: string, event: unknown) => void>;
  const on: Events = {};
  let detach: (target: { sessionId: string }) => void = () => undefined;
  const addresses = createFrameAddresses({
    onSessionEvent(method, callback) {
      on[method] = callback as Events[string];
      return () => undefined;
    },
    onDetached: (callback) => (detach = callback as typeof detach),
  } as Pick<BrowserHandle, "onSessionEvent" | "onDetached">);
  return {
    ...addresses,
    navigated: (session: string, id: string, url: string, parentId?: string) =>
      on["Page.frameNavigated"]!(session, { frame: { id, url, parentId } }),
    routed: (session: string, frameId: string, url: string) =>
      on["Page.navigatedWithinDocument"]!(session, { frameId, url }),
    removed: (session: string, frameId: string) =>
      on["Page.frameDetached"]!(session, { frameId, reason: "remove" }),
    detached: (sessionId: string) => detach({ sessionId }),
  };
}

const SITE = "https://site.test";

describe("frame addresses", () => {
  it("knows a page's document under every address it routed itself to", () => {
    const h = harness();
    expect(h.forAsset("page", [])).toBeUndefined();
    h.navigated("page", "main", `${SITE}/`);
    h.routed("page", "main", `${SITE}/chat/1#end`);
    const main = { sessionId: "page", frameId: "main" };
    for (const address of [`${SITE}/`, `${SITE}/#top`, `${SITE}/chat/1`, undefined])
      expect(h.forAsset("page", [], address)).toEqual({ owner: main, main });
    expect(h.shows("page", `${SITE}/chat/1`)).toBe(true);
    // Another document: what the last one was called no longer counts.
    h.navigated("page", "main", `${SITE}/login`);
    expect(h.forAsset("page", [], `${SITE}/chat/1`)).toBeUndefined();
  });

  it("finds the frame that shows a document, in the page's process or its own", () => {
    const h = harness();
    h.navigated("page", "main", `${SITE}/`);
    h.navigated("page", "inner", `${SITE}/inner`, "main");
    h.navigated("artifact", "outer", "https://other.test/a", "main");
    h.navigated("artifact", "nested", "about:srcdoc", "outer");
    const owner = (address: string) => h.forAsset("page", ["artifact"], address)?.owner.frameId;
    expect(owner(`${SITE}/inner`)).toBe("inner");
    expect(owner("https://other.test/a")).toBe("outer");
    expect(owner("about:srcdoc")).toBe("nested");
    expect(owner("https://gone.test/")).toBeUndefined();
    // A frame's new document takes those inside it along; so does the session's end.
    h.navigated("artifact", "outer", "https://other.test/b", "main");
    expect(owner("about:srcdoc")).toBeUndefined();
    h.detached("artifact");
    expect(owner("https://other.test/b")).toBeUndefined();
    h.detached("page");
    expect(h.forAsset("page", [])).toBeUndefined();
  });

  it("forgets a frame that the page removed, with those inside it", () => {
    const h = harness();
    h.navigated("page", "main", `${SITE}/`);
    h.navigated("page", "inner", `${SITE}/inner`, "main");
    h.navigated("page", "nested", `${SITE}/nested`, "inner");
    h.removed("page", "inner");
    expect(h.shows("page", `${SITE}/nested`)).toBe(false);
    expect(h.forAsset("page", [], `${SITE}/inner`)).toBeUndefined();
    // Put back, it is another frame.
    h.navigated("page", "again", `${SITE}/inner`, "main");
    expect(h.forAsset("page", [], `${SITE}/inner`)?.owner.frameId).toBe("again");
    expect(h.forAsset("page", [])?.main.frameId).toBe("main");
  });
});
