import { connect as connectSocket } from "node:net";
import type { ConnectionTransport } from "puppeteer-core";
import { chromiumLaunchArgs, connectBrowserTransport, type LaunchOpts } from "./launch";
import { withDeadline } from "../deadline";
import { runtimeRequest } from "../egress/runtime-client";
import type { ExitMetadata } from "@mirror/protocol";
import { recordPhases, timed } from "../timing";

/** What puppeteer gives a browser it starts itself; one that is connected to gets three minutes. */
const START_TIMEOUT_MS = 30_000;

export async function pipeTransport(path: string): Promise<ConnectionTransport> {
  const socket = connectSocket(path);
  await new Promise<void>((resolve, reject) => {
    socket.once("connect", resolve);
    socket.once("error", reject);
  });
  const transport: ConnectionTransport = {
    send(message) {
      socket.write(message + "\0");
    },
    close() {
      socket.destroy();
    },
  };
  let pending = "";
  socket.setEncoding("utf8");
  socket.on("data", (chunk: string) => {
    // Only the chunk is searched: a message may be many megabytes long.
    const [rest, ...next] = chunk.split("\0");
    pending += rest;
    for (const start of next) {
      const message = pending;
      pending = start;
      transport.onmessage?.(message);
    }
  });
  socket.on("close", () => transport.onclose?.());
  return transport;
}

/** Starts the profile's exit network and its lookup, ahead of launchBrokerBrowser. */
export async function prepareBrokerBrowser(id: string, node: unknown): Promise<void> {
  await runtimeRequest(`/browsers/${id}/prepare`, "POST", { node });
}

/** Closes the profile's browser, or removes its prepared exit when it has none. */
export async function stopBrokerBrowser(id: string): Promise<void> {
  await runtimeRequest(`/browsers/${id}`, "DELETE");
}

/**
 * `timeZone`, the zone the exit had last time, lets the runtime start the browser while it looks
 * the exit up again; the browser it answers with always has the zone the lookup found.
 */
export async function launchBrokerBrowser(
  id: string,
  node: unknown,
  opts: LaunchOpts,
  timeZone?: string,
) {
  const started = await runtimeRequest<
    ExitMetadata & { socketPath: string; proxyUrl: string; phases?: unknown }
  >(`/browsers/${id}/start`, "POST", {
    node,
    ...(timeZone === undefined ? {} : { timeZone }),
    options: {
      userDataDir: opts.userDataDir,
      engine: opts.engine,
      ...(opts.claudeExtension ? { claudeExtension: true } : {}),
      args: chromiumLaunchArgs(opts.args, {
        headful: opts.headful,
        enableExtensions: opts.enableExtensions,
      }),
      env: opts.env,
    },
  });
  recordPhases("broker-", started.phases);
  const stop = () => stopBrokerBrowser(id);
  try {
    const browser = await timed("cdp", async () =>
      withDeadline(
        connectBrowserTransport(await pipeTransport(started.socketPath)),
        START_TIMEOUT_MS,
        "The browser does not answer",
      ),
    );
    const close = browser.close.bind(browser);
    browser.close = async () => {
      try {
        await close();
      } finally {
        await stop();
      }
    };
    browser.kill = async () => {
      await stop();
    };
    return {
      browser,
      proxyUrl: started.proxyUrl,
      timeZone: started.timeZone,
      exitCity: started.exitCity,
      exitCountry: started.exitCountry,
      exitIp: started.exitIp,
      checkedAt: started.checkedAt,
    };
  } catch (error) {
    await stop();
    throw error;
  }
}
