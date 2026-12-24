import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

/**
 * A directory for what one test writes, its browser's profile above all. A browser that was told to
 * close still writes its profile for a moment, and one whose gateway died does so until it notices.
 */
export class ScratchDirectory {
  private constructor(readonly path: string) {}

  static async make(name: string): Promise<ScratchDirectory> {
    return new ScratchDirectory(await mkdtemp(join(tmpdir(), `${name}-`)));
  }

  /** Ends every process that was started with it, and then removes it. */
  async remove(): Promise<void> {
    for (let running; (running = await this.processes()).length > 0;) {
      for (const pid of running)
        try {
          process.kill(pid, "SIGKILL");
        } catch {
          // It ended by itself.
        }
      await new Promise((done) => setTimeout(done, 20));
    }
    // Where there is no /proc to ask, a browser may still be writing.
    await rm(this.path, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }

  /** Those that name it on their command line, as every process of a browser does. */
  private async processes(): Promise<number[]> {
    const pids = (await readdir("/proc").catch(() => [])).map(Number).filter(Number.isInteger);
    const named = await Promise.all(
      pids.map(async (pid) =>
        (await readFile(`/proc/${pid}/cmdline`, "utf8").catch(() => "")).includes(this.path),
      ),
    );
    return pids.filter((pid, index) => named[index] && pid !== process.pid);
  }
}
