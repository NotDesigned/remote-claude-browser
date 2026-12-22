import { request, type IncomingHttpHeaders, type IncomingMessage } from "node:http";
import { Readable } from "node:stream";
import { ignoreLateSocketErrors } from "../net/late-errors";
import { CpaError, type CpaInstance } from "./store";

export interface CpaRequest {
  method: string;
  path: string;
  headers?: IncomingHttpHeaders;
  body?: Readable | Buffer | string;
  /** Ends the request, and an answer still on its way. */
  signal?: AbortSignal;
}
type InstanceStatus = "running" | "stopped" | "missing";
export interface CpaDriver {
  ensure(instance: CpaInstance, proxyUrl: string): Promise<void>;
  stop(instance: CpaInstance): Promise<void>;
  remove(instance: CpaInstance): Promise<void>;
  status(instance: CpaInstance): Promise<InstanceStatus>;
  request(instance: CpaInstance, input: CpaRequest): Promise<IncomingMessage>;
}

export async function responseJson(response: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let length = 0;
  for await (const chunk of response) {
    length += chunk.length;
    if (length > 4 * 1024 * 1024) {
      response.destroy();
      throw new CpaError(502, "CPA_RESPONSE", "CPA 管理响应过大");
    }
    chunks.push(Buffer.from(chunk));
  }
  if (!response.statusCode || response.statusCode >= 400)
    throw new CpaError(502, "CPA_UPSTREAM", "CPA 操作失败，请检查实例状态");
  return JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>;
}

/**
 * How long the broker may take over each of its own steps. They run one at a time, and stopping a
 * user's instance also holds the workspace lock, so one that never answers must not be waited for.
 */
const BROKER_TIMEOUT_MS = {
  /** May create or replace the container, then waits up to 30 s for it to be ready. */
  ensure: 180_000,
  stop: 60_000,
  remove: 60_000,
  status: 10_000,
};

export function createCpaBrokerDriver(
  socketPath: string,
  {
    timeoutMs = (step) => BROKER_TIMEOUT_MS[step],
  }: {
    timeoutMs?(step: keyof typeof BROKER_TIMEOUT_MS): number;
  } = {},
): CpaDriver {
  const send = (path: string, input: Omit<CpaRequest, "path">): Promise<IncomingMessage> =>
    new Promise((resolve, reject) => {
      const { method, headers, signal, body } = input;
      const req = request({ socketPath, path, method, headers, signal }, resolve);
      ignoreLateSocketErrors(req);
      req.on("error", () => reject(new CpaError(503, "CPA_BROKER", "CPA 运行服务暂不可用")));
      if (body instanceof Readable) {
        body.once("error", (error) => req.destroy(error));
        body.pipe(req);
      } else req.end(body);
    });
  const own = async (
    step: keyof typeof BROKER_TIMEOUT_MS,
    method: string,
    path: string,
    body?: unknown,
  ) =>
    responseJson(
      await send(`/instances/${path}`, {
        method,
        signal: AbortSignal.timeout(timeoutMs(step)),
        ...(body === undefined
          ? {}
          : { headers: { "content-type": "application/json" }, body: JSON.stringify(body) }),
      }),
    );
  return {
    async ensure(instance, proxyUrl) {
      await own("ensure", "POST", `${instance.id}/ensure`, {
        apiKey: instance.apiKey,
        managementKey: instance.managementKey,
        proxyUrl,
      });
    },
    async stop(instance) {
      await own("stop", "POST", `${instance.id}/stop`, {});
    },
    async remove(instance) {
      await own("remove", "DELETE", instance.id);
    },
    async status(instance) {
      const { status } = await own("status", "GET", instance.id);
      if (status !== "running" && status !== "stopped" && status !== "missing")
        throw new CpaError(502, "CPA_RESPONSE", "CPA 运行服务返回了未知状态");
      return status;
    },
    request(instance, input) {
      return send(
        `/instances/${instance.id}/request?path=${encodeURIComponent(input.path)}`,
        input,
      );
    },
  };
}
