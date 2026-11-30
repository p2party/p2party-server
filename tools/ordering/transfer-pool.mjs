import { timed, timedAsync, beginStage, endStage } from "./profile.ts";
import { DatabaseSync } from "node:sqlite";
import { RpcError } from "../../src/ledger/config.ts";
import { submittedMove } from "./payout-witness.ts";
import { transferWireSizes } from "../../clients/evm/src/suites.ts";
import { MAX_PROPOSAL_BYTES, proposalCapacity, wireBytes } from "./dag.mjs";

export const MAX_PENDING_TRANSFERS = 256;
export const largestLegacyWire = Math.max(...transferWireSizes);
export const MAX_SUBMISSION_BATCH = 8;
const MAX_CHECKS = 2;
const busy = () => new RpcError(-32005, "Validator busy; retry");
const rejected = () => new RpcError(-32010, "Transfer rejected");

// The validator has already checked this journal's pinned identity. Pending
// wires are local submission records. Only the DAG and replay determine order.
export class TransferPool {
  #db;
  #chainId;
  #payoutWireBytes;
  #pendingByteBudget;
  #head;
  #snapshot;
  #accepting;
  #checks = new Map();
  #cleanHead;
  #lastView;
  #groupBusy = false;
  constructor(
    journal,
    chainId,
    { head, snapshot, accepting, payoutWireBytes },
  ) {
    this.#chainId = chainId;
    this.#payoutWireBytes = payoutWireBytes;
    // Keep the original 64 maximum-size wires' storage bound, while fitting
    // more smaller, independently authorized payments into the same budget.
    this.#pendingByteBudget =
      64 * Math.max(largestLegacyWire, payoutWireBytes ?? 0);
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
      this.#lastView = view;
    }
  }
  #admissionSnapshot(head, wires) {
    const previous = this.#lastView;
    const current = this.#snapshot(head);
    if (head === this.#cleanHead || !previous?.preverify) return current;
    // Authorize in the preceding immutable view while this anchor executes.
    // The returned view always checks its own input, expiry and conflicts.
    const warm = async () => {
      for (let i = 0; i < wires.length; i += MAX_CHECKS) {
        await Promise.all(
          wires
            .slice(i, i + MAX_CHECKS)
            .map((wire) => previous.preverify(wire)),
        );
      }
    };
    return Promise.all([current, timedAsync("admission.preverify", warm)]).then(
      ([view]) => view,
    );
  }
  async refresh() {
    if (!this.ids().length) return;
    const head = this.#head();
    const view = await this.#snapshot(head);
    if (this.#head() === head) this.#refresh(head, view);
  }
  #checkRoom(id, input, recipientsJson, wire) {
    const other = this.#db
      .prepare(
        `SELECT id FROM pending_transfers WHERE input=? AND id<>?
        UNION ALL SELECT transfer_id FROM pending_recipients
        WHERE recipient IN (SELECT value FROM json_each(?)) AND transfer_id<>? LIMIT 1`,
      )
      .get(input, id, recipientsJson, id);
    if (other) throw rejected();
    if (this.get(id)) return;
    // SQLite can read octet_length from the record header without loading its text.
    const { count, bytes } = this.#db
      .prepare(
        "SELECT count(*) AS count, coalesce(sum((octet_length(wire)-2)/2),0) AS bytes FROM pending_transfers",
      )
      .get();
    if (
      count >= MAX_PENDING_TRANSFERS ||
      bytes + wireBytes(wire) > this.#pendingByteBudget
    )
      throw busy();
  }
  async #insert({ id, input, recipients }, wire) {
    const head = this.#head();
    const view = await timedAsync("admission.snapshot", () =>
      this.#admissionSnapshot(head, [wire]),
    );
    if (!this.#accepting())
      throw new RpcError(-32004, "Stake epoch is closed to submissions");
    this.#refresh(head, view);
    const queued = { moveId: id, status: "queued" };
    if (this.get(id)) return queued;
    const recipientsJson = JSON.stringify(recipients);
    timed("admission.conflictCheck", () =>
      this.#checkRoom(id, input, recipientsJson, wire),
    );
    const valid = await timedAsync("admission.validate", () =>
      view.canAccept(wire),
    );
    // Check the validation context again before the durable acknowledgement.
    if (!this.#accepting())
      throw new RpcError(-32004, "Stake epoch is closed to submissions");
    if (this.#head() !== head) throw busy();
    if (!valid) throw rejected();
    this.#commit([{ id, input, recipients, recipientsJson, wire }]);
    return queued;
  }
  #commit(moves) {
    const start = beginStage();
    this.#db.exec("BEGIN IMMEDIATE");
    try {
      const insert = this.#db.prepare(
        "INSERT INTO pending_transfers VALUES(?,?,?,?) ON CONFLICT(id) DO NOTHING",
      );
      const reserve = this.#db.prepare(
        "INSERT OR IGNORE INTO pending_recipients(recipient,transfer_id) SELECT value,? FROM json_each(?)",
      );
      for (const { id, input, recipients, recipientsJson, wire } of moves) {
        this.#checkRoom(id, input, recipientsJson, wire);
        insert.run(id, wire, input, recipients[0]);
        reserve.run(id, recipientsJson);
      }
      this.#db.exec("COMMIT");
      endStage("journal.admission", start);
    } catch (error) {
      this.#db.exec("ROLLBACK");
      endStage("journal.admission", start, true);
      throw error;
    }
  }
  /** Each payment retains its own authorization and receipt. Only the local
   * durable queue write is shared. A conflict rolls back every new reservation. */
  async submitGroup(wires) {
    if (
      !Array.isArray(wires) ||
      !wires.length ||
      wires.length > MAX_SUBMISSION_BATCH
    )
      throw rejected();
    if (this.#groupBusy) throw busy();
    this.#groupBusy = true;
    try {
      const moves = wires.map((wire) => {
        let move;
        try {
          move = submittedMove(this.#chainId, wire, this.#payoutWireBytes);
        } catch {
          throw rejected();
        }
        return {
          ...move,
          wire,
          recipientsJson: JSON.stringify(move.recipients),
        };
      });
      if (new Set(moves.map((m) => m.id)).size !== moves.length)
        throw rejected();
      if (!this.#accepting())
        throw new RpcError(-32004, "Stake epoch is closed to submissions");
      const head = this.#head();
      const view = await timedAsync("admission.snapshot", () =>
        this.#admissionSnapshot(
          head,
          moves.map((m) => m.wire),
        ),
      );
      this.#refresh(head, view);
      const fresh = moves.filter((m) => !this.get(m.id));
      for (const m of fresh)
        this.#checkRoom(m.id, m.input, m.recipientsJson, m.wire);
      // Bound worker pressure independently of the RPC group size.
      for (let first = 0; first < fresh.length; first += MAX_CHECKS) {
        const results = await Promise.all(
          fresh
            .slice(first, first + MAX_CHECKS)
            .map((m) =>
              timedAsync("admission.validate", () => view.canAccept(m.wire)),
            ),
        );
        if (results.some((valid) => !valid)) throw rejected();
      }
      if (!this.#accepting())
        throw new RpcError(-32004, "Stake epoch is closed to submissions");
      if (head !== this.#head()) throw busy();
      if (fresh.length) this.#commit(fresh);
      return moves.map(({ id }) => ({ moveId: id, status: "queued" }));
    } finally {
      this.#groupBusy = false;
    }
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
