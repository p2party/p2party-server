import { createHandleRoom as room } from "../../src/utils/handleRoom";
import { createHandleLeaveRoom as leave } from "../../src/utils/handleLeaveRoom";
import type { MembershipDatabase } from "../../src/utils/membershipTransaction";

type Models = Pick<MembershipDatabase, "peer" | "room">;

/** Isolate the handler tests from PostgreSQL. The cross-worker integration
 * tests exercise real session locks, rollback and generation checks. */
function transactionStub(models: Models): MembershipDatabase {
  const tx = {
    ...models,
    $queryRaw: async () => [{ claimed: true, matches: true }],
  };
  return {
    ...models,
    $transaction: ((work: (models: typeof tx) => unknown) =>
      work(tx)) as unknown as MembershipDatabase["$transaction"],
  };
}
export const createHandleRoom = (
  models: Models,
  clients?: Parameters<typeof room>[1],
) => room(transactionStub(models), clients);
export const createHandleLeaveRoom = (
  models: Models,
  clients?: Parameters<typeof leave>[1],
  announce?: Parameters<typeof leave>[2],
) => leave(transactionStub(models), clients, announce);
