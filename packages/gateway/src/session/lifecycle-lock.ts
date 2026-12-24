/**
 * Account assignment, the beginning of a start and deletion share one ordered critical section. Input
 * never waits here, and nobody waits for the seconds a browser takes to start (runtime-registry.ts).
 */
export function createLifecycleLock() {
  let tail: Promise<unknown> = Promise.resolve();
  return {
    run<T>(operation: () => Promise<T> | T): Promise<T> {
      const next = tail.then(operation);
      tail = next.catch(() => undefined);
      return next;
    },
  };
}
