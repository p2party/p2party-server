import { nativeKeccak } from "../../clients/evm/native/wallet.mjs";
import { validateUpgrade } from "./v2/upgrade";
import { validatePayout } from "./payout";
import {
  signatureSuites,
  suiteMasksAtHeight,
  type Suite,
  type SuiteRetirement,
} from "../../clients/evm/src/suites";
import {
  pinSuiteRetirements,
  preflightSuiteRetirements,
} from "./suiteRetirements";
import {
  MAX_PAYOUT_WIRE_BYTES,
  PAYOUT_BYTE_BUDGET,
} from "../../clients/evm/src/payout";
import { createVerifierPool, type VerifierPool } from "./v2/verifierPool";
import { Pool, type PoolClient } from "pg";
import { postgresConnection } from "../db/ssl";
import schema from "./schema.sql" with { type: "text" };
import { bytes, hex, hexQuantity, RpcError, type LedgerConfig } from "./config";
import { validateTransfer, type StoredUnit } from "./native";

function handle(suite: number, commitment: Buffer): Buffer {
  return Buffer.from(
    nativeKeccak(Buffer.concat([Buffer.from([suite]), commitment])).subarray(
      12,
    ),
  );
}
const unitView = (u: StoredUnit) => ({
  id: hex(u.id),
  weight: hexQuantity(u.weight),
  suite: u.suite,
  commitment: hex(u.commitment),
  createdHeight: hexQuantity(u.created),
  spentHeight: u.spent === null ? null : hexQuantity(u.spent),
});
export const rejected = () => new RpcError(-32010, "Transfer rejected");
export const busy = () => new RpcError(-32005, "Validator busy; retry");

/** A lookup hint only. The native verifier authenticates the complete wire
 * against the independently loaded unit before accepting a new transfer. */
export function transferHint(wire: Buffer) {
  const upgraded = wire[0] === 80;
  const payout = upgraded && wire[1] === 76 && wire[2] === 3;
  const offset = payout ? 58 : upgraded ? (wire[1] === 67 ? 75 : 56) : 34;
  return { upgraded, payout, inputId: wire.subarray(offset, offset + 64) };
}

