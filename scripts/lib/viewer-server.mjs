// The built viewer on a free port of 127.0.0.1, for the smokes that play the gateway themselves:
// the one session's API answer is here, its WebSocket is the smoke's.
import { createServer } from "node:http";
import { sendJson, serveViewerFile, viewerDist } from "../viewer-dist.mjs";

/**
 * @param {string} label the session's name in the workbench
 * @param {Record<string, string>} [pages] HTML pages of the smoke's own, by path
 */
export async function serveViewer(label, pages = {}) {
  const root = viewerDist();
  const server = createServer(async (request, response) => {
    const { pathname } = new URL(request.url, "http://fixture");
    if (pathname === "/api/client/session")
      sendJson(response, { sid: "client-1", label, sharedAccount: true });
    else if (pages[pathname] !== undefined)
      response.writeHead(200, { "content-type": "text/html" }).end(pages[pathname]);
    // Any failure to read a file is a 404 here.
    else await serveViewerFile(root, pathname, response).catch(() => response.writeHead(404).end());
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  return { server, origin: `http://127.0.0.1:${server.address().port}` };
}
