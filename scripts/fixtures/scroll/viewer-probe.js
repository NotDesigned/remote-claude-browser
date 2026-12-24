// Runs in the workbench's page before its scripts (scripts/scroll-smoke.mts), after probe.js: the
// scroll messages on the WebSocket, and every scroll a script makes in the replay's documents.
(() => {
  if (window !== window.top) return;
  const probe = window.scrollProbe;
  /** { at, dir, node, y, x }: positions sent ("up"), the page's as they came in ("down"), … */
  probe.wire = [];
  /** { at, how, node, y }: each scroll written in the replay by a script here. */
  probe.calls = [];
  /** After the first part of a large change, all else is this late, as behind a lost packet. */
  probe.partsLate = 0;
  /** Messages that wait for that, until when, and who gets them. */
  const late = { messages: [], until: 0, handler: null };
  /** Has all that waits come in now. */
  probe.arrive = () => {
    late.until = 0;
    for (const waiting of late.messages.splice(0)) late.handler?.(waiting);
  };
  const NativeSocket = window.WebSocket;
  const OWNER = "scroll-smoke";
  window.WebSocket = class extends NativeSocket {
    constructor(url, protocols) {
      const address = new URL(url, location.href);
      address.searchParams.set("e2e-owner", OWNER);
      super(address, protocols);
      probe.socket = this;
      let pieces = "";
      this.addEventListener("message", ({ data }) => {
        if (typeof data !== "string") return;
        // A large message comes in pieces (the protocol's pieces.ts), and is there with its last.
        if (data[0] === "+" || data[0] === "=") {
          pieces += data.slice(1);
          if (data[0] === "+") return;
          data = pieces;
          pieces = "";
        }
        if (data.startsWith('{"t":"snapshot"')) {
          probe.tab = /"tab":"([^"]+)"/.exec(data.slice(0, 200))?.[1];
          probe.wire.push({ at: probe.now(), dir: "rebuild" });
        }
        if (!data.startsWith('{"t":"delta"') || !data.includes('"source":3,')) return;
        for (const event of JSON.parse(data).data)
          if (event.type === 3 && event.data.source === 3)
            probe.wire.push({
              at: probe.now(),
              dir: "down",
              node: event.data.id,
              x: event.data.x,
              y: event.data.y,
              made: event.timestamp,
            });
      });
    }
    set onmessage(handler) {
      if (handler === null) {
        late.messages = [];
        late.until = 0;
      }
      late.handler = handler;
      super.onmessage = (event) => {
        if (probe.now() < late.until || late.messages.length > 0)
          return void late.messages.push(event);
        handler(event);
        if (probe.partsLate === 0 || !String(event.data).includes('"more":')) return;
        late.until = probe.now() + probe.partsLate;
        setTimeout(probe.arrive, probe.partsLate);
      };
    }
    send(data) {
      if (typeof data === "string" && data.startsWith('{"t":"scroll"')) {
        const { nodeId, x, y } = JSON.parse(data);
        probe.wire.push({ at: probe.now(), dir: "up", node: nodeId, x, y });
      } else if (typeof data === "string" && data.includes('"kind":"wheel"'))
        probe.wire.push({ at: probe.now(), dir: "wheel" });
      super.send(data);
    }
  };

  const stage = () => document.querySelector("#mirror-host .mirror-stage:not([data-parked])");
  probe.replay = () => stage()?.querySelector("iframe")?.contentDocument ?? null;
  probe.usable = () =>
    document.querySelector('#mirror-host[data-input-ready="true"]:not([data-switching])') !==
      null && stage()?.inert === false;

  const instrumented = new WeakSet();
  const name = (node) =>
    node.nodeType === 1 ? node.id || node.className || node.localName : "window";
  /** Rules for every document of the replay, set by the smoke. */
  probe.css = "";
  /** Gives a document those rules, and says who writes a scroll position in it. */
  const instrument = (doc) => {
    const view = doc?.defaultView;
    if (!view) return;
    if (doc.documentElement && !doc.documentElement.hasAttribute("data-scroll-smoke")) {
      const style = doc.createElement("style");
      style.textContent = probe.css;
      doc.documentElement.append(style);
      doc.documentElement.setAttribute("data-scroll-smoke", "");
    }
    for (const frame of doc.querySelectorAll("iframe"))
      if (frame.contentDocument) instrument(frame.contentDocument);
    if (instrumented.has(view)) return;
    instrumented.add(view);
    const note = (how, node, y) => probe.calls.push({ at: probe.now(), how, node: name(node), y });
    const { scrollTo } = view.Element.prototype;
    view.Element.prototype.scrollTo = function (...args) {
      note(args[0]?.behavior ?? "scrollTo", this, args[0]?.top ?? args[1]);
      return scrollTo.apply(this, args);
    };
    const windowScrollTo = view.scrollTo;
    view.scrollTo = (...args) => {
      note(args[0]?.behavior ?? "scrollTo", view, args[0]?.top ?? args[1]);
      return windowScrollTo.apply(view, args);
    };
    const property = Object.getOwnPropertyDescriptor(view.Element.prototype, "scrollTop");
    Object.defineProperty(view.Element.prototype, "scrollTop", {
      ...property,
      set(y) {
        note("scrollTop", this, y);
        property.set.call(this, y);
      },
    });
  };
  const everyFrame = () => {
    instrument(probe.replay());
    requestAnimationFrame(everyFrame);
  };
  requestAnimationFrame(everyFrame);
  probe.follow = (watched) => {
    probe.wire = [];
    probe.calls = [];
    probe.start(watched, probe.replay);
  };
  /** The middle of an element of the replay's frames, in this window. */
  probe.place = (path, selector) => {
    let frame = stage()?.querySelector("iframe");
    let x = 0;
    let y = 0;
    for (const next of [...path, null]) {
      if (!frame) return null;
      const box = frame.getBoundingClientRect();
      x += box.left + frame.clientLeft;
      y += box.top + frame.clientTop;
      if (next === null) break;
      frame = frame.contentDocument?.querySelector(next);
    }
    const doc = frame.contentDocument;
    const element = selector === null ? doc?.documentElement : doc?.querySelector(selector);
    if (!element) return null;
    const box = element.getBoundingClientRect();
    const height = selector === null ? doc.defaultView.innerHeight : box.height;
    return {
      x: x + box.left + box.width / 2,
      y: y + (selector === null ? 0 : box.top) + height / 2,
      height,
    };
  };
})();
