import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import WebSocket from "ws";
import { afterEach, expect, it, vi } from "vitest";
import { createWsServer, KEEPALIVE_MS, type WsServer } from "./server";
import { atMost, closedBy, micLine, span, viewerLog } from "./viewer-log";

const PHONE = "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) Mobile/15E148 Safari/604.1";

let stop: (() => Promise<void>) | undefined;
afterEach(async () => {
  vi.useRealTimers();
  await stop?.();
  stop = undefined;
});

async function gateway() {
  const server = createServer();
  const lines: string[] = [];
  const wsServer: WsServer = createWsServer({
    server,
    sessionForRequest: () => "s1",
    hubsForSession: () => [],
    replaceSessionOnConnect: true,
    log: (line) => void lines.push(line),
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  stop = async () => {
    await wsServer.close();
    await new Promise((resolve) => server.close(resolve));
  };
  const open = async (key: string, params = "", options: WebSocket.ClientOptions = {}) => {
    const socket = new WebSocket(
      `ws://127.0.0.1:${port}/ws?connectionKey=${key}${params}`,
      options,
    );
    await new Promise((resolve) => socket.once("open", resolve));
    return socket;
  };
  /** What the lines say after the time a connection lasted. */
  const ended = async (count: number) => {
    await vi.waitFor(() => expect(lines).toHaveLength(count));
    return lines[count - 1]!.replace(/\d+\.\d s/, "TIME");
  };
  return { wsServer, open, lines, ended };
}

it("says how each connection ended, and how many did in the last hour", async () => {
  const { wsServer, open, ended } = await gateway();
  const closed = await open("a");
  closed.close(1001);
  expect(await ended(1)).toBe(
    "viewer: s1 computer TIME, the page was closed or loaded again (1 in the last hour)",
  );
  const broken = await open("a", "", { headers: { "user-agent": PHONE } });
  broken.terminate();
  expect(await ended(2)).toBe("viewer: s1 phone TIME, the link broke (2 in the last hour)");

  await open("a");
  await open("a");
  expect(await ended(3)).toContain("the page connected again (3 in");
  await open("b");
  expect(await ended(4)).toContain("another page took over (4 in");
  const rude = await open("b");
  expect(await ended(5)).toContain("the page connected again");
  rude.send("not json");
  expect(await ended(6)).toContain("invalid message");
  await open("b");
  wsServer.closeSession("s1", undefined, "the sign-in ended");
  expect(await ended(7)).toContain("the sign-in ended (7 in");
});

it("tells a viewer that the gateway stops, and says so", async () => {
  const { wsServer, open, ended } = await gateway();
  const code = new Promise((resolve) => void open("a").then((s) => s.once("close", resolve)));
  await vi.waitFor(() => expect(wsServer.webSocketServer.clients.size).toBe(1));
  await stop!();
  stop = undefined;
  expect(await code).toBe(1012);
  expect(await ended(1)).toContain("the gateway stops");
});

it("tells a link that went dead from one that was closed", async () => {
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
  const { open, ended } = await gateway();
  const silent = await open("a", "", { autoPong: false });
  let pings = 0;
  silent.on("ping", () => (pings += 1));
  for (const round of [1, 2, 3]) {
    await vi.advanceTimersByTimeAsync(KEEPALIVE_MS);
    if (round < 3) await vi.waitFor(() => expect(pings).toBe(round));
  }
  expect(await ended(1)).toContain("no answer to pings");
});

it("writes down what the page says of a loss, and nothing it could make up", async () => {
  const { open, lines } = await gateway();
  await open("a", "&lost=silent.3200.4");
  expect(lines).toEqual(["viewer: s1 back after 3.2 s, 4 tries, lost by: silent"]);
  await open("b", `&lost=${encodeURIComponent("x\nviewer: s2 forged.1.1")}`);
  await vi.waitFor(() => expect(lines).toHaveLength(2));
  expect(lines[1]).toContain("another page took over");
});

it("counts an hour, and per session", () => {
  let now = 0;
  const lines: string[] = [];
  const log = viewerLog(
    (line) => void lines.push(line),
    () => now,
  );
  const end = (sessionId: string) =>
    log.ended({ sessionId, phone: false, startedAt: now }, closedBy(1006, ""));
  end("a");
  now += 59 * 60_000;
  end("a");
  end("b");
  now += 2 * 60_000;
  end("a");
  expect(lines.map((line) => /\((\d+) in/.exec(line)![1])).toEqual(["1", "2", "1", "2"]);
});

it("names what a close code means", () => {
  expect(closedBy(1000, "hidden for too long")).toBe("the page: hidden for too long");
  expect(closedBy(1000, "<b>")).toBe("the page: done");
  expect(closedBy(1005, "")).toBe("the page closed it");
  expect(closedBy(1009, "")).toBe("code 1009");
  expect([span(400), span(12_000), span(60 * 60_000)]).toEqual(["0.4 s", "12 s", "60 min"]);
});

it("says how a capture of the microphone went, and nothing that is not of the kind", () => {
  const report = {
    ...{ isOn: false, seconds: 12, frames: 140, held: 3, level: "quiet", renewed: 1 },
    ...{ context: "running", rate: 48_000, route: "webrtc" },
  };
  expect(micLine("client-1", report)).toBe(
    "voice: client-1 microphone was on for 12 s, 140 frames, quiet, 3 held back, renewed 1×, " +
      "context running at 48000 Hz, sound by webrtc",
  );
  const failed = { route: "direct", loopback: { ice: "checking", sender: 1, receiver: 0 } };
  expect(micLine("client-1", { ...report, ...failed })).toMatch(
    /sound by direct, WebRTC checking with 1 and 0 addresses$/,
  );
  const told = { ...failed, loopback: { ice: "my name", sender: "1", receiver: 1e99 } };
  expect(micLine("client-1", { ...report, ...told })).toMatch(
    /WebRTC \? with \? and \? addresses$/,
  );
  expect(micLine("client-1", { ...report, breaks: 4 })).toMatch(
    /sound by webrtc, which broke off 4×$/,
  );
  const nothing = (is: string) =>
    `voice: client-1 microphone ${is} on for ? s, ? frames, ?, ? held back, renewed ?×, ` +
    "context ? at ? Hz, sound by ?";
  const other = { isOn: true, seconds: "1\n2", level: "what I said", route: ["webrtc"] };
  expect(micLine("client-1", other)).toBe(nothing("is"));
  expect(micLine("client-1", null)).toBe(nothing("was"));
});

it("writes no more than some lines a minute for a session, however many its page sends", () => {
  const lines: string[] = [];
  let at = 0;
  const log = atMost(
    3,
    (line) => lines.push(line),
    () => at,
  );
  for (let line = 0; line < 100; line++) log("a", `a ${line}`);
  log("b", "b");
  expect(lines).toEqual(["a 0", "a 1", "a 2", "b"]);
  at = 61_000;
  log("a", "a later");
  expect(lines.at(-1)).toBe("a later");
});
