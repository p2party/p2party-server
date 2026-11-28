import { expect, test } from "bun:test";

import {
  createIntervalReport,
  LOG_REPORT_INTERVAL_MS,
} from "../../src/utils/logCounters";

test("a flood of events makes one line per interval, with counts and no identifiers", () => {
  let now = 1_000_000;
  const lines: string[] = [];
  const report = createIntervalReport(
    "closed before authenticating",
    () => now,
    (line) => lines.push(line),
  );
  for (let i = 0; i < 200; i++) {
    report(i % 2 ? "malformed" : "socket(s)");
    now += 10;
  }
  // The first event is reported at once; the rest wait for the interval.
  expect(lines).toEqual(["p2party: closed before authenticating: 1 socket(s)"]);
  now += LOG_REPORT_INTERVAL_MS;
  report("socket(s)");
  expect(lines).toHaveLength(2);
  expect(lines[1]).toBe(
    "p2party: closed before authenticating: 100 malformed; 100 socket(s)",
  );
});
