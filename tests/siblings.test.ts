import {
  mkdtempSync,
  readdirSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, test } from "bun:test";

import type { DoorWorkerMessage } from "../src/door/registry";
import { SiblingMesh } from "../src/siblings";
import { eventually } from "./db/signalingWorker";

const A = "00000000-0000-4000-8000-00000000000a";
const B = "00000000-0000-4000-8000-00000000000b";

const dirs: string[] = [];
const meshes: SiblingMesh[] = [];
afterEach(() => {
  for (const mesh of meshes.splice(0)) mesh.stop();
  for (const dir of dirs.splice(0))
    rmSync(dir, { recursive: true, force: true });
});

const node = (dir: string, id: string) => {
  const received: [string, DoorWorkerMessage][] = [];
  const lost: string[] = [];
  const mesh = new SiblingMesh(dir, id, {
    message: (from, message) => received.push([from, message]),
    lost: (from) => lost.push(from),
  });
  meshes.push(mesh);
  return { mesh, received, lost };
};

const directory = () => {
  const dir = mkdtempSync(join(tmpdir(), "p2party-siblings-test-"));
  dirs.push(dir);
  return dir;
};

describe("links between the signaling processes of one host", () => {
  test("frames arrive in the order sent, each way", async () => {
    const dir = directory();
    const a = node(dir, A);
    const b = node(dir, B);
    a.mesh.start();
    b.mesh.start();
    await eventually(
      () => a.mesh.linked(B) && b.mesh.linked(A),
      5_000,
      "both linked",
    );
    for (let i = 0; i < 1_000; i++)
      expect(
        a.mesh.send(B, ["F", "knock", i % 64, `frame ${String(i)}`, "a"]),
      ).toBe(true);
    expect(b.mesh.send(A, ["R", "instance-b", "key-b"])).toBe(true);
    await eventually(() => b.received.length >= 1_000, 5_000, "frames");
    expect(b.received.every(([from]) => from === A)).toBe(true);
    expect(b.received.map(([, m]) => m[3])).toEqual(
      Array.from({ length: 1_000 }, (_, i) => `frame ${String(i)}`),
    );
    await eventually(() => a.received.length === 1, 5_000, "the reply");
    expect(a.received[0]).toEqual([B, ["R", "instance-b", "key-b"]]);
  });

  test("a door frame at its 16 KiB bound arrives whole", async () => {
    const dir = directory();
    const a = node(dir, A);
    const b = node(dir, B);
    a.mesh.start();
    b.mesh.start();
    await eventually(() => a.mesh.linked(B), 5_000, "linked");
    const payload = Buffer.alloc(16 * 1024, 7).toString("base64url");
    expect(a.mesh.send(B, ["F", "knock", 0, payload, "h"])).toBe(true);
    await eventually(() => b.received.length === 1, 5_000, "frame");
    expect(b.received[0]![1][3]).toBe(payload);
  });

  test("a sibling's socket file that refuses connections while it starts is kept", async () => {
    const dir = directory();
    // Bound but not yet listening: what a starting sibling's file is for a
    // moment, and what a watch on the directory reports first.
    const starting = "00000000-0000-4000-8000-00000000000e";
    const child = Bun.spawn([
      process.execPath,
      "--no-env-file",
      "-e",
      `Bun.listen({ unix: ${JSON.stringify(join(dir, `${starting}.sock`))}, socket: { data() {} } }); setInterval(() => {}, 1000);`,
    ]);
    await eventually(
      () => readdirSync(dir).includes(`${starting}.sock`),
      5_000,
      "listener",
    );
    child.kill("SIGKILL");
    await child.exited;
    const a = node(dir, A);
    a.mesh.start();
    await Bun.sleep(500);
    expect(readdirSync(dir)).toContain(`${starting}.sock`);
  });

  test("a sibling that stops is reported lost, and found again when it returns", async () => {
    const dir = directory();
    const a = node(dir, A);
    const first = node(dir, B);
    a.mesh.start();
    first.mesh.start();
    await eventually(() => first.mesh.linked(A), 5_000, "linked");
    expect(first.mesh.send(A, ["R", "first", "key"])).toBe(true);
    await eventually(() => a.received.length === 1, 5_000, "a message");
    first.mesh.stop();
    await eventually(() => a.lost.includes(B), 5_000, "lost");
    await eventually(() => !a.mesh.linked(B), 5_000, "unlinked");
    expect(a.mesh.send(B, ["R", "frame", "key"])).toBe(false);
    const second = node(dir, B);
    second.mesh.start();
    await eventually(() => second.mesh.linked(A), 5_000, "linked again");
    expect(second.mesh.send(A, ["R", "second", "key"])).toBe(true);
    await eventually(() => a.received.length === 2, 5_000, "a message again");
    expect(a.received[1]).toEqual([B, ["R", "second", "key"]]);
  });

  test("an id with no socket file here is another host's, and a dead sibling's file is removed", async () => {
    const dir = directory();
    // The socket file of a process killed without its shutdown.
    const stale = "00000000-0000-4000-8000-00000000000c";
    const child = Bun.spawn([
      process.execPath,
      "--no-env-file",
      "-e",
      `Bun.listen({ unix: ${JSON.stringify(join(dir, `${stale}.sock`))}, socket: { data() {} } }); setInterval(() => {}, 1000);`,
    ]);
    await eventually(
      () => readdirSync(dir).includes(`${stale}.sock`),
      5_000,
      "stale listener",
    );
    child.kill("SIGKILL");
    await child.exited;
    // As if it died a while ago: a file that refuses connections is removed
    // only once it is older than a sibling's bind-to-listen moment could be.
    const past = new Date(Date.now() - 60_000);
    utimesSync(join(dir, `${stale}.sock`), past, past);
    writeFileSync(join(dir, "not-a-sibling.txt"), "");
    const a = node(dir, A);
    a.mesh.start();
    expect(
      a.mesh.send("00000000-0000-4000-8000-00000000000d", ["R", "f", "key"]),
    ).toBe(false);
    await eventually(
      () => !readdirSync(dir).includes(`${stale}.sock`),
      5_000,
      "stale file removed",
    );
    expect(a.mesh.linked(stale)).toBe(false);
  });
});
