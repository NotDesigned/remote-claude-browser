// HTTPS names for the servers of a smoke, as a deployer's reverse proxy gives them: one TLS server
// on 127.0.0.1 that every name of a browser started with `chromeArgs` leads to, whatever it asks.
import { execFileSync } from "node:child_process";
import { createHash, X509Certificate } from "node:crypto";
import { request, type IncomingMessage } from "node:http";
import { createServer } from "node:https";
import { connect, type AddressInfo, type Socket } from "node:net";

export interface HttpsFront {
  /** For a Chrome with a --user-data-dir of its own. Pages see no certificate error. */
  chromeArgs: string[];
  /** What was asked of a name nothing stands behind, as "<host><path>". */
  astray: string[];
  close(): void;
}

/** `behind` names the local port a host's requests go to; `also` adds headers on the way. */
export async function httpsFront(
  behind: Record<string, number>,
  also: (request: IncomingMessage) => Record<string, string> = () => ({}),
): Promise<HttpsFront> {
  const pem = execFileSync(
    "openssl",
    "req -x509 -newkey rsa:2048 -nodes -subj /CN=smoke.test -days 2 -keyout - -out -".split(" "),
    { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] },
  );
  const key = new X509Certificate(pem).publicKey.export({ type: "spki", format: "der" });
  const pin = createHash("sha256").update(key).digest("base64");
  const astray: string[] = [];
  const portFor = ({ headers: { host = "" }, url }: IncomingMessage): number | undefined => {
    if (behind[host] === undefined) astray.push(host + url);
    return behind[host];
  };
  const server = createServer({ key: pem, cert: pem }, (incoming, outgoing) => {
    const port = portFor(incoming);
    if (port === undefined) return void outgoing.writeHead(404).end();
    const { method, url: path, headers } = incoming;
    const onward = request(
      { host: "127.0.0.1", port, method, path, headers: { ...headers, ...also(incoming) } },
      (answer) => {
        outgoing.writeHead(answer.statusCode!, answer.headers);
        answer.pipe(outgoing);
      },
    );
    onward.on("error", () => outgoing.destroy());
    outgoing.on("close", () => onward.destroy());
    incoming.pipe(onward);
  });
  server.on("upgrade", (incoming: IncomingMessage, socket: Socket, head: Buffer) => {
    const port = portFor(incoming);
    if (port === undefined) return void socket.destroy();
    const onward = connect(port, "127.0.0.1", () => {
      const headers = Object.entries({ ...incoming.headers, ...also(incoming) });
      const lines = headers.map(([name, value]) => `${name}: ${String(value)}\r\n`).join("");
      onward.write(`GET ${incoming.url} HTTP/1.1\r\n${lines}\r\n`);
      onward.write(head);
      onward.pipe(socket).pipe(onward);
    });
    onward.on("error", () => socket.destroy()).on("close", () => socket.destroy());
    socket.on("error", () => onward.destroy()).on("close", () => onward.destroy());
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  return {
    chromeArgs: [
      `--host-resolver-rules=MAP * 127.0.0.1:${port}`,
      `--ignore-certificate-errors-spki-list=${pin}`,
      "--no-proxy-server",
    ],
    astray,
    close() {
      server.close();
      server.closeAllConnections();
    },
  };
}
