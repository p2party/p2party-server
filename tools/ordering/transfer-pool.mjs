import { DatabaseSync } from "node:sqlite";
import { RpcError } from "../../src/ledger/config.ts";
import { nativeMoveId } from "./dag.mjs";

export const MAX_PENDING_TRANSFERS = 64;
const MAX_CHECKS = 2;
const busy = () => new RpcError(-32005, "Validator busy; retry");
const rejected = () => new RpcError(-32010, "Transfer rejected");

// The validator has already checked this journal's pinned identity. Pending
// wires are local submission records. Only the DAG and replay determine order.
export class TransferPool {
  #db;
  #chainId;
  #head;
  #snapshot;
  #accepting;
  #checks = new Map();
  #cleanHead;
  constructor(journal, chainId, { head, snapshot, accepting }) {
    this.#chainId = chainId;
    this.#head = head;
    this.#snapshot = snapshot;
    this.#accepting = accepting;
    this.#db = new DatabaseSync(journal);
    this.#db.exec(`
      PRAGMA synchronous=FULL;
      PRAGMA busy_timeout=5000;
      CREATE TABLE IF NOT EXISTS pending_transfers (
        id TEXT PRIMARY KEY, wire TEXT NOT NULL,
        input TEXT NOT NULL UNIQUE, recipient TEXT NOT NULL UNIQUE
      );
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
      this.#prune(view.stillEligible);
      this.#cleanHead = head;
    }
  }
  async refresh() {
    if (!this.ids().length) return;
    const head = this.#head();
    const view = await this.#snapshot(head);
    if (this.#head() === head) this.#refresh(head, view);
  }
  #checkRoom(id, input, recipient) {
    const other = this.#db
      .prepare("SELECT id FROM pending_transfers WHERE input=? OR recipient=?")
      .get(input, recipient);
    if (other && other.id !== id) throw rejected();
    if (
      !other &&
      this.#db.prepare("SELECT count(*) AS n FROM pending_transfers").get().n >=
        MAX_PENDING_TRANSFERS
    )
      throw busy();
  }
  async #insert(id, wire) {
    const head = this.#head();
    const view = await this.#snapshot(head);
    if (!this.#accepting())
      throw new RpcError(-32004, "Stake epoch is closed to submissions");
    this.#refresh(head, view);
    const queued = { moveId: id, status: "queued" };
    if (this.get(id)) return queued;
    const input = wire.slice(70, 198),
      recipient = wire.slice(234, 362);
    this.#checkRoom(id, input, recipient);
    const valid = await view.canAccept(wire);
    // Check the validation context again before the durable acknowledgement.
    if (!this.#accepting())
      throw new RpcError(-32004, "Stake epoch is closed to submissions");
    if (this.#head() !== head) throw busy();
    if (!valid) throw rejected();
    this.#db.exec("BEGIN IMMEDIATE");
    try {
      this.#checkRoom(id, input, recipient);
      this.#db
        .prepare(
          "INSERT INTO pending_transfers VALUES(?,?,?,?) ON CONFLICT(id) DO NOTHING",
        )
        .run(id, wire, input, recipient);
      this.#db.exec("COMMIT");
    } catch (error) {
      this.#db.exec("ROLLBACK");
      throw error;
    }
    return queued;
  }
  async submit(wire) {
    let id;
    try {
      id = nativeMoveId(this.#chainId, wire);
    } catch {
      throw rejected();
    }
    if (!this.#accepting())
      throw new RpcError(-32004, "Stake epoch is closed to submissions");
    if (this.#cleanHead === this.#head() && this.get(id))
      return { moveId: id, status: "queued" };
    if (this.#checks.has(id)) return this.#checks.get(id);
    if (this.#checks.size >= MAX_CHECKS) throw busy();
    const check = this.#insert(id, wire).finally(() => this.#checks.delete(id));
    this.#checks.set(id, check);
    return check;
  }
  async batch(seeded, lastProposed) {
    if (!Array.isArray(seeded) || seeded.length > 16)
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
    for (const { wire } of queued) {
      if (wires.length === 16) break;
      if (!wires.includes(wire)) wires.push(wire);
    }
    return wires;
  }
  close() {
    this.#db.close();
  }
}
