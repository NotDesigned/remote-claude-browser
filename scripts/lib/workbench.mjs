// What the UI smokes and the gallery run in: the built viewer on 127.0.0.1, with fake services
// behind it (fake-*.mjs beside this file). Nothing here reaches a real server or account.
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { sendJson, serveViewerFile, viewerDist } from "../viewer-dist.mjs";

const require = createRequire(new URL("../../packages/gateway/package.json", import.meta.url));
const { WebSocketServer } = require("ws");

export const ADMIN = { id: "admin", username: "admin", role: "admin" };
export const READER = { id: "reader", username: "reader", role: "user" };

/** Whose page asks: the administrator's, unless it carries the cookie fixture-role=user. */
export function signedInAs(request) {
  return request.headers.cookie?.includes("fixture-role=user") ? READER : ADMIN;
}

/** What every page asks for. */
function basics(url, request, response) {
  const { pathname } = url;
  if (pathname === "/api/me") return sendJson(response, { user: signedInAs(request) });
  if (pathname.endsWith("/theme")) return sendJson(response, { theme: "auto", applied: true });
  if (pathname.endsWith("/downloads")) return sendJson(response, []);
  if (pathname === "/logout") return response.writeHead(204).end();
  if (pathname === "/gate")
    return response.writeHead(200, { "content-type": "text/html" }).end("<h1>登录</h1>");
  if (pathname.startsWith("/api/")) return sendJson(response, {}, 404);
}

/**
 * `services` are asked in order, `(url, request, response)`, until one returns something truthy:
 * it has answered. A WebSocket whose address `accepts` goes to `connected(socket, url)`.
 */
export async function startWorkbench({
  services = [],
  pageHeaders = {},
  accepts = () => false,
  connected = () => {},
}) {
  const root = viewerDist();
  const errors = [];
  const server = createServer(async (request, response) => {
    try {
      const url = new URL(request.url, "http://fixture.test");
      for (const service of [...services, basics])
        if (await service(url, request, response)) return;
      // Decoded before serveViewerFile resolves it, so its guard sees the decoded path.
      const path = decodeURIComponent(url.pathname);
      await serveViewerFile(root, path, response, path === "/" ? pageHeaders : {});
    } catch (error) {
      errors.push(String(error));
      if (response.headersSent) response.end();
      else sendJson(response, { error: "Fixture failure" }, 500);
    }
  });
  const wss = new WebSocketServer({ noServer: true });
  server.on("upgrade", (request, socket, head) => {
    const url = new URL(request.url, "http://fixture.test");
    if (url.pathname !== "/ws" || !accepts(url)) return socket.destroy();
    wss.handleUpgrade(request, socket, head, (client) => connected(client, url));
  });
  await new Promise((done) => server.listen(0, "127.0.0.1", done));
  return {
    origin: `http://127.0.0.1:${server.address().port}`,
    /** What failed on this side; a smoke expects nothing. */
    errors,
    sockets: wss.clients,
    async close() {
      for (const socket of wss.clients) socket.terminate();
      await new Promise((done) => wss.close(done));
      server.closeAllConnections();
      await new Promise((done) => server.close(done));
    },
  };
}
