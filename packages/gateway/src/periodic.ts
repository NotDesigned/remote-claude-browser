export interface Periodic {
  /** Starts no more runs. Resolves when the one running now, if any, is over. */
  stop(): Promise<void>;
}

/** Runs `task` every `intervalMs`, one run at a time; a failed run is reported and the next goes on. */
export function every(
  intervalMs: number,
  task: () => unknown,
  onError: (error: unknown) => void,
): Periodic {
  let running: Promise<void> | undefined;
  const run = async () => {
    try {
      await task();
    } catch (error) {
      onError(error);
    }
  };
  const timer = setInterval(() => {
    running ??= run().finally(() => (running = undefined));
  }, intervalMs);
  timer.unref();
  return {
    async stop() {
      clearInterval(timer);
      await running;
    },
  };
}
