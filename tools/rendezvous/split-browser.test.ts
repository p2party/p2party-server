import { expect, test } from "bun:test";
import { resolve } from "node:path";
import { throwawayServerUrl } from "../../tests/db/throwawayPostgres";
import { splitBrowserFixture } from "./split-browser";

const build = process.env.P2PARTY_RENDEZVOUS_BUILD,
  site = process.env.P2PARTY_RENDEZVOUS_SITE;
test.skipIf(!throwawayServerUrl || !build || !site)(
  "a member invitation uses two separately keyed local operators",
  async () => {
    const app = new URL(process.env.APP_URL ?? "http://127.0.0.1:5379");
    if (app.hostname !== "127.0.0.1" || Number(app.port) <= 5000)
      throw Error("Use a high-port loopback preview");
    const fixture = await splitBrowserFixture(build!);
    try {
      const browser = Bun.spawn(
        ["node", "e2e/two-operator-private-group.mjs"],
        {
          cwd: resolve(site!),
          env: { ...process.env, ...fixture.env, APP_URL: app.origin },
          signal: AbortSignal.timeout(150_000),
          stdout: "inherit",
          stderr: "inherit",
        },
      );
      expect(await browser.exited).toBe(0);
    } finally {
      await fixture.close();
    }
  },
  180000,
);
