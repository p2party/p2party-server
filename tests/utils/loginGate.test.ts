import { describe, expect, test } from "bun:test";

import { LoginGate } from "../../src/utils/loginGate";

describe("the login gate", () => {
  test("admits up to its limit at once, queues the next in arrival order, refuses past the queue", async () => {
    const gate = new LoginGate(2, 2, 10_000);
    expect(await gate.acquire()).toBe(true);
    expect(await gate.acquire()).toBe(true);
    expect(gate.active).toBe(2);
    const order: string[] = [];
    const third = gate.acquire().then((ok) => {
      order.push(`third ${String(ok)}`);
    });
    const fourth = gate.acquire().then((ok) => {
      order.push(`fourth ${String(ok)}`);
    });
    // Two running, two waiting: the fifth is refused at once.
    expect(await gate.acquire()).toBe(false);
    expect(gate.pending).toBe(2);
    gate.release();
    await third;
    gate.release();
    await fourth;
    expect(order).toEqual(["third true", "fourth true"]);
    expect(gate.active).toBe(2);
    gate.release();
    gate.release();
    expect(gate.active).toBe(0);
    expect(gate.refused).toBe(1);
  });

  test("a login that waits longer than the gate's wait is refused and leaves the queue", async () => {
    const gate = new LoginGate(1, 4, 50);
    expect(await gate.acquire()).toBe(true);
    const started = performance.now();
    expect(await gate.acquire()).toBe(false);
    expect(performance.now() - started).toBeGreaterThanOrEqual(45);
    expect(gate.pending).toBe(0);
    // The turn it did not take goes to the next login.
    const next = gate.acquire();
    gate.release();
    expect(await next).toBe(true);
    gate.release();
    expect(gate.active).toBe(0);
  });

  test("never runs more than its limit, whatever the arrival pattern", async () => {
    const gate = new LoginGate(4, 1_000, 10_000);
    let running = 0;
    let most = 0;
    const login = async () => {
      if (!(await gate.acquire())) return false;
      running++;
      most = Math.max(most, running);
      await Bun.sleep(Math.random() * 3);
      running--;
      gate.release();
      return true;
    };
    const results = await Promise.all(Array.from({ length: 300 }, login));
    expect(results.every(Boolean)).toBe(true);
    expect(most).toBe(4);
    expect(gate.active).toBe(0);
  });
});
