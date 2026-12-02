import { spawn } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";

// geoDelay (milliseconds, optional) stands for a real exit lookup's round trips through a node.
const [listen, proxyPort, webPort, geoDelay = "0"] = process.argv.slice(2);
/** The real ProseMirror composer (scripts/fixtures), copied in beside this script. */
const COMPOSER_SCRIPT = "/tmp/prosemirror-composer.js";
writeFileSync(
  "/tmp/smoke-exit.json",
  JSON.stringify({
    log: { loglevel: "warning", access: "none" },
    inbounds: [{ listen, port: Number(proxyPort), protocol: "socks", settings: { udp: true } }],
    outbounds: [{ protocol: "freedom" }],
  }),
);
const proxy = spawn("xray", ["run", "-config", "/tmp/smoke-exit.json"], { stdio: "inherit" });
const server = createServer({ maxHeaderSize: 128 * 1024 }, (request, reply) => {
  const url = new URL(request.url, "http://fixture.test");
  // ?n= marks one visit, so a check reads this page and not the one shown before it.
  const nonce = (url.searchParams.get("n") ?? "").replace(/[^a-z0-9]/gi, "");
  const nonceTag = nonce ? `<p id="nonce">${nonce}</p>` : "";
  if (url.pathname === "/geo") {
    setTimeout(() => {
      reply.writeHead(200, { "content-type": "application/json" }).end(
        JSON.stringify({
          ip: "203.0.113.21",
          city: "Tokyo",
          country: "Japan",
          timezone: { id: "Asia/Tokyo" },
        }),
      );
    }, Number(geoDelay));
  } else if (url.pathname === "/prosemirror-composer.js" && existsSync(COMPOSER_SCRIPT)) {
    reply
      .writeHead(200, { "content-type": "text/javascript; charset=utf-8" })
      .end(readFileSync(COMPOSER_SCRIPT));
  } else if (url.pathname === "/cookies/set") {
    // ?value= names the cookie's value, so a check can tell apart where it was set.
    const value = (url.searchParams.get("value") ?? "first").replace(/[^a-z]/g, "");
    const location = nonce ? `/cookies?n=${nonce}` : "/cookies";
    reply.writeHead(302, { "set-cookie": `mirror=${value}; Path=/`, location }).end();
  } else if (url.pathname === "/whoami") {
    // Where the browser's request came from, as the exit's far side sees it.
    const text = JSON.stringify({
      address: request.socket.remoteAddress,
      userAgent: request.headers["user-agent"],
      language: request.headers["accept-language"],
    })
      .replaceAll("&", "&amp;")
      .replaceAll("<", "&lt;");
    reply
      .writeHead(200, { "content-type": "text/html; charset=utf-8" })
      .end(`<!doctype html><meta charset="utf-8"><pre id="whoami">${text}</pre>${nonceTag}`);
  } else if (url.pathname === "/cookies") {
    const cookies = Object.fromEntries(
      (request.headers.cookie ?? "")
        .split("; ")
        .filter(Boolean)
        .map((cookie) => cookie.split("=")),
    );
    const text = JSON.stringify({ cookies }).replaceAll("&", "&amp;").replaceAll("<", "&lt;");
    reply
      .writeHead(200, { "content-type": "text/html; charset=utf-8" })
      .end(`<!doctype html><meta charset="utf-8"><pre id="cookies">${text}</pre>${nonceTag}`);
  } else {
    const html = Buffer.from(url.searchParams.get("html") ?? "", "base64url");
    reply.writeHead(200, { "content-type": "text/html; charset=utf-8" }).end(html);
  }
});
server.listen(Number(webPort), listen);
proxy.on("exit", (code) => {
  server.close();
  process.exitCode = code ?? 1;
});
process.on("SIGTERM", () => {
  proxy.kill();
  server.close();
});
