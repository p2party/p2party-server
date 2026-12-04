/**
 * Coalesce calls into batches: one batch runs at a time, and the calls that
 * arrive while it runs form the next one, up to `max` each.
 *
 * A burst of N calls then costs about N / max statements in a row on one
 * pooled connection, instead of N statements and N sets of per-query state
 * queued on the pool at once. When 28,000 sockets closed together, their
 * one-at-a-time claim releases and departure reads queued 56,000 queries
 * behind the pool, took the resident set from 673 to 1,759 MiB, and starved
 * every login meanwhile (2026-12-04 scalability report, E1 and E3).
 *
 * `run` answers every item of its batch, in order. When it throws, every
 * call of that batch rejects with its error.
 */
export const createBatcher = <In, Out>(
  run: (items: In[]) => Promise<Out[]>,
  max: number,
): ((item: In) => Promise<Out>) => {
  let queue: {
    item: In;
    resolve: (out: Out) => void;
    reject: (error: unknown) => void;
  }[] = [];
  let running = false;
  const next = async (): Promise<void> => {
    if (running || queue.length === 0) return;
    running = true;
    const batch = queue.slice(0, max);
    queue = queue.slice(batch.length);
    try {
      const results = await run(batch.map(({ item }) => item));
      batch.forEach(({ resolve }, i) => resolve(results[i]!));
    } catch (error) {
      for (const { reject } of batch) reject(error);
    } finally {
      running = false;
      void next();
    }
  };
  return (item) =>
    new Promise<Out>((resolve, reject) => {
      queue.push({ item, resolve, reject });
      // The calls of this turn of the event loop join the same batch.
      if (queue.length === 1 && !running) queueMicrotask(() => void next());
    });
};
