/** Run one cleanup at a time and drain an in-flight query before its pool closes. */
export function startPeriodicCleanup(
  clean: () => Promise<void>,
  onError: () => void,
  intervalMs = 60_000,
) {
  let pending: Promise<void> | undefined;
  const tick = () => {
    pending ??= clean()
      .catch(onError)
      .finally(() => {
        pending = undefined;
      });
  };
  const timer = setInterval(tick, intervalMs).unref();
  tick();
  return async () => {
    clearInterval(timer);
    await pending;
  };
}
