import { timed, timedAsync, beginStage, endStage } from "./profile.ts";
import { DatabaseSync } from "node:sqlite";
import { RpcError } from "../../src/ledger/config.ts";
import { submittedMove } from "./payout-witness.ts";
import { MAX_PROPOSAL_BYTES, proposalCapacity, wireBytes } from "./dag.mjs";

export const MAX_PENDING_TRANSFERS = 64;
const MAX_CHECKS = 2;
const busy = () => new RpcError(-32005, "Validator busy; retry");
const rejected = () => new RpcError(-32010, "Transfer rejected");

// The validator has already checked this journal's pinned identity. Pending
// wires are local submission records. Only the DAG and replay determine order.
export class TransferPool {
  #db;
  #chainId;
  #payoutWireBytes;
  #head;
  #snapshot;
  #accepting;
  #checks = new Map();
  #cleanHead;
  constructor(
    journal,
    chainId,
    { head, snapshot, accepting, payoutWireBytes },
  ) {
    this.#chainId = chainId;
    this.#payoutWireBytes = payoutWireBytes;
    this.#head = head;
    this.#snapshot = snapshot;
    this.#accepting = accepting;
    this.#db = new DatabaseSync(journal);
    this.#db.exec(`
      PRAGMA synchronous=FULL;
      PRAGMA foreign_keys=ON;
      PRAGMA busy_timeout=5000;
      CREATE TABLE IF NOT EXISTS pending_transfers (
        id TEXT PRIMARY KEY, wire TEXT NOT NULL,
        input TEXT NOT NULL UNIQUE, recipient TEXT NOT NULL UNIQUE
      );
      CREATE TABLE IF NOT EXISTS pending_recipients (
        recipient TEXT PRIMARY KEY, transfer_id TEXT NOT NULL REFERENCES pending_transfers(id) ON DELETE CASCADE
      );
      CREATE INDEX IF NOT EXISTS pending_by_transfer ON pending_recipients(transfer_id);
      INSERT OR IGNORE INTO pending_recipients(recipient,transfer_id) SELECT recipient,id FROM pending_transfers;
    `);
  }
  get(id) {
    return (
      this.#db.prepare("SELECT wire FROM pending_transfers WHERE id=?").get(id)
        ?.wire ?? null
    );
  }
  ids() {
    return this.#db
      .prepare("SELECT id FROM pending_transfers ORDER BY rowid")
      .all()
      .map((r) => r.id);
  }
  #prune(keep) {
    const remove = this.#db.prepare("DELETE FROM pending_transfers WHERE id=?");
    this.#db.exec("BEGIN IMMEDIATE");
    try {
      for (const { id, wire } of this.#db
        .prepare("SELECT id,wire FROM pending_transfers")
        .all()) {
        if (!keep(wire)) remove.run(id);
      }
      this.#db.exec("COMMIT");
    } catch (error) {
      this.#db.exec("ROLLBACK");
      throw error;
    }
  }
  forgetOrdered(wires) {
    if (!wires.length) return;
    const ordered = new Set(wires);
    this.#prune((wire) => !ordered.has(wire));
  }
  clear() {
    this.#db.exec("DELETE FROM pending_transfers");
  }
  #refresh(head, view) {
    if (this.#head() !== head) throw busy();
    if (this.#cleanHead !== head) {
      timed("admission.prune", () => this.#prune(view.stillEligible));
      this.#cleanHead = head;
    }
  }
  async refresh() {
    if (!this.ids().length) return;
    const head = this.#head();
    const view = await this.#snapshot(head);
    if (this.#head() === head) this.#refresh(head, view);
  }
  #checkRoom(id, input, recipientsJson) {
    const other = this.#db
      .prepare(
        `SELECT id FROM pending_transfers WHERE input=? AND id<>?
        UNION ALL SELECT transfer_id FROM pending_recipients
        WHERE recipient IN (SELECT value FROM json_each(?)) AND transfer_id<>? LIMIT 1`,
      )
      .get(input, id, recipientsJson, id);
    if (other) throw rejected();
    if (
      !this.get(id) &&
      this.#db.prepare("SELECT count(*) AS n FROM pending_transfers").get().n >=
        MAX_PENDING_TRANSFERS
    )
      throw busy();
  }
  async #insert({ id, input, recipients }, wire) {
    const head = this.#head();
    const view = await timedAsync("admission.snapshot", () =>
      this.#snapshot(head),
    );
    if (!this.#accepting())
      throw new RpcError(-32004, "Stake epoch is closed to submissions");
    this.#refresh(head, view);
    const queued = { moveId: id, status: "queued" };
    if (this.get(id)) return queued;
    const recipientsJson = JSON.stringify(recipients);
    timed("admission.conflictCheck", () =>
      this.#checkRoom(id, input, recipientsJson),
    );
    const valid = await timedAsync("admission.validate", () =>
      view.canAccept(wire),
    );
    // Check the validation context again before the durable acknowledgement.
    if (!this.#accepting())
      throw new RpcError(-32004, "Stake epoch is closed to submissions");
    if (this.#head() !== head) throw busy();
    if (!valid) throw rejected();
    const start = beginStage();
    this.#db.exec("BEGIN IMMEDIATE");
    try {
      this.#checkRoom(id, input, recipientsJson);
      this.#db
        .prepare(
          "INSERT INTO pending_transfers VALUES(?,?,?,?) ON CONFLICT(id) DO NOTHING",
        )
        .run(id, wire, input, recipients[0]);
      this.#db
        .prepare(
          "INSERT OR IGNORE INTO pending_recipients(recipient,transfer_id) SELECT value,? FROM json_each(?)",
        )
        .run(id, recipientsJson);
      this.#db.exec("COMMIT");
      endStage("journal.admission", start);
    } catch (error) {
      this.#db.exec("ROLLBACK");
      endStage("journal.admission", start, true);
      throw error;
    }
    return queued;
  }
  async submit(wire) {
    let move;
    try {
      move = timed("admission.decodeMove", () =>
        submittedMove(this.#chainId, wire, this.#payoutWireBytes),
      );
    } catch {
      throw rejected();
    }
    const { id } = move;
    if (!this.#accepting())
      throw new RpcError(-32004, "Stake epoch is closed to submissions");
    if (this.#cleanHead === this.#head() && this.get(id))
      return { moveId: id, status: "queued" };
    if (this.#checks.has(id)) return this.#checks.get(id);
    if (this.#checks.size >= MAX_CHECKS) throw busy();
    const check = this.#insert(move, wire).finally(() =>
      this.#checks.delete(id),
    );
    this.#checks.set(id, check);
    return check;
  }
  async batch(seeded, lastProposed) {
    const capacity = proposalCapacity(this.#payoutWireBytes);
    if (!Array.isArray(seeded) || seeded.length > capacity)
      throw Error("Invalid configured batch");
    if (!this.ids().length) return seeded;
    const head = this.#head();
    const view = await this.#snapshot(head);
    if (this.#head() !== head) return null;
    this.#refresh(head, view);
    const queued = this.#db
      .prepare("SELECT id,wire FROM pending_transfers ORDER BY rowid")
      .all();
    // Oldest submission wins ties. Rotate past previous proposals, then retry
    // them until a locally committed anchor includes or invalidates the wire.
    queued.sort(
      (a, b) => (lastProposed.get(a.id) ?? 0) - (lastProposed.get(b.id) ?? 0),
    );
    const wires = [...seeded];
    let size = wires.reduce((n, wire) => n + wireBytes(wire), 0);
    for (const { wire } of queued) {
      if (wires.length === capacity) break;
      if (
        !wires.includes(wire) &&
        size + wireBytes(wire) <= MAX_PROPOSAL_BYTES
      ) {
        wires.push(wire);
        size += wireBytes(wire);
      }
    }
    return wires;
  }
  close() {
    this.#db.close();
  }
}
