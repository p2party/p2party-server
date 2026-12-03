import { readFileSync } from "node:fs";
import { join } from "node:path";
import { hostedGatewayConfig } from "../gateway";
import { storeDirectories, storeKeyPath } from "./hosted";
import { storeProfile } from "./identity";
import { importPrototypeStore } from "./importSqlite";
import { StoreSession } from "./session";

export async function importStoreCommand(
  env: NodeJS.ProcessEnv,
  args: string[],
) {
  const [index, generation, descriptorPath] = args;
  if (
    args.length !== 3 ||
    !["1", "2"].includes(index) ||
    !/^\d{4}-\d{2}-(01|15)$/.test(generation)
  )
    throw Error(
      "Usage: --import-hosted-store STORE_NUMBER YYYY-MM-01|YYYY-MM-15 CAPTURED_DESCRIPTOR_FILE",
    );
  const root = storeDirectories(env)[Number(index) - 1],
    origin = hostedGatewayConfig(env).origins[Number(index) - 1];
  const session = await StoreSession.acquire(
    env.RENDEZVOUS_DATABASE_URL ?? env.DATABASE_URL ?? "",
    origin,
  );
  if (!session)
    throw Error("Stop this origin’s PostgreSQL owner before importing");
  try {
    const result = await importPrototypeStore(
      session,
      await storeProfile(),
      {
        origin,
        generation,
        seed: readFileSync(storeKeyPath(root, generation)),
      },
      join(root, "chain-" + generation, "store.sqlite"),
      readFileSync(descriptorPath),
    );
    console.log(JSON.stringify({ origin, generation, ...result }));
  } finally {
    await session.close();
  }
}
