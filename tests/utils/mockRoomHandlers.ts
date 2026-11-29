import { createHandleRoom as room } from "../../src/utils/handleRoom";
import { createHandleLeaveRoom as leave } from "../../src/utils/handleLeaveRoom";
import type { MembershipDatabase } from "../../src/utils/membershipTransaction";

type Models = Pick<MembershipDatabase, "peer" | "room">;

/**
 * Isolate the handler tests from PostgreSQL. The stub runs a transaction's
 * work directly, so it neither locks nor rolls back: a test built on it can
 * show ordering and frames, never transactional behaviour. Rollback and the
 * claim check inside the transaction are pinned against PostgreSQL in
 * tests/db/membershipRollback.throwaway.test.ts and
 * tests/db/crossWorkerEviction.throwaway.test.ts.
 */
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