export class LedgerStore {
  private readonly pool: Pool;
  private worker?: VerifierPool;
  constructor(
    readonly config: LedgerConfig,
    dbUrl: string,
  ) {
    this.pool = new Pool({
      ...postgresConnection(dbUrl),
      max: 4,
      connectionTimeoutMillis: 2500,
      statement_timeout: 5000,
      lock_timeout: 2000,
      idle_in_transaction_session_timeout: 5000,
      query_timeout: 6500,
    });
    this.pool.on("error", () =>
      console.error("p2party: idle ledger database connection failed"),
    );
  }
  async close() {
    await Promise.all([this.pool.end(), this.worker?.close()]);
  }
  private async transaction<T>(
    work: (client: PoolClient) => Promise<T>,
    signal?: AbortSignal,
  ) {
    const c = await this.pool.connect();
    let discard = false;
    try {
      signal?.throwIfAborted();
      await c.query("BEGIN");
      const result = await work(c);
      signal?.throwIfAborted();
      await c.query("COMMIT");
      return result;
    } catch (e) {
      try {
        await c.query("ROLLBACK");
      } catch {
        discard = true;
      }
      throw e;
    } finally {
      c.release(discard);
    }
  }
  private checkIdentity(row?: { chain_id: Buffer; genesis_hash: Buffer }) {
    if (
      !row ||
      hex(row.chain_id) !== this.config.chainId ||
      row.genesis_hash.toString("hex") !== this.config.genesisHash
    )
      throw new Error("Configured genesis differs from the stored ledger");
  }
  /** Verify the same role can initialize or migrate this database, without creating or modifying state. */
  async preflight() {
    await this.transaction(async (c) => {
      await c.query("SET TRANSACTION READ ONLY");
      const {
        rows: [state],
      } = await c.query(`SELECT to_regnamespace('p2party_ledger') AS schema,
        has_database_privilege(current_database(), 'CREATE') AS can_create`);
      if (!state.schema) {
        if (!state.can_create)
          throw new Error(
            "Ledger role needs CREATE on the database for initial setup",
          );
        return;
      }
      const {
        rows: [privileges],
      } =
        await c.query(`SELECT has_schema_privilege('p2party_ledger', 'USAGE') AND
        has_schema_privilege('p2party_ledger', 'CREATE') AS schema_access,
        (SELECT count(*)=3 AND bool_and(pg_has_role(cl.relowner,'USAGE'))
          FROM pg_class cl JOIN pg_namespace n ON n.oid=cl.relnamespace
          WHERE n.nspname='p2party_ledger' AND cl.relkind='r' AND cl.relname IN ('chain','units','transfers')) AS can_migrate`);
      if (!privileges.schema_access || !privileges.can_migrate)
        throw new Error(
          "Ledger role must be able to access and migrate the existing ledger tables",
        );
      const { rows } = await c.query(
        "SELECT chain_id,genesis_hash,height FROM p2party_ledger.chain WHERE singleton",
      );
      this.checkIdentity(rows[0]);
      await preflightSuiteRetirements(
        c,
        this.config.suiteRetirements ?? [],
        BigInt(rows[0].height),
      );
    });
  }
  async initialize(role: "writer" | "replica" = "writer") {
    const cfg = this.config;
    if (cfg.upgrade && !this.worker)
      this.worker = await createVerifierPool({
        executable: cfg.upgrade.executable,
        sha512: cfg.upgrade.sha512,
        rulesDigest: cfg.upgrade.rulesDigest.slice(2),
        size: 2,
      });
    await this.transaction(async (c) => {
      await c.query("SELECT pg_advisory_xact_lock(1684368751, 1818584935)");
      const {
        rows: [identity],
      } = await c.query(
        "SELECT to_regnamespace('p2party_ledger') IS NOT NULL AS initialized, to_regclass('p2party_ledger.replica') IS NOT NULL AS replica",
      );
      if (identity.initialized && identity.replica !== (role === "replica"))
        throw new Error(
          "Ledger database role differs from the requested node role",
        );
      await c.query(schema);
      const pinned = await c.query(
        "SELECT height,rules,direct_spend_height,payout_height FROM p2party_ledger.protocol_upgrade WHERE singleton",
      );
      const upgrade = cfg.upgrade;
      if (pinned.rowCount) {
        if (
          !upgrade ||
          BigInt(pinned.rows[0].height) !== BigInt(upgrade.activationHeight) ||
          hex(pinned.rows[0].rules) !== upgrade.rulesDigest
        )
          throw new Error(
            "Configured protocol differs from the stored ledger upgrade",
          );
      } else if (upgrade) {
        const head = await c.query(
          "SELECT height FROM p2party_ledger.chain WHERE singleton FOR UPDATE",
        );
        if (
          head.rows[0] &&
          BigInt(head.rows[0].height) >= BigInt(upgrade.activationHeight)
        )
          throw new Error("Cannot activate an upgrade retroactively");
        await c.query(
          "INSERT INTO p2party_ledger.protocol_upgrade(singleton,height,rules) VALUES(true,$1,$2)",
          [
            BigInt(upgrade.activationHeight).toString(),
            bytes(upgrade.rulesDigest, 64),
          ],
        );
      }
      const directHeight = upgrade?.directSpendHeight;
      const storedDirect = pinned.rows[0]?.direct_spend_height;
      if (storedDirect != null) {
        if (!directHeight || BigInt(storedDirect) !== BigInt(directHeight))
          throw new Error(
            "Configured direct payment height differs from the stored ledger upgrade",
          );
      } else if (directHeight) {
        const head = await c.query(
          "SELECT height FROM p2party_ledger.chain WHERE singleton FOR UPDATE",
        );
        if (head.rows[0] && BigInt(head.rows[0].height) >= BigInt(directHeight))
          throw new Error("Cannot activate direct payments retroactively");
        await c.query(
          "UPDATE p2party_ledger.protocol_upgrade SET direct_spend_height=$1 WHERE singleton",
          [BigInt(directHeight).toString()],
        );
      }
      if (role === "replica" && !identity.initialized)
        await c.query("CREATE TABLE p2party_ledger.replica ()");
      const payoutHeight = upgrade?.payoutHeight;
      const storedPayout = pinned.rows[0]?.payout_height;
      if (storedPayout != null) {
        if (!payoutHeight || BigInt(storedPayout) !== BigInt(payoutHeight))
          throw new Error(
            "Configured payout height differs from the stored ledger upgrade",
          );
      } else if (payoutHeight) {
        const head = await c.query(
          "SELECT height FROM p2party_ledger.chain WHERE singleton FOR UPDATE",
        );
        if (head.rows[0] && BigInt(head.rows[0].height) >= BigInt(payoutHeight))
          throw new Error("Cannot activate payouts retroactively");
        // Widen the wire constraint only on the network activating this format.
        const maxBytes =
          cfg.payoutWireBytes === PAYOUT_BYTE_BUDGET
            ? PAYOUT_BYTE_BUDGET
            : MAX_PAYOUT_WIRE_BYTES;
        await c.query(`ALTER TABLE p2party_ledger.transfers DROP CONSTRAINT transfers_known_wire,
          ADD CONSTRAINT transfers_known_wire_v3 CHECK (
            (get_byte(wire,0)=1 AND octet_length(wire) IN (5505,16516,7463,30100))
            OR (get_byte(wire,0)=80 AND get_byte(wire,2)=2 AND octet_length(wire) BETWEEN 212 AND 32768)
            OR (substring(wire from 1 for 4)=decode('504c0301','hex') AND octet_length(wire) BETWEEN 5522 AND ${maxBytes}))`);
        await c.query(
          "UPDATE p2party_ledger.protocol_upgrade SET payout_height=$1 WHERE singleton",
          [BigInt(payoutHeight).toString()],
        );
      }
      await pinSuiteRetirements(c, cfg.suiteRetirements ?? []);
      const existing = await c.query<{
        chain_id: Buffer;
        genesis_hash: Buffer;
      }>(
        "SELECT chain_id,genesis_hash FROM p2party_ledger.chain WHERE singleton",
      );
      if (existing.rows[0]) {
        this.checkIdentity(existing.rows[0]);
        const {
          rows: [column],
        } = await c.query(
          `SELECT attnotnull FROM pg_attribute WHERE attrelid='p2party_ledger.units'::regclass AND attname='read_handle' AND NOT attisdropped`,
        );
        if (!column.attnotnull) {
          for (;;) {
            const { rows } = await c.query<{
              id: Buffer;
              suite: number;
              commitment: Buffer;
            }>(
              "SELECT id,suite,commitment FROM p2party_ledger.units WHERE read_handle IS NULL LIMIT 256",
            );
            if (!rows.length) break;
            await c.query(
              `UPDATE p2party_ledger.units u SET read_handle=decode(x.handle,'hex')
              FROM unnest($1::text[],$2::text[]) AS x(id,handle) WHERE u.id=decode(x.id,'hex')`,
              [
                rows.map((r) => r.id.toString("hex")),
                rows.map((r) => handle(r.suite, r.commitment).toString("hex")),
              ],
            );
          }
          await c.query(
            "ALTER TABLE p2party_ledger.units ALTER COLUMN read_handle SET NOT NULL",
          );
        }
        return;
      }
      await c.query("INSERT INTO p2party_ledger.chain VALUES(true,$1,$2,0)", [
        bytes(cfg.chainId, 32),
        Buffer.from(cfg.genesisHash, "hex"),
      ]);
      if (cfg.units.length)
        await c.query(
          `INSERT INTO p2party_ledger.units(id,weight,suite,commitment,created,read_handle)
        SELECT decode(u.id,'hex'),u.weight,u.suite,decode(u.commitment,'hex'),0,decode(u.handle,'hex') FROM unnest($1::text[],$2::numeric[],$3::smallint[],$4::text[],$5::text[]) AS u(id,weight,suite,commitment,handle)`,
          [
            cfg.units.map((u) => u.id.slice(2)),
            cfg.units.map((u) => BigInt(u.weight).toString()),
            cfg.units.map((u) => u.suite),
            cfg.units.map((u) => u.commitment.slice(2)),
            cfg.units.map((u) =>
              handle(u.suite, bytes(u.commitment, 64)).toString("hex"),
            ),
          ],
        );
    });
  }
  async head() {
    const { rows } = await this.pool.query<{ height: string }>(
      "SELECT height FROM p2party_ledger.chain WHERE singleton",
    );
    return {
      chainId: this.config.chainId,
      height: hexQuantity(rows[0]!.height),
    };
  }
  async balance(address: Buffer, height: bigint | null) {
    // One MVCC snapshot for both head and units. Detect distinct commitments sharing a
    // handle even when a previous unit was spent; that handle no longer identifies one owner.
    const { rows } = await this.pool.query<{
      head: string;
      at: string;
      weight: string | null;
      spent: string | null;
    }>(
      `
      SELECT p.head,p.at,u.weight,u.spent FROM (
        SELECT height AS head,coalesce($2::bigint,height) AS at FROM p2party_ledger.chain WHERE singleton
      ) p LEFT JOIN LATERAL (
        SELECT weight,spent FROM p2party_ledger.units WHERE read_handle=$1 AND created<=p.at LIMIT 2
      ) u ON true`,
      [address, height?.toString() ?? null],
    );
    const row = rows[0]!;
    if (BigInt(row.at) > BigInt(row.head))
      throw new RpcError(-32001, "Unknown ledger height");
    if (rows.length > 1)
      throw new RpcError(
        -32004,
        "Ambiguous native read handle; use a full commitment or unit ID",
      );
    return row.weight !== null &&
      (row.spent === null || BigInt(row.spent) > BigInt(row.at))
      ? hexQuantity(row.weight)
      : "0x0";
  }
  async unit(id: Buffer) {
    const { rows } = await this.pool.query<StoredUnit>(
      "SELECT * FROM p2party_ledger.units WHERE id=$1",
      [id],
    );
    return rows[0] ? unitView(rows[0]) : null;
  }
  async suitePolicy() {
    const { rows } = await this.pool.query<{
      height: string;
      suite: Suite | null;
      receive_from: string | null;
      spend_from: string | null;
    }>(`SELECT c.height,r.suite,r.receive_from,r.spend_from FROM p2party_ledger.chain c
        LEFT JOIN p2party_ledger.suite_retirements r ON true WHERE c.singleton ORDER BY r.suite`);
    const height = BigInt(rows[0]!.height) + 1n;
    const retirements: SuiteRetirement[] = rows.flatMap((r) =>
      r.suite === null
        ? []
        : [
            {
              suite: r.suite,
              stopReceivingAt: hexQuantity(r.receive_from!),
              ...(r.spend_from !== null && {
                stopSpendingAt: hexQuantity(r.spend_from),
              }),
            },
          ],
    );
    const masks = suiteMasksAtHeight(
      this.config.spendMask,
      this.config.receiveMask,
      retirements,
      height,
    );
    const enabled = (mask: number) =>
      signatureSuites
        .filter(({ id }) => mask & (1 << (id - 1)))
        .map(({ id }) => id);
    return {
      chainId: this.config.chainId,
      genesisHash: "0x" + this.config.genesisHash,
      forHeight: hexQuantity(height),
      spendSuites: enabled(masks.spendMask),
      receiveSuites: enabled(masks.receiveMask),
      retirements,
    };
  }
  async unspent(
    suite: number,
    commitment: Buffer,
    limit: number,
    after: Buffer | null,
  ) {
    const { rows } = await this.pool.query<StoredUnit>(
      `SELECT * FROM p2party_ledger.units WHERE suite=$1 AND commitment=$2 AND spent IS NULL AND ($3::bytea IS NULL OR id>$3) ORDER BY id LIMIT $4`,
      [suite, commitment, after, limit],
    );
    return rows.map(unitView);
  }
  async transfer(key: Buffer | bigint) {
    const { rows } = await this.pool.query<{
      id: Buffer;
      height: string;
      input_id: Buffer;
      output_id: Buffer;
      wire: Buffer;
    }>(
      `SELECT * FROM p2party_ledger.transfers WHERE ${typeof key === "bigint" ? "height" : "id"}=$1`,
      [typeof key === "bigint" ? key.toString() : key],
    );
    const r = rows[0];
    return r
      ? {
          id: hex(r.id),
          height: hexQuantity(r.height),
          inputId: hex(r.input_id),
          outputId: hex(r.output_id),
          ...(r.wire[0] === 80 &&
            r.wire[2] === 3 && { outputCount: r.wire.readUInt16BE(54) }),
          wire: hex(r.wire),
        }
      : null;
  }
  async submit(
    wire: Buffer,
    expected?: {
      height: bigint;
      id: Buffer;
      inputId: Buffer;
      outputId: Buffer;
      outputCount?: number;
    },
    signal?: AbortSignal,
  ) {
    const { upgraded, payout, inputId } = transferHint(wire);
    for (let attempt = 0; attempt < 3; attempt++) {
      signal?.throwIfAborted();
      const { rows } = await this.pool.query<
        StoredUnit & { height: string; accepted: Buffer | null }
      >(
        `SELECT u.*,c.height, t.id AS accepted FROM p2party_ledger.units u CROSS JOIN p2party_ledger.chain c
         LEFT JOIN p2party_ledger.transfers t ON t.input_id=u.id AND t.wire=$2 WHERE c.singleton AND u.id=$1`,
        [inputId, wire],
      );
      signal?.throwIfAborted();
      const input = rows[0];
      if (!input) throw rejected();
      if (input.accepted) return hex(input.accepted);
      if (input.spent !== null) throw rejected();
      const height = BigInt(input.height) + 1n;
      if (height > (1n << 63n) - 1n)
        throw new RpcError(-32011, "Ledger height exhausted");
      if (
        expected &&
        (expected.height !== height || !inputId.equals(expected.inputId))
      )
        throw new RpcError(
          -32005,
          "Peer receipt disagrees with the local input or height",
        );
      const policy = this.config.upgrade;
      if (
        upgraded !==
        Boolean(policy && height >= BigInt(policy.activationHeight))
      )
        throw rejected();
      let move;
      const retirements = this.config.suiteRetirements;
      const rules = retirements?.length
        ? {
            ...this.config,
            ...suiteMasksAtHeight(
              this.config.spendMask,
              this.config.receiveMask,
              retirements,
              height,
            ),
          }
        : this.config;
      if (payout) {
        if (!policy?.payoutHeight || !this.worker) throw rejected();
        move = await validatePayout(
          rules,
          { ...policy, payoutHeight: policy.payoutHeight },
          this.worker,
          height,
          input,
          wire,
        );
      } else {
        const single =
          upgraded && policy && this.worker
            ? await validateUpgrade(
                rules,
                policy,
                this.worker,
                height,
                input,
                wire,
              )
            : await validateTransfer(rules, height, input, wire, signal);
        move = {
          id: single.id,
          outputs: [{ ...single, weight: input.weight }],
        };
      }
      const { id, outputs } = move,
        first = outputs[0]!.outputId;
      signal?.throwIfAborted();
      if (
        expected &&
        (!id.equals(expected.id) ||
          !first.equals(expected.outputId) ||
          expected.outputCount !== (payout ? outputs.length : undefined))
      )
        throw new RpcError(
          -32005,
          "Peer receipt disagrees with native verification",
        );
      const handles = outputs.map((o) =>
        handle(o.suite, o.commitment).toString("hex"),
      );
      try {
        const committed = await this.transaction(async (c) => {
          signal?.throwIfAborted();
          const head = await c.query(
            "UPDATE p2party_ledger.chain SET height=$1 WHERE singleton AND height=$2",
            [height.toString(), input.height],
          );
          if (!head.rowCount) return false;
          signal?.throwIfAborted();
          const spent = await c.query(
            "UPDATE p2party_ledger.units SET spent=$1 WHERE id=$2 AND spent IS NULL",
            [height.toString(), inputId],
          );
          if (spent.rowCount !== 1) throw rejected();
          signal?.throwIfAborted();
          await c.query(
            `INSERT INTO p2party_ledger.units(id,weight,suite,commitment,created,read_handle)
             SELECT decode(o.id,'hex'),o.weight,o.suite,decode(o.commitment,'hex'),$5,decode(o.handle,'hex')
             FROM unnest($1::text[],$2::numeric[],$3::smallint[],$4::text[],$6::text[]) AS o(id,weight,suite,commitment,handle)`,
            [
              outputs.map((o) => o.outputId.toString("hex")),
              outputs.map((o) => o.weight),
              outputs.map((o) => o.suite),
              outputs.map((o) => o.commitment.toString("hex")),
              height.toString(),
              handles,
            ],
          );
          signal?.throwIfAborted();
          await c.query(
            "INSERT INTO p2party_ledger.transfers(id,height,input_id,output_id,wire) VALUES($1,$2,$3,$4,$5)",
            [id, height.toString(), inputId, first, wire],
          );
          return true;
        }, signal);
        if (committed) return hex(id);
      } catch (e) {
        if (e && typeof e === "object" && "code" in e) {
          if (e.code === "P2501") throw rejected();
          if (e.code === "23505") throw rejected();
          if (
            e.code === "55P03" ||
            e.code === "57014" ||
            e.code === "40001" ||
            e.code === "40P01"
          )
            throw busy();
        }
        throw e;
      }
    }
    signal?.throwIfAborted();
    const accepted = await this.pool.query<{ id: Buffer }>(
      "SELECT id FROM p2party_ledger.transfers WHERE input_id=$1 AND wire=$2",
      [inputId, wire],
    );
    if (accepted.rows[0]) return hex(accepted.rows[0].id);
    throw busy();
  }
}
