/**
 * The virtual display of a test that needs its browser in a window. A test never uses the display it
 * was started from: that is somebody's desktop, and the windows would open there.
 */
import { spawn } from "node:child_process";
import { connect } from "node:net";
import { setTimeout as delay } from "node:timers/promises";

const START_TIMEOUT_MS = 10_000;

/**
 * An X server takes connections on both of these. Under WSL the directory of the first is read-only
 * and only the second, the abstract one, is there.
 */
const sockets = (display: number) =>
  ["", "\0"].map((prefix) => `${prefix}/tmp/.X11-unix/X${display}`);

const answers = (path: string) =>
  new Promise<boolean>((done) => {
    const socket = connect(path, () => {
      socket.destroy();
      done(true);
    });
    socket.once("error", () => done(false));
  });

/** Puts this process, and what it starts from now on, on a display that `close` takes away. */
export async function ownDisplay(): Promise<{ name: string; close(): void }> {
  delete process.env.DISPLAY;
  delete process.env.WAYLAND_DISPLAY;
  delete process.env.XAUTHORITY;
  const display = 100 + (process.pid % 30_000);
  const server = spawn(
    "Xvfb",
    [`:${display}`, "-screen", "0", "1440x1000x24", "-nolisten", "tcp"],
    {
      stdio: "ignore",
    },
  );
  let failure: string | undefined;
  server.once(
    "error",
    () => (failure = "Xvfb is not installed (Debian, Ubuntu: apt install xvfb)"),
  );
  server.once("exit", () => (failure ??= "Xvfb ended before it was ready"));
  const close = () => void server.kill("SIGTERM");
  for (const until = Date.now() + START_TIMEOUT_MS; Date.now() < until; await delay(25)) {
    if (failure !== undefined) break;
    if (!(await Promise.all(sockets(display).map(answers))).includes(true)) continue;
    const name = `:${display}`;
    process.env.DISPLAY = name;
    return { name, close };
  }
  close();
  throw new Error(`This test needs a window: ${failure ?? "Xvfb did not answer"}`);
}
