/** One X server per account: clipboard selections and native windows must not cross profiles. */
import { execFile, spawn, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import type { Readable } from "node:stream";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createDisplayRate, type DisplayRate } from "./display-rate";

const STARTUP_TIMEOUT_MS = 4000;
/**
 * A profile's display: the 1280-pixel strip where its windows open and two 3840x2880 picture slots
 * (pixel-window.ts), for two devices of one person. Without a slot a picture comes from Chromium's
 * screencast, which takes three times the processor and shows a few pictures a second. Xvfb holds the
 * whole framebuffer from the start, 98 MiB at this size; each slot adds 3840 to the width and 42 MiB
 * to every running profile.
 */
export const DEFAULT_SCREEN = "8960x2880x24";

export interface DisplayEnvironment {
  DISPLAY: string;
  XAUTHORITY: string;
}

export interface AccountDisplay {
  env: DisplayEnvironment;
  setSeen: DisplayRate["setSeen"];
  close(): Promise<void>;
}

async function terminate(child: ChildProcess): Promise<void> {
  if (!child.pid || child.exitCode !== null || child.signalCode !== null) return;
  const exited = new Promise((resolve) => child.once("exit", resolve));
  child.kill("SIGTERM");
  const timer = setTimeout(() => child.kill("SIGKILL"), 2000);
  await exited;
  clearTimeout(timer);
}

export async function createAccountDisplay(name: string): Promise<AccountDisplay> {
  const dir = await mkdtemp(join(tmpdir(), "mirror-account-display-"));
  const authority = join(dir, "authority");
  const cookie = randomBytes(16).toString("hex");
  const authorize = (display: string) =>
    new Promise<void>((resolve, reject) =>
      execFile(
        "xauth",
        ["-f", authority, "add", display, "MIT-MAGIC-COOKIE-1", cookie],
        { timeout: STARTUP_TIMEOUT_MS },
        (error) =>
          error ? reject(new Error("Could not create display authorization")) : resolve(),
      ),
    );
  let child: ChildProcess | undefined;
  try {
    // Xvfb reads only the cookie from -auth; the display number is added once it is known.
    await authorize(":0");
    const xvfb = spawn(
      "Xvfb",
      [
        ...["-displayfd", "3", "-screen", "0", process.env.XVFB_SCREEN || DEFAULT_SCREEN],
        ...["-br", "-extension", "GLX", "-nolisten", "tcp", "-noreset", "-auth", authority],
      ],
      { stdio: ["ignore", "ignore", "ignore", "pipe"] },
    );
    child = xvfb;
    // -displayfd reports the number Xvfb actually bound, so there is no race over free displays.
    const display = await new Promise<string>((resolve, reject) => {
      setTimeout(
        () => reject(new Error("Account display startup timed out")),
        STARTUP_TIMEOUT_MS,
      ).unref();
      xvfb.once("error", () => reject(new Error("Could not start account display")));
      xvfb.once("exit", () => reject(new Error("Account display exited before readiness")));
      let output = "";
      (xvfb.stdio[3] as Readable).on("data", (chunk: Buffer) => {
        output += chunk.toString();
        const number = /^(\d+)\n/.exec(output)?.[1];
        if (number !== undefined) resolve(`:${number}`);
      });
    });
    await authorize(display);
    const rate = createDisplayRate(name, { display, cookie: Buffer.from(cookie, "hex") });
    return {
      env: { DISPLAY: display, XAUTHORITY: authority },
      setSeen: rate.setSeen,
      async close() {
        rate.close();
        await terminate(xvfb);
        await rm(dir, { recursive: true, force: true });
      },
    };
  } catch (error) {
    if (child) await terminate(child);
    await rm(dir, { recursive: true, force: true });
    throw error;
  }
}
