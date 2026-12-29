// Runs in the workbench's page before its scripts (scripts/picture-bench.mts): when messages leave
// and arrive, when each video frame comes out of the decoder and which part of the page it shows,
// and, for every frame of the screen, which part the picture on the canvas shows.
(() => {
  if (window !== window.top) return;
  const now = () => performance.timeOrigin + performance.now();
  const ROW = 40;
  const CELLS = 14;
  const CELL = 8;
  const LEFT = 12;
  const HEADER = 48;
  const DOCK = 100;
  /** What lies over the lines beside the barcodes: the page's button to its end, and its place. */
  const BUTTON = { x: 140, bottom: 112, height: 36 };
  /** `places`: how far down each line is on the page now, where they are not one under the other. */
  const probe = { sent: [], got: [], decoded: [], shown: [], events: [], watching: false };
  window.bench = probe;

  const NativeSocket = window.WebSocket;
  window.WebSocket = class extends NativeSocket {
    constructor(...args) {
      super(...args);
      probe.socket = this;
      probe.sent = [];
      probe.got = [];
      this.addEventListener("message", ({ data }) => {
        const entry = {
          at: now(),
          binary: typeof data !== "string",
          bytes: data.byteLength ?? data.length,
        };
        if (entry.binary) {
          const view = new DataView(data);
          if (view.getUint8(0) === 0x56) entry.seq = view.getUint32(4 + view.getUint16(2) + 4);
        } else if (data.startsWith('{"t":"px-asked"'))
          entry.answer = data.includes('"answered":true');
        probe.got.push(entry);
      });
    }
    send(data) {
      const kind = typeof data === "string" ? /"kind":"(\w+)"/.exec(data.slice(0, 200))?.[1] : "";
      if (kind) probe.sent.push({ at: now(), kind, bytes: data.length });
      super.send(data);
    }
  };

  const page = () => {
    const replay = document.querySelector("#mirror-host .mirror-stage:not([data-parked]) iframe");
    const page = replay?.contentDocument;
    return page?.querySelector("iframe")?.contentDocument ?? page;
  };
  /**
   * The lines that the copy under the picture has, which may be only some of the page's, and where
   * they lie in it. Measured again only when there are others: asking it at each frame what is where took a slow machine a third of its frames.
   */
  let copied = {};
  const changes = new MutationObserver(() => (copied.height = 0));
  const linesOf = (thread) => {
    const height = thread.scrollHeight;
    if (copied.thread !== thread) {
      changes.disconnect();
      changes.observe(thread, { childList: true });
    }
    if (copied.thread !== thread || copied.height !== height) {
      const { top } = thread.getBoundingClientRect();
      const lines = Array.from(thread.querySelectorAll(".row"), (line) => {
        const bits = [...line.children].slice(1, 13);
        const row = bits.reduce((row, bit, at) => row | (bit.className === "on" ? 1 << at : 0), 0);
        return { row, top: line.getBoundingClientRect().top - top };
      });
      copied = { thread, height, lines };
    }
    return copied.lines;
  };
  /** Those of them that are in sight, and where each begins. */
  const replayed = (height) => {
    const thread = page()?.getElementById("thread");
    if (!thread) return [];
    const lines = linesOf(thread);
    const from = thread.getBoundingClientRect().top;
    return lines
      .map(({ row, top }) => ({ row, y: Math.round(from + top) }))
      .filter(({ y }) => y > HEADER + 4 - ROW && y < height - DOCK);
  };

  const strip = document.createElement("canvas");
  const ink = strip.getContext("2d", { willReadFrequently: true });
  /** Reads the barcodes of a picture of the page: the page's scroll position they show. */
  const read = (source, sourceWidth, sourceHeight, width, height) => {
    const shown = CELLS * CELL + 32;
    strip.width = shown;
    strip.height = height;
    const scale = sourceWidth / width;
    ink.drawImage(source, LEFT * scale, 0, shown * scale, sourceHeight, 0, 0, shown, height);
    const { data } = ink.getImageData(0, 0, strip.width, height);
    const dark = (cell, y) => data[(y * strip.width + cell * CELL + CELL / 2) * 4] < 128;
    /** The page itself is seen there, under the picture. */
    const clear = (y) => data[(y * strip.width + CELL / 2) * 4 + 3] === 0;
    const tops = [];
    const seen = [];
    let covered = 0;
    let old = 0;
    /** A line of the page says how far that is scrolled, by where it is. */
    const see = (row, y, isCopy) => {
      const place = probe.places ? probe.places[row] : row * ROW;
      if (place === undefined) old++;
      else {
        tops.push(place - y + HEADER);
        seen.push({ y, isCopy, top: place - y });
      }
      covered += Math.min(ROW, last - y);
    };
    const first = HEADER + 2;
    const last = height - DOCK - 2;
    for (let y = first + 1; y < last; y++) {
      // The clock goes from white to black where a line begins.
      if (!dark(0, y) || dark(0, y - 1)) continue;
      const at = Math.min(y + 12, last - 1);
      if (clear(y) || clear(at)) continue;
      let row = 0;
      let parity = 0;
      for (let bit = 0; bit < 12; bit++)
        if (dark(1 + bit, at)) {
          row |= 1 << bit;
          parity ^= 1;
        }
      if (dark(13, at) === (parity === 1)) continue;
      see(row, y, false);
    }
    if (Array.from({ length: last - first }, (_, y) => first + y).some(clear))
      for (const { row, y } of replayed(height)) {
        // Of a few pixels at the end of the picture nobody can tell a line.
        if (y <= first || y >= last || !clear(y) || !clear(Math.min(y + 8, last - 1))) continue;
        see(row, y, true);
      }
    const pixel = (x, y) => [
      ...data.slice((y * strip.width + x) * 4, (y * strip.width + x) * 4 + 3),
    ];
    const near = (a, b) => a.every((value, index) => Math.abs(value - b[index]) < 40);
    const header = [240, 192, 144];
    let smeared = 0;
    for (const y of [6, 20, 34, HEADER - 3]) if (!near(pixel(40, y), header)) smeared++;
    for (const y of [height - 96, height - 60, height - 20])
      if (!near(pixel(40, y), [144, 192, 240])) smeared++;
    let astray = 0;
    const button = height - BUTTON.bottom - BUTTON.height;
    for (let y = 0; y < height; y++) {
      if (y > HEADER + 2 && near(pixel(40, y), header)) astray++;
      const placed = y > button - 3 && y < button + BUTTON.height + 2;
      if (!placed && near(pixel(BUTTON.x - LEFT, y), [255, 0, 255])) astray++;
    }
    seen.sort((a, b) => a.y - b.y);
    const sorted = [...tops].sort((a, b) => a - b);
    const top = sorted[sorted.length >> 1];
    return {
      top,
      // Lines of the picture that disagree about where the page is, and those that it has no longer.
      torn: tops.filter((value) => Math.abs(value - top) > 2).length,
      old,
      // How far apart the page and its picture are where they meet.
      seam: Math.max(
        0,
        ...seen.map((one, nth) => {
          const next = seen[nth + 1];
          return next && next.isCopy !== one.isCopy ? Math.abs(next.top - one.top) : 0;
        }),
      ),
      covered: Math.min(1, (covered + ROW) / (last - first)),
      // The header or the composer not where it belongs, and rows of the header or button elsewhere.
      smeared,
      astray,
    };
  };
  const size = () => {
    const canvas = document.querySelector("canvas.px-canvas");
    if (!canvas || !canvas.width) return null;
    const box = canvas.getBoundingClientRect();
    return { canvas, width: Math.round(box.width), height: Math.round(box.height), box };
  };
  /** What the canvas shows now, and the colour of a point of it (a CSS pixel of the page). */
  probe.read = (point) => {
    const at = size();
    if (!at) return null;
    const { canvas, width, height } = at;
    const picture = read(canvas, canvas.width, canvas.height, width, height);
    if (point) {
      const scale = canvas.width / width;
      strip.width = strip.height = 1;
      ink.drawImage(canvas, point.x * scale, point.y * scale, 1, 1, 0, 0, 1, 1);
      picture.color = [...ink.getImageData(0, 0, 1, 1).data.slice(0, 3)];
    }
    return picture;
  };
  probe.place = () => {
    const at = size();
    return (
      at && {
        x: at.box.left,
        y: at.box.top,
        width: at.width,
        height: at.height,
        pixels: at.canvas.width,
      }
    );
  };

  probe.replayed = () => {
    const [{ row, y }] = replayed(innerHeight);
    const fitted = page().querySelectorAll("[data-mirror-bar]").length;
    return { top: row * ROW - y + HEADER, fitted };
  };

  if (window.VideoDecoder) {
    const NativeDecoder = window.VideoDecoder;
    const seqs = [];
    window.VideoDecoder = class extends NativeDecoder {
      constructor(init) {
        seqs.length = 0;
        super({
          ...init,
          output(frame) {
            const entry = { at: now(), seq: seqs.shift() };
            const at = size();
            if (probe.watching && at)
              Object.assign(
                entry,
                read(frame, frame.displayWidth, frame.displayHeight, at.width, at.height),
              );
            probe.decoded.push(entry);
            init.output(frame);
          },
        });
      }
      decode(chunk) {
        seqs.push(probe.got.findLast((message) => message.seq !== undefined)?.seq);
        super.decode(chunk);
      }
    };
  }

  /** Follows the canvas: one entry for each frame of the screen in which it was painted. */
  probe.watch = (point) => {
    probe.watching = true;
    probe.point = point;
    probe.sent = [];
    probe.decoded = [];
    probe.shown = [];
    probe.events = [];
    const run = (probe.run = {});
    const frame = () => {
      if (probe.run !== run) {
        sizes.disconnect();
        return ruler.remove();
      }
      const picture = probe.read(probe.point);
      if (picture) probe.shown.push({ at: now(), ...picture });
      requestAnimationFrame(after);
    };
    // After the page's own callbacks of the frame, and before what comes with the next message: only that is
    // seen. A box that gets another size is told of just then.
    const ruler = document.documentElement.appendChild(document.createElement("i"));
    ruler.style.cssText = "position:fixed;height:0";
    const after = () => (ruler.style.width = ruler.style.width === "1px" ? "2px" : "1px");
    const sizes = new ResizeObserver(frame);
    sizes.observe(ruler);
  };
  probe.stop = () => {
    probe.run = undefined;
    probe.watching = false;
    const { sent, decoded, shown, events } = probe;
    return { sent, decoded, shown, events, got: probe.got };
  };
  for (const type of ["mousedown", "wheel", "touchstart", "touchmove", "touchend"])
    window.addEventListener(
      type,
      (event) => {
        if (!probe.watching) return;
        const point = event.touches?.[0] ?? event.changedTouches?.[0] ?? event;
        probe.events.push({
          at: performance.timeOrigin + event.timeStamp,
          type,
          y: point.clientY,
          ...(type === "wheel" ? { dy: event.deltaY } : {}),
        });
      },
      { capture: true, passive: true },
    );
})();
