// Loaded into the gateway of scripts/response-bench.mts and picture-bench.mts (node --import), never
// into a real one: when the gateway's commands to Chromium leave, when its input is answered and when
// the page's messages come in, read off the debugging pipe; the other programs it starts, and how
// busy the event loop is. The bench collects them over HTTP on RESPONSE_PROBE_PORT, and collecting
// starts the next count.
import childProcess from "node:child_process";
import { createServer } from "node:http";
import { syncBuiltinESMExports } from "node:module";
import { monitorEventLoopDelay, performance } from "node:perf_hooks";

/** Text of the fixture page that says which action a change answers (response/page.html). */
const MARKER = /rb~\d+~/;
const MAX_EVENTS = 50_000;

let events = [];
const note = (event) => {
  if (events.length < MAX_EVENTS) events.push({ at: performance.now(), ...event });
};

/** A command as puppeteer writes it: {"method":…,"params":{…},"id":…,"sessionId":…}. */
function sent(text) {
  const method = /^\{"method":"([\w.]+)"/.exec(text.slice(0, 120))?.[1];
  if (method === undefined) return;
  const detail =
    method.startsWith("Input.") || method.startsWith("Runtime.")
      ? /\\?"(?:type|cmd)\\?":\\?"([\w-]+)/.exec(text.slice(0, 2_000))?.[1]
      : undefined;
  note({ kind: "command", method, ...(detail === undefined ? {} : { detail }) });
  if (!method.startsWith("Input.")) return;
  const id = /"id":(\d+)(?:,"sessionId":"\w+")?\}\0?$/.exec(text.slice(-100))?.[1];
  if (id !== undefined) waiting.set(id, method);
}
/** Input commands Chromium has not answered yet: it does once the page has handled them. */
const waiting = new Map();

/** One message from Chromium: only the page's own (the recorder's binding) are kept. */
function received(parts) {
  const head = Buffer.concat(parts.map((part) => part.subarray(0, 400)))
    .subarray(0, 400)
    .toString("latin1");
  const id = /^\{"id":(\d+),/.exec(head)?.[1];
  if (id !== undefined && waiting.has(id)) {
    note({ kind: "answer", method: waiting.get(id) });
    waiting.delete(id);
    return;
  }
  if (!head.startsWith('{"method":"Runtime.bindingCalled"')) return;
  const chunk = /"M2\|(\d+\|\d+)\|(\d+)\|(\d+)\|/.exec(head);
  if (chunk === null) return;
  let marker;
  for (const part of parts) {
    const found = part.indexOf("rb~");
    if (found < 0) continue;
    marker = MARKER.exec(part.toString("latin1", found, found + 24))?.[0];
    if (marker !== undefined) break;
  }
  note({
    kind: "page",
    message: chunk[1],
    last: Number(chunk[2]) === Number(chunk[3]) - 1,
    bytes: parts.reduce((sum, part) => sum + part.length, 0),
    ...(marker === undefined ? {} : { marker }),
  });
}

/** Messages on the pipe end with a zero byte. */
function splitter() {
  let parts = [];
  return (chunk) => {
    let start = 0;
    for (let end = chunk.indexOf(0); end >= 0; end = chunk.indexOf(0, start)) {
      received([...parts, chunk.subarray(start, end)]);
      parts = [];
      start = end + 1;
    }
    if (start < chunk.length) parts.push(chunk.subarray(start));
  };
}

const { spawn, execFile } = childProcess;
childProcess.execFile = (...args) => {
  note({ kind: "program", method: String(args[0]).split("/").at(-1) });
  return execFile(...args);
};
childProcess.spawn = (...args) => {
  const child = spawn(...args);
  note({ kind: "program", method: String(args[0]).split("/").at(-1) });
  const [, , , toBrowser, fromBrowser] = child.stdio ?? [];
  if (!toBrowser?.write || !fromBrowser?.on) return child;
  const write = toBrowser.write.bind(toBrowser);
  toBrowser.write = (data, ...rest) => {
    if (typeof data === "string" && data.length > 1) sent(data);
    return write(data, ...rest);
  };
  // Before the gateway's own listener, and only once it reads: an earlier one would lose data.
  const on = fromBrowser.on.bind(fromBrowser);
  let watched = false;
  fromBrowser.on = (name, listener) => {
    if (name === "data" && !watched) {
      watched = true;
      on("data", splitter());
    }
    return on(name, listener);
  };
  return child;
};
syncBuiltinESMExports();

/** performance.now() to the wall clock, which all the bench's processes share. */
function clock() {
  let offset = -Infinity;
  for (const end = performance.now() + 3; performance.now() < end;)
    offset = Math.max(offset, Date.now() - performance.now());
  return offset;
}

const delays = monitorEventLoopDelay({ resolution: 5 });
delays.enable();
let since = performance.eventLoopUtilization();
createServer((_request, response) => {
  const used = performance.eventLoopUtilization(since);
  const offset = clock();
  response.setHeader("content-type", "application/json");
  response.end(
    JSON.stringify({
      events: events.map((event) => ({ ...event, at: event.at + offset })),
      active: used.active,
      idle: used.idle,
      longest: Math.max(0, delays.max / 1e6 - 5),
    }),
  );
  events = [];
  delays.reset();
  since = performance.eventLoopUtilization();
})
  .listen(Number(process.env.RESPONSE_PROBE_PORT), "127.0.0.1")
  .unref();
