/** How often a counted kind of event is reported at most. */
export const LOG_REPORT_INTERVAL_MS = 60_000;

/**
 * Count events of one kind by a fixed reason and report them at warn level
 * at most once per LOG_REPORT_INTERVAL_MS, as counts with no identifiers, as
 * createSkippedDepartureReport does for departures: a flood of sockets or
 * frames makes one journal line a minute, not one per event, so it cannot
 * push the worker's other lines past journald's rate limit. The first event
 * after a quiet interval is reported at once, with every event counted since
 * the previous report. `reason` must be a fixed sentence or describeError's
 * output, never request data, so the reasons stay few.
 */
export const createIntervalReport = (
  subject: string,
  now: () => number = Date.now,
  write: (line: string) => void = (line) => {
    console.warn(line);
  },
) => {
  let reportedAt: number | undefined;
  const counts = new Map<string, number>();
  return (reason: string): void => {
    counts.set(reason, (counts.get(reason) ?? 0) + 1);
    const at = now();
    if (reportedAt !== undefined && at - reportedAt < LOG_REPORT_INTERVAL_MS)
      return;
    const summary = [...counts]
      .map(([kind, count]) => `${String(count)} ${kind}`)
      .join("; ");
    write(`p2party: ${subject}: ${summary}`);
    reportedAt = at;
    counts.clear();
  };
};

/** Sockets that closed without ever becoming their identity's current socket. */
export const reportUnauthenticatedClose = createIntervalReport(
  "closed before authenticating",
);

/** Frames handleMessage refused, by the refusal's description. */
export const reportRefusedFrame = createIntervalReport(
  "signaling frames refused",
);
