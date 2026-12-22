import { createServer, request as httpRequest, type Server } from "node:http";
import { mkdtemp, rm } from "node:fs/promises";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Fastify from "fastify";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createCpaBrokerDriver, type CpaRequest } from "./broker-client";
import { registerCpaInferenceRoutes } from "./routes";
import type { CpaRuntime } from "./runtime";
import type { CpaInstance } from "./store";

const instance = { id: "cpa-1", apiKey: "key" } as CpaInstance;
const cleanups: (() => Promise<unknown> | unknown)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function broker(answer: Parameters<typeof createServer>[1]): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), "cpa-broker-client-"));
  cleanups.push(() => rm(directory, { recursive: true, force: true }));
  const path = join(directory, "broker.sock");
  const server: Server = createServer(answer);
  await new Promise<void>((done) => server.listen(path, done));
  cleanups.push(() => {
    server.closeAllConnections();
    return new Promise((done) => server.close(done));
  });
  return path;
}

describe("CPA broker client", () => {
  it("gives up on a broker that does not answer, which would hold every CPA change", async () => {
    const socketPath = await broker(() => {});
    const driver = createCpaBrokerDriver(socketPath, { timeoutMs: () => 30 });
    await expect(driver.status(instance)).rejects.toMatchObject({ code: "CPA_BROKER" });
    await expect(driver.stop(instance)).rejects.toMatchObject({ code: "CPA_BROKER" });
  });

  it("gives up on an answer that stops halfway", async () => {
    const socketPath = await broker((_request, response) => {
      response.writeHead(200, { "content-type": "application/json" });
      response.write('{"status":');
    });
    const driver = createCpaBrokerDriver(socketPath, { timeoutMs: () => 30 });
    await expect(driver.status(instance)).rejects.toThrow();
  });

  it("stops an inference request when its caller hangs up before the answer", async () => {
    const taken = vi.fn<(input: CpaRequest) => void>();
    const stopped = vi.fn();
    const app = Fastify();
    cleanups.push(() => app.close());
    registerCpaInferenceRoutes(app, {
      inference: () => instance,
      driver: {
        request: (_instance: CpaInstance, input: CpaRequest) =>
          new Promise((_resolve, reject) => {
            taken(input);
            input.signal?.addEventListener("abort", () => {
              stopped();
              reject(new Error("aborted"));
            });
          }),
      },
    } as unknown as CpaRuntime);
    await app.listen({ host: "127.0.0.1", port: 0 });
    const caller = httpRequest({
      host: "127.0.0.1",
      port: (app.server.address() as AddressInfo).port,
      path: "/v1/messages",
      method: "POST",
      headers: { "content-type": "application/json" },
    });
    caller.on("error", () => {});
    caller.end("{}");
    await vi.waitFor(() => expect(taken).toHaveBeenCalled());
    caller.destroy();
    await vi.waitFor(() => expect(stopped).toHaveBeenCalled());
  });
});
