// A local recipient-bound handoff. The payer keeps the opening until delivery.
import { randomBytes } from "node:crypto";
import { closeSync, openSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import {
  hex,
  lengths,
  quantity,
  receiveOwner,
  sha512,
} from "../../clients/evm/src/wire.ts";
import { fields, fixed } from "./committee.mjs";
import { verifyCertifiedTransfer } from "./certified-transfer.ts";

function invoiceKey(request) {
  return {
    suite: request.suite,
    publicKey: fixed(request.publicKey, lengths(request.suite).key),
  };
}

function invoiceWeight(weight) {
  const n = quantity(weight);
  if (n === 0n || (n & (n - 1n)) !== 0n)
    throw Error("Expected a positive native unit weight");
}

// Only the commitment goes into the online funding transfer. The request
// and the opening use different channels and have different recipients.
export function prepareOfflineFunding(committee, request) {
  if (
    request.chainId !== committee.chainId ||
    request.genesisHash !== committee.genesisHash ||
    request.committeeId !== committee.committeeId
  )
    throw Error("Invoice differs from pinned funding committee");
  const key = invoiceKey(request);
  invoiceWeight(request.weight);
  if (request.id !== hex(sha512(key.publicKey)))
    throw Error("Invoice key differs from its ID");
  const opening = randomBytes(32);
  return {
    recipient: receiveOwner(key, opening),
    weight: request.weight,
    chainId: request.chainId,
    opening: hex(opening),
  };
}

export function openOfflineInvoices(path) {
  closeSync(openSync(path, "a", 0o600));
  const db = new DatabaseSync(path);
  db.exec(`
    PRAGMA synchronous = FULL;
    PRAGMA busy_timeout = 5000;
    CREATE TABLE IF NOT EXISTS invoices (
      id TEXT PRIMARY KEY, chain_id TEXT NOT NULL, genesis TEXT NOT NULL,
      committee TEXT NOT NULL, suite INTEGER NOT NULL, public_key TEXT NOT NULL,
      weight TEXT NOT NULL, output_id TEXT UNIQUE, opening TEXT, height TEXT
    ) STRICT;
  `);
  const find = db.prepare("SELECT * FROM invoices WHERE id = ?");
  return {
    // Issue once with a fresh key held exclusively by this receiver. The
    // invoice ID also prevents the same key from being assigned to two sales.
    issue(committee, receiver, weight) {
      invoiceWeight(weight);
      const id = hex(sha512(receiver.publicKey));
      const request = {
        id,
        chainId: committee.chainId,
        genesisHash: committee.genesisHash,
        committeeId: committee.committeeId,
        suite: receiver.suite,
        publicKey: hex(receiver.publicKey),
        weight,
      };
      invoiceKey(request);
      db.prepare(
        "INSERT INTO invoices (id,chain_id,genesis,committee,suite,public_key,weight) VALUES (?,?,?,?,?,?,?)",
      ).run(
        id,
        request.chainId,
        request.genesisHash,
        committee.committeeId,
        request.suite,
        request.publicKey,
        weight,
      );
      return request;
    },
    // All trust inputs come from the receiver. The courier supplies only a
    // historical funding proof and opening. This path does no network I/O.
    accept(committee, id, handoff) {
      const invoice = find.get(id);
      if (
        !invoice ||
        invoice.chain_id !== committee.chainId ||
        invoice.genesis !== committee.genesisHash ||
        invoice.committee !== committee.committeeId
      )
        throw Error("Invoice differs from pinned funding committee");
      fields(handoff, ["funding", "opening"]);
      const opening = fixed(handoff.opening, 32);
      const owner = receiveOwner(
        invoiceKey({ suite: invoice.suite, publicKey: invoice.public_key }),
        opening,
      );
      const { funding } = handoff;
      const accepted = verifyCertifiedTransfer(
        committee,
        funding.receipt.id,
        funding,
      );
      const wire = fixed(
        funding.receipt.wire,
        (funding.receipt.wire.length - 2) / 2,
      );
      if (
        wire[115] !== owner.suite ||
        hex(wire.subarray(116, 180)) !== owner.commitment ||
        wire.readBigUInt64BE(98) !== BigInt(invoice.weight) ||
        !Array.isArray(committee.bondedOutputs) ||
        committee.bondedOutputs.includes(accepted.outputId)
      )
        throw Error("Certified funding differs from the invoice");
      const height = "0x" + (BigInt(accepted.index) + 1n).toString(16);
      // An atomic compare-and-set persists the opening before the till can
      // acknowledge delivery. A second process or retry cannot credit it again.
      const changed = db
        .prepare(
          "UPDATE invoices SET output_id=?, opening=?, height=? WHERE id=? AND output_id IS NULL",
        )
        .run(accepted.outputId, hex(opening), height, id).changes;
      if (!changed && find.get(id).output_id !== accepted.outputId)
        throw Error("Invoice already accepted different funding");
      return {
        status: changed ? "accepted" : "already-accepted",
        outputId: accepted.outputId,
      };
    },
    // Read the recipient's spending material after restart. The certified
    // height describes funding only. A wallet must sync for a current balance.
    payment(id) {
      const invoice = find.get(id);
      if (!invoice?.output_id) throw Error("Invoice has no accepted funding");
      const nonce = fixed(invoice.opening, 32);
      const owner = receiveOwner(
        invoiceKey({ suite: invoice.suite, publicKey: invoice.public_key }),
        nonce,
      );
      return {
        nonce,
        input: {
          ...owner,
          id: invoice.output_id,
          weight: invoice.weight,
          createdHeight: invoice.height,
          spentHeight: null,
        },
      };
    },
    close: () => db.close(),
  };
}
