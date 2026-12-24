// @vitest-environment node
import { afterEach, describe, expect, it, vi } from "vitest";
import { installVideoDrmMonitor } from "./video";

afterEach(() => vi.unstubAllGlobals());

function documentHarness() {
  let encrypted: ((event: Event) => void) | undefined;
  return {
    document: {
      addEventListener(type: string, listener: EventListenerOrEventListenerObject) {
        if (type === "encrypted") encrypted = listener as (event: Event) => void;
      },
    } as unknown as Document,
    encrypted: (target: EventTarget) => encrypted?.({ target } as Event),
  };
}

describe("agent video DRM monitor", () => {
  it("detects encrypted video events and reports the rrweb node id", () => {
    const h = documentHarness();
    const onBlocked = vi.fn();
    const video = { nodeType: 1, nodeName: "VIDEO" } as unknown as HTMLVideoElement;
    const monitor = installVideoDrmMonitor({
      eachDocument: (start) => start(h.document, false),
      onBlocked,
    });
    monitor.plugin.getMirror({ nodeMirror: { getId: (node) => (node === video ? 44 : -1) } });

    h.encrypted(video);

    expect(onBlocked).toHaveBeenCalledWith(44);
  });

  it("preserves the native EME method and reports only encrypted media events", async () => {
    const access = { keySystem: "org.example.keys" } as unknown as MediaKeySystemAccess;
    const original = vi.fn(async () => access);
    const navigator = { requestMediaKeySystemAccess: original } as unknown as Navigator;
    vi.stubGlobal("navigator", navigator);
    const onBlocked = vi.fn();
    installVideoDrmMonitor({
      eachDocument: (start) => start(documentHarness().document, false),
      onBlocked,
    });
    expect(navigator.requestMediaKeySystemAccess).toBe(original);
    expect(Object.getOwnPropertyDescriptor(navigator, "requestMediaKeySystemAccess")?.value).toBe(
      original,
    );
    await expect(navigator.requestMediaKeySystemAccess("org.example.keys", [])).resolves.toBe(
      access,
    );
    expect(onBlocked).not.toHaveBeenCalled();
  });
});
