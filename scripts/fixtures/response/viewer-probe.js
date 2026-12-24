// Runs in the workbench's page before its scripts (scripts/response-bench.mts): when messages leave
// and arrive on the gateway's WebSocket, the main thread's long tasks, and, for one action at a
// time, the event that started it and the frame that showed its answer.
(() => {
  if (window !== window.top) return;
  const now = () => performance.timeOrigin + performance.now();
  const MARKER = /rb~\d+~/;
  const probe = {
    /** Of the newest WebSocket, in order: { at, type, … } of each message sent and received. */
    sent: [],
    got: [],
    /** [start, duration] of the main thread's tasks over 50 ms. */
    tasks: [],
    armed: undefined,
  };
  window.bench = probe;
  new PerformanceObserver((list) => {
    for (const { startTime, duration } of list.getEntries())
      probe.tasks.push([performance.timeOrigin + startTime, duration]);
  }).observe({ type: "longtask" });

  const typeOf = (data) => /^\{"t":"([\w-]+)"/.exec(data.slice(0, 40))?.[1] ?? "";
  const NativeSocket = window.WebSocket;
  window.WebSocket = class extends NativeSocket {
    constructor(...args) {
      super(...args);
      probe.socket = this;
      probe.sent = [];
      probe.got = [];
      let pieces = "";
      this.addEventListener("message", ({ data }) => {
        const at = now();
        if (typeof data !== "string") {
          probe.got.push({ at, type: "binary", length: data.byteLength ?? data.size });
          return;
        }
        // A large message comes in pieces (the protocol's pieces.ts), and is there with its last.
        if (data[0] === "+" || data[0] === "=") {
          pieces += data.slice(1);
          if (data[0] === "+") return;
          data = pieces;
          pieces = "";
        }
        const entry = { at, type: typeOf(data), length: data.length };
        const sentAt = /"sentAt":(\d+)\}$/.exec(data.slice(-40));
        if (sentAt) entry.sentAt = Number(sentAt[1]);
        if (probe.armed !== undefined) {
          const found = data.indexOf("rb~");
          if (found >= 0) entry.marker = MARKER.exec(data.slice(found, found + 24))?.[0];
        }
        probe.got.push(entry);
      });
    }
    send(data) {
      const kind = typeof data === "string" ? /"(?:kind|action)":"(\w+)"/.exec(data)?.[1] : "";
      probe.sent.push({ at: now(), type: `${typeOf(String(data))}${kind ? `:${kind}` : ""}` });
      super.send(data);
    }
  };

  // Whether a frame is being made: what a callback of it changes, that same frame still shows.
  let inFrame = false;
  const frameEnd = new MessageChannel();
  frameEnd.port1.onmessage = () => (inFrame = false);
  const nativeFrame = window.requestAnimationFrame.bind(window);
  window.requestAnimationFrame = (callback) =>
    nativeFrame((time) => {
      if (!inFrame) frameEnd.port2.postMessage(null);
      inFrame = true;
      callback(time);
    });

  /** The page in view, as rebuilt here. */
  const stage = () => document.querySelector("#mirror-host .mirror-stage:not([data-parked])");
  const replay = () => stage()?.querySelector("iframe")?.contentDocument ?? null;
  probe.replay = replay;
  /** The middle of an element of the replay, in this window. */
  probe.place = (selector) => {
    const frame = stage()?.querySelector("iframe");
    const element = replay()?.querySelector(selector);
    if (!frame || !element) return null;
    const outer = frame.getBoundingClientRect();
    const box = element.getBoundingClientRect();
    return {
      x: outer.left + box.left + box.width / 2,
      y: outer.top + box.top + box.height / 2,
    };
  };
  /** Whether the page in view takes input. */
  probe.usable = () =>
    document.querySelector('#mirror-host[data-input-ready="true"]:not([data-switching])') !==
      null && stage()?.inert === false;

  /** Whether the end of the conversation is in sight, where the page goes when it opens one. */
  const atEnd = (doc) => {
    const scroller = doc.querySelector("#scroller");
    const last = doc.querySelector("#thread > .turn:last-child");
    if (!scroller || !last) return false;
    const { scrollHeight, clientHeight, scrollTop } = scroller;
    // An answer that streams in may be a line or two further on the page.
    return clientHeight > 0 && scrollHeight - clientHeight - scrollTop <= 60;
  };
  /** Whether all of the conversation that the last route opened is there. */
  const whole = (doc) =>
    doc.querySelectorAll("#thread *").length >= Number(doc.querySelector("#end").dataset.elements);
  /** What counts as each action's answer: its marker, or true, once the replay shows it. */
  const answers = {
    label: (doc) => MARKER.exec(doc.querySelector("#title .label")?.textContent ?? "")?.[0],
    end: (doc) => (atEnd(doc) ? doc.querySelector("#end")?.dataset.end : undefined),
    hover: (doc, selector) => doc.querySelector(`${selector} [data-tip]`)?.dataset.tip,
    scroll: (doc) => doc.querySelector("#scroller")?.scrollTop,
    tab: (doc) => doc.documentElement.dataset.tab,
    size: (doc) => doc.defaultView?.innerWidth,
  };
  /**
   * Watches for one action: `start` is the event that begins it, `answer` what ends it (a value
   * other than now's, or `expect`). The result is in `probe.armed.result` once it was painted.
   */
  probe.arm = ({ start, answer, selector, expect, usable = false }) => {
    const doc = replay();
    const read = () => {
      const shown = replay();
      return shown === null ? undefined : answers[answer](shown, selector);
    };
    const before = read();
    const armed = {
      started: undefined,
      applied: undefined,
      frames: [],
      result: undefined,
      whole: undefined,
    };
    probe.armed = armed;
    const answered = () => {
      const value = read();
      const right = expect === undefined ? value !== before && value : value === expect;
      return right && (!usable || probe.usable()) ? value : undefined;
    };
    const scope = start === "click" ? document : start === "resize" ? window : doc;
    const listener = (event) => {
      if (start === "mousemove" && !event.target.closest?.(selector)) return;
      armed.started ??= (event.view ?? window).performance.timeOrigin + event.timeStamp;
    };
    scope.addEventListener(start, listener, { capture: true, passive: true });
    const observer = new MutationObserver(() => finish(answered()));
    const area =
      answer === "label"
        ? doc.querySelector("#title .label")
        : answer === "end"
          ? doc.querySelector("#main")
          : answer === "hover"
            ? doc.querySelector(`${selector} .actions`)
            : null;
    if (area)
      observer.observe(area, { childList: true, characterData: true, subtree: answer !== "end" });
    const frame = () => {
      if (probe.armed !== armed) return done();
      armed.frames.push(now());
      if (answer === "tab" && armed.shown === undefined && read() === expect) armed.shown = now();
      finish(answered());
      if (armed.applied === undefined) return requestAnimationFrame(frame);
      if (answer !== "end") return;
      if (!whole(replay())) return requestAnimationFrame(frame);
      const channel = new MessageChannel();
      channel.port1.onmessage = () => (armed.whole = now());
      channel.port2.postMessage(null);
    };
    const finish = (value) => {
      if (value === undefined || armed.started === undefined || armed.applied !== undefined) return;
      armed.applied = now();
      if (inFrame) shown(value);
      else requestAnimationFrame(() => shown(value));
    };
    const shown = (value) => {
      const channel = new MessageChannel();
      channel.port1.onmessage = () => {
        armed.result = {
          started: armed.started,
          applied: armed.applied,
          painted: now(),
          shown: armed.shown,
          value,
        };
        done();
      };
      channel.port2.postMessage(null);
    };
    const done = () => {
      observer.disconnect();
      scope.removeEventListener(start, listener, { capture: true });
    };
    requestAnimationFrame(frame);
  };
  /** performance.now() to the wall clock, which all the bench's processes share. */
  probe.clock = () => {
    let offset = -Infinity;
    for (const end = performance.now() + 3; performance.now() < end;)
      offset = Math.max(offset, Date.now() - now());
    return offset;
  };
})();
