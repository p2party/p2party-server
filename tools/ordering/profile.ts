import { createHistogram, performance } from "node:perf_hooks";

// Each process records only completed calls inside the benchmark window.
// Fixed stage names are supplied by the instrumentation. No payloads are kept.
type Stage = {
  time: ReturnType<typeof createHistogram>;
  totalMs: number;
  failures: number;
};
let windowStart = 0;
const stages = new Map<string, Stage>();
let cpu: ReturnType<typeof process.cpuUsage>;
let loop: ReturnType<typeof performance.eventLoopUtilization>;

export function startProfile() {
  stages.clear();
  cpu = process.cpuUsage();
  loop = performance.eventLoopUtilization();
  windowStart = performance.now();
}

export function beginStage() {
  return windowStart ? performance.now() : 0;
}

export function endStage(name: string, start: number, failed = false) {
  if (!windowStart || start < windowStart) return;
  const elapsed = performance.now() - start;
  let stage = stages.get(name);
  if (!stage) {
    stage = { time: createHistogram({ figures: 3 }), totalMs: 0, failures: 0 };
    stages.set(name, stage);
  }
  stage.totalMs += elapsed;
  stage.failures += Number(failed);
  stage.time.record(Math.max(1, Math.round(elapsed * 1000)));
}

export function timed<T>(name: string, action: () => T): T {
  if (!windowStart) return action();
  const start = beginStage();
  try {
    const value = action();
    endStage(name, start);
    return value;
  } catch (err) {
    endStage(name, start, true);
    throw err;
  }
}

export function timedAsync<T>(
  name: string,
  action: () => Promise<T>,
): Promise<T> {
  if (!windowStart) return action();
  const start = beginStage();
  try {
    return action().then(
      (value) => {
        endStage(name, start);
        return value;
      },
      (err: unknown) => {
        endStage(name, start, true);
        throw err;
      },
    );
  } catch (err) {
    endStage(name, start, true);
    throw err;
  }
}

const ms = (value: number) => Math.round(value * 1000) / 1000;
export function finishProfile() {
  if (!windowStart) throw Error("No active measurement");
  const wallMs = ms(performance.now() - windowStart);
  windowStart = 0;
  const usage = process.cpuUsage(cpu);
  const eventLoop = performance.eventLoopUtilization(loop);
  return {
    wallMs,
    cpuUserMs: usage.user / 1000,
    cpuSystemMs: usage.system / 1000,
    eventLoopActiveMs: ms(eventLoop.active),
    stages: Object.fromEntries(
      [...stages].map(([name, { time, totalMs, failures }]) => [
        name,
        {
          count: time.count,
          totalMs: ms(totalMs),
          failures,
          p50Ms: time.percentile(50) / 1000,
          p95Ms: time.percentile(95) / 1000,
          maxMs: time.max / 1000,
        },
      ]),
    ),
  };
}
