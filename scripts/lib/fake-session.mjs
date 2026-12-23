// The gateway's side of a session's WebSocket, showing a page that is made up here.

/** What the gateway says about its machine and the session's exit. */
export function serverStatus(fields = {}) {
  return {
    t: "server-status",
    sampledAt: Date.now(),
    clientsOnline: 1,
    clientsAllocated: 1,
    pixelsActive: 0,
    pixelsMax: null,
    cpuPercent: 12,
    cpuCount: 8,
    memoryUsedBytes: 8 * 1024 ** 3,
    memoryTotalBytes: 48 * 1024 ** 3,
    browserMemoryBytes: 2 * 1024 ** 3,
    browserMemoryLimitBytes: 12 * 1024 ** 3,
    ...fields,
  };
}

/** A page as rrweb records it. Each child is a text, or [tag, attributes, ...children]. */
export function remotePage(style, ...children) {
  let id = 0;
  const node = (content) => {
    if (typeof content === "string") return { type: 3, id: ++id, textContent: content };
    const [tagName, attributes, ...inner] = content;
    return { type: 2, id: ++id, tagName, attributes, childNodes: inner.map(node) };
  };
  return {
    type: 0,
    id: ++id,
    childNodes: [
      { type: 1, id: ++id, name: "html", publicId: "", systemId: "" },
      node(["html", {}, ["head", {}], ["body", { style }, ...children]]),
    ],
  };
}

let asks = 0;
/** The page of `tab` wants files: what the gateway sends, and answers to uploads/prepare. */
export function filePick(tab) {
  return {
    t: "filepick",
    tab,
    key: `fixture-upload-${++asks}`,
    multiple: true,
    maxFiles: 20,
    maxFileBytes: 104857600,
    maxTotalBytes: 524288000,
  };
}

/** A site asks for a passkey in `tab`: what the gateway sends (protocol's passkey.ts). */
export function passkeyAsk(kind, tab, fields = {}) {
  const origin = "https://claude.ai";
  const options = {
    challenge: "3q2-7w",
    extensions: { remoteDesktopClientOverride: { origin, sameOriginWithAncestors: true } },
    ...(kind === "create"
      ? {
          rp: { id: "claude.ai", name: "Claude" },
          user: { id: "dXNlcg", name: "studio@example.com", displayName: "工作室" },
          pubKeyCredParams: [{ type: "public-key", alg: -7 }],
          authenticatorSelection: { residentKey: "required", userVerification: "preferred" },
        }
      : { rpId: "claude.ai" }),
  };
  return {
    t: "passkey-ask",
    id: `passkey-${++asks}`,
    tab,
    kind,
    origin,
    options: JSON.stringify(options),
    ...(kind === "get" ? { saved: [] } : { name: "studio@example.com", savable: true }),
    ...fields,
  };
}

/** Lets `page` believe it runs in another browser: whether it can use its own passkeys depends on it. */
export function pretendBrowser(page, brand, platform) {
  return page.evaluate(
    ([brand, platform]) => {
      const value = { platform, brands: [{ brand, version: "161" }] };
      Object.defineProperty(navigator, "userAgentData", { value, configurable: true });
    },
    [brand, platform],
  );
}

/**
 * Greets a viewer of session `sid` and answers what it sends. `page` shows in the active one of
 * `tabs`; what `picture()` returns, an image as a data URL, in picture mode. Returns what sends it a
 * message. `onMessage` sees what the viewer says.
 */
export function serveSession(
  socket,
  { sid, tabs, page, picture, onView = () => {}, onMessage = () => {} },
) {
  const { id: tab, url } = tabs.find((item) => item.active);
  let width = 1200,
    height = 700,
    epoch = 0,
    sequence = 0;
  const send = (message) => socket.readyState === 1 && socket.send(JSON.stringify(message));
  const snapshot = (reason) => {
    const timestamp = Date.now();
    send({
      t: "snapshot",
      tab,
      epoch: ++epoch,
      seq: ++sequence,
      reason,
      data: [
        { type: 4, timestamp, data: { href: url, width, height } },
        { type: 2, timestamp, data: { node: page, initialOffset: { top: 0, left: 0 } } },
      ],
    });
  };
  const viewerId = `${sid}-viewer`;
  send({ t: "hello", viewerId, role: "driver", sessionId: sid, serverTs: Date.now() });
  send({ t: "presence", viewers: [{ id: viewerId, name: "本机" }] });
  send({ t: "tabs", tabs });
  send({ t: "chrome", tab, url, loading: false, canBack: false, canFwd: false });
  snapshot("nav");
  socket.on("message", (raw) => {
    const message = JSON.parse(String(raw));
    onMessage(message);
    if (message.t === "mode") {
      send({ t: "mode", tab, mode: message.mode });
      if (message.mode === "px" && picture)
        send({ t: "px", tab, data: picture(), w: width, h: height });
    }
    if (message.t === "ping")
      send({ t: "pong", id: message.id, sentTs: message.sentTs, serverTs: Date.now() });
    if (message.t === "view") {
      onView(message);
      width = message.w;
      height = message.h;
      snapshot("viewport");
    }
    if (message.t === "resync-req") snapshot("resync");
  });
  return send;
}
