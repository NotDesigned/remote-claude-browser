// Where the scrollers of a page are, frame by frame: runs in the fixture's own page and frame
// (scripts/fixtures/scroll/*.html) and in the workbench (scripts/scroll-smoke.mts), whose replay
// shows the same elements. `window.scrollProbe` is the smoke's access to it.
//
// What counts is what a person sees move: `moved` is how far the blocks ([data-m]) in sight went up
// (down is negative) since the frame before, whatever the scroll position says. A frame is read
// once it is painted: what a script puts right before that is seen by nobody.
(() => {
  const now = () => performance.timeOrigin + performance.now();
  const probe = {
    now,
    /** [name, { frames, selector, axis }]: the frames to go through, and the scroller in there. */
    watched: [],
    /** name -> [at, position, furthest position, moved, block in sight, its top, read at][] */
    frames: {},
    /** Scrolls written by a script of this page: { at, name, from, to, sees }. */
    own: [],
    /** Clicks this page got. */
    pressed: 0,
  };
  window.scrollProbe = probe;

  const last = new Map();
  /** The document a scroller is in, or null while a frame on the way there is missing. */
  probe.documentOf = (path, root = document) => {
    let doc = root;
    for (const frame of path) doc = doc?.querySelector(frame)?.contentDocument ?? null;
    return doc;
  };
  const read = (name, { path, selector, axis = "y" }, root, at) => {
    const doc = probe.documentOf(path, root);
    const scroller = selector === null ? doc?.scrollingElement : doc?.querySelector(selector);
    if (!scroller) return;
    const sideways = axis === "x";
    const position = sideways ? scroller.scrollLeft : scroller.scrollTop;
    const furthest = sideways
      ? scroller.scrollWidth - scroller.clientWidth
      : scroller.scrollHeight - scroller.clientHeight;
    const before = last.get(name);
    const seen = new Map();
    let moved = before === undefined ? 0 : position - before.position;
    let block = "";
    let top = 0;
    if (!sideways) {
      const box =
        selector === null
          ? { top: 0, bottom: doc.defaultView.innerHeight }
          : scroller.getBoundingClientRect();
      const blocks = scroller.querySelectorAll("[data-m]");
      const topOf = (element) => element.getBoundingClientRect().top - box.top;
      // The first in sight: they stand one below the other, thousands of them.
      let first = 0;
      for (let end = blocks.length; first < end;) {
        const middle = (first + end) >> 1;
        if (blocks[middle].getBoundingClientRect().bottom > box.top) end = middle;
        else first = middle + 1;
      }
      for (let at = first; at < blocks.length && topOf(blocks[at]) < box.bottom - box.top; at += 1)
        seen.set(blocks[at].dataset.m, { element: blocks[at], top: topOf(blocks[at]) });
      if (seen.size > 0) [block, { top }] = seen.entries().next().value;
      const shifts = [];
      let again;
      for (const [name, known] of before?.seen ?? []) {
        let { element } = known;
        // A page built anew has other elements for the same.
        if (!element.isConnected || element.ownerDocument !== doc) {
          again ??= new Map(Array.from(blocks, (block) => [block.dataset.m, block]));
          element = again.get(name);
        }
        if (element !== undefined) shifts.push(known.top - topOf(element));
      }
      if (shifts.length > 0) moved = shifts.sort((a, b) => a - b)[shifts.length >> 1];
    }
    last.set(name, { position, seen });
    const round = (value) => Math.round(value * 10) / 10;
    (probe.frames[name] ??= []).push([
      round(at),
      round(position),
      round(furthest),
      round(moved),
      block,
      round(top),
      round(now()),
    ]);
  };
  /** Starts anew. `root` gives the document to look in, which a rebuild replaces. */
  probe.start = (watched, root = () => document) => {
    probe.watched = watched;
    probe.frames = {};
    probe.own = [];
    probe.pressed = 0;
    last.clear();
    if (probe.running) return;
    probe.running = true;
    const painted = new MessageChannel();
    // What is scrolled is where it was when the frame was begun, however late it is made.
    painted.port1.onmessage = ({ data: at }) => {
      const doc = root();
      if (doc !== null) for (const [name, where] of probe.watched) read(name, where, doc, at);
    };
    const frame = (time) => {
      painted.port2.postMessage(performance.timeOrigin + time);
      requestAnimationFrame(frame);
    };
    requestAnimationFrame(frame);
  };
})();
