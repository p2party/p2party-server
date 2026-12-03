import { mkdir, open, opendir, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";

/** The native relay holds a shared lock while any allocation uses a permit. */
export const grantUsername = /^([1-9][0-9]{0,10}):[A-Za-z0-9_-]{22}$/;
export class RelayPermits {
  constructor(readonly directory: string) {}

  async initialize() {
    await mkdir(this.directory, { recursive: true, mode: 0o700 });
    await this.prune();
  }
  private path(username: string) {
    if (!grantUsername.test(username)) throw Error("Invalid relay grant name");
    return join(this.directory, username);
  }
  async issue(username: string) {
    await writeFile(this.path(username), Buffer.of(1), {
      flag: "wx",
      mode: 0o600,
      flush: true,
    });
  }
  async retire(username: string) {
    // Keep the inode and its length stable while coturn has the flag mapped.
    // A retry can finish an interrupted return by acquiring the same lock.
    const file = await open(this.path(username), "r+");
    try {
      await file.write(Buffer.of(0), 0, 1, 0);
      await file.sync();
      const lock = Bun.spawn(
        ["flock", "--exclusive", "--timeout", "2.5", "0"],
        {
          stdin: file.fd,
          stdout: "ignore",
          stderr: "ignore",
        },
      );
      if ((await lock.exited) !== 0)
        throw Error("Relay allocations still active");
    } finally {
      await file.close();
    }
  }
  async prune() {
    // The deadline in the credential is enforced independently by coturn.
    const before = Date.now() / 1000 - 60;
    for await (const file of await opendir(this.directory)) {
      const match = grantUsername.exec(file.name);
      if (file.isFile() && match && Number(match[1]) < before)
        await unlink(join(this.directory, file.name)).catch(
          (error: NodeJS.ErrnoException) => {
            if (error.code !== "ENOENT") throw error;
          },
        );
    }
  }
}
