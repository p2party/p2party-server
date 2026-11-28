import type { ProcessPrismaClient } from "../prismaClient";
import { admissionLimits } from "../utils/admission";
import { OverloadRefusal } from "../utils/socketAuth";

type Query = Pick<ProcessPrismaClient, "$queryRaw">;

/** Charge in the transaction creating the row. Its rollback returns the slot.
 * A refused upsert locks the counter without incrementing it. */
export async function chargeCreation(
  tx: Query,
  kind: "identity" | "membership",
) {
  const limit =
    kind === "identity"
      ? admissionLimits.newIdentitiesPerMinute
      : admissionLimits.newMembershipsPerMinute;
  const charged = await tx.$queryRaw<{ count: number }[]>`
    INSERT INTO "CreationWindow"(kind,minute,count)
    VALUES (${kind},date_trunc('minute',statement_timestamp()),1)
    ON CONFLICT (kind,minute) DO UPDATE SET count="CreationWindow".count+1
      WHERE "CreationWindow".count < ${limit}
    RETURNING count`;
  if (!charged.length)
    throw new OverloadRefusal(
      kind === "identity"
        ? "Identity admission capacity reached"
        : "Room membership capacity reached",
    );
}

export async function expireCreationWindows(db: Query) {
  await db.$queryRaw`WITH expired AS (
    DELETE FROM "CreationWindow" WHERE minute < date_trunc('minute',statement_timestamp()) - interval '1 minute' RETURNING 1
  ) SELECT count(*) FROM expired`;
}
