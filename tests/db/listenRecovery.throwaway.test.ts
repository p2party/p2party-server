import { expect, test } from "bun:test";
import {
  describeWithThrowawayPostgres,
  freshDatabase,
} from "./throwawayPostgres";
import {
  arrival,
  candidateFrame,
  isCandidate,
  joinRoom,
  login,
  roomLocator,
  startSignalingWorker,
  type SignalingWorker,
} from "./signalingWorker";

describeWithThrowawayPostgres("routing listener recovery", () => {
  test("the receiver opens a replacement connection and receives a cross-worker frame", async () => {
    const database = await freshDatabase();
    const workers: SignalingWorker[] = [];
    try {
      for (let i = 0; i < 2; i++)
        workers.push(await startSignalingWorker(database.url));
      const receiver = workers[0]!,
        sender = workers[1]!;
      const a = await login(receiver, { ip: "198.51.100.1" });
      const b = await login(sender, { ip: "198.51.100.2" });
      const room = roomLocator(),
        joined = await joinRoom(a, room);
      expect((await joinRoom(b, room)).roomId).toBe(joined.roomId);
      const name = "p2party-signaling:" + receiver.serverId;
      const session = () =>
        database.client.query<{ pid: number }>(
          "SELECT pid FROM pg_stat_activity WHERE application_name=$1",
          [name],
        );
      const original = (await session()).rows[0]!.pid;
      expect(
        (
          await database.client.query(
            "SELECT pg_terminate_backend($1) AS ended",
            [original],
          )
        ).rows[0].ended,
      ).toBe(true);
      const deadline = performance.now() + 4_000;
      let replacement;
      do {
        await Bun.sleep(30);
        replacement = (await session()).rows.find(
          (row) => row.pid !== original,
        );
      } while (!replacement && performance.now() < deadline);
      expect(replacement).toBeDefined();
      b.send(candidateFrame(b, a, joined.roomId as string, "after-reconnect"));
      expect(
        await arrival(
          a,
          (frame) => isCandidate(frame, "after-reconnect"),
          2_000,
        ),
      ).toBeDefined();
    } finally {
      for (const worker of workers) await worker.stop();
      await database.drop();
    }
  }, 60_000);
});
