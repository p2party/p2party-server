import { expect, test } from "bun:test";
import {
  describeWithThrowawayPostgres,
  freshDatabase,
} from "./throwawayPostgres";
import {
  startSignalingWorker,
  login,
  joinRoom,
  roomLocator,
  type Session,
} from "./signalingWorker";

describeWithThrowawayPostgres("shared creation budgets", () => {
  test("two workers exhaust one identity and membership allowance", async () => {
    const db = await freshDatabase();
    const workers = [];
    const sessions: Session[] = [];
    try {
      for (let i = 0; i < 2; i++)
        workers.push(
          await startSignalingWorker(db.url, {
            NEW_IDENTITIES_PER_MINUTE: "3",
            NEW_MEMBERSHIPS_PER_MINUTE: "3",
          }),
        );
      const {
        rows: [time],
      } = await db.client.query(
        "SELECT extract(second from clock_timestamp())::float8 AS second",
      );
      if (time.second > 53) await Bun.sleep((60.1 - time.second) * 1000);
      for (let i = 0; i < 3; i++)
        sessions.push(await login(workers[i % 2]!, { ip: `198.${i + 1}.1.1` }));
      await expect(login(workers[1]!, { ip: "198.20.1.1" })).rejects.toThrow();
      const locations = Array.from({ length: 4 }, roomLocator);
      for (let i = 0; i < 3; i++)
        expect((await joinRoom(sessions[i]!, locations[i]!)).type).toBe(
          "roomId",
        );
      expect((await joinRoom(sessions[1]!, locations[3]!)).type).toBe("error");
      expect((await joinRoom(sessions[1]!, locations[1]!)).type).toBe("roomId");
      const counters = await db.client.query(
        'SELECT kind, sum(count)::int AS count FROM "CreationWindow" GROUP BY kind ORDER BY kind',
      );
      expect(counters.rows).toEqual([
        { kind: "identity", count: 3 },
        { kind: "membership", count: 3 },
      ]);
    } finally {
      for (const s of sessions) s.close();
      await Promise.all(workers.map((w) => w.stop()));
      await db.drop();
    }
  }, 45_000);
});
