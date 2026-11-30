import { createHash, randomUUID } from "node:crypto";
import {
  closeSync,
  fsyncSync,
  linkSync,
  openSync,
  unlinkSync,
  writeSync,
} from "node:fs";
import { checkPeer, localPeer, peerUrl, verifyReceipt } from "./peer";
import { ReceiptFrontier } from "./receiptFrontier";
import { bytes, hex, hexQuantity, ledgerConfig, quantity } from "./config";
import { ledgerBodyLimit, ledgerRpc } from "./rpc";
import { LedgerStore } from "./store";

export async function verifyPeer(
  store: LedgerStore,
  endpoint: string,
  through?: bigint,
  options: {
    anchor?: { height: bigint; historyHash: Buffer; logRoot: Buffer };
    record?: (id: Buffer) => void;
  } = {},
) {
  const ask = localPeer(endpoint, ledgerBodyLimit(store.config));
  const { peerHeight, identity } = await checkPeer(store, ask);
  const previous = quantity((await store.head()).height);
  if (peerHeight < previous)
    throw new Error("Peer head is behind the locally accepted history");
  const height = through ?? peerHeight;
  if (
    height < 0n ||
    height > peerHeight ||
    (through === undefined && height > 10000n)
  )
    throw new Error("Supply an available verification height for this peer");
  // Fixed-length SHA-512 chain. The initial digest binds the decoded genesis
  // (including suite policy), and each subsequent digest binds order and move.
  let digest = createHash("sha512")
    .update("p2party/replay/v1\0")
    .update(bytes(identity, 32))
    .digest();
  const anchor = options.anchor;
  if (
    anchor &&
    (anchor.height < 0n ||
      anchor.height > height ||
      anchor.historyHash.length !== 64 ||
      anchor.logRoot.length !== 64)
  )
    throw new Error("Previous checkpoint falls outside the requested history");
  if (anchor && anchor.height > previous)
    throw new Error(
      "Catch up the replica to the previous signed height before attesting",
    );
  const frontier = new ReceiptFrontier();
  const checkAnchor = (n: bigint) => {
    if (
      anchor?.height === n &&
      (!digest.equals(anchor.historyHash) ||
        !frontier.root().equals(anchor.logRoot))
    )
      throw new Error(
        "History disagrees with the operator's previous checkpoint",
      );
  };
  checkAnchor(0n);
  for (let n = 1n; n <= height; ++n) {
    const id = await verifyReceipt(
      store,
      n,
      await ask("demos_getTransferByHeight", [hexQuantity(n)]),
      n > previous,
    );
    const position = Buffer.alloc(8);
    position.writeBigUInt64BE(n);
    digest = createHash("sha512")
      .update(digest)
      .update(position)
      .update(id)
      .digest();
    frontier.append(id);
    checkAnchor(n);
    options.record?.(id);
  }
  return {
    chainId: store.config.chainId,
    genesisHash: identity,
    height: hexQuantity(height),
    historyHash: hex(digest),
    logRoot: hex(frontier.root()),
  };
}

if (import.meta.main) {
  const [endpoint, ...args] = process.argv.slice(2);
  const database = process.env.LEDGER_REPLICA_DATABASE_URL;
  if (!endpoint || !database)
    throw new Error(
      "Supply a loopback RPC URL and LEDGER_REPLICA_DATABASE_URL",
    );
  peerUrl(endpoint);
  const targetHeight = args[0]?.startsWith("0x")
    ? quantity(args.shift())
    : undefined;
  let serve = false,
    exportPath: string | undefined;
  let anchor:
    { height: bigint; historyHash: Buffer; logRoot: Buffer } | undefined;
  while (args.length) {
    const flag = args.shift();
    if (flag === "--serve" && !serve) serve = true;
    else if (
      flag === "--export-log" &&
      !exportPath &&
      args[0] &&
      !args[0].startsWith("--")
    )
      exportPath = args.shift();
    else if (flag === "--anchor" && !anchor)
      anchor = {
        height: quantity(args.shift()),
        historyHash: bytes(args.shift(), 64),
        logRoot: bytes(args.shift(), 64),
      };
    else
      throw new Error(
        "Expected optional height, --anchor HEIGHT HISTORY_HASH LOG_ROOT, --export-log NEW_FILE or --serve",
      );
  }
  const db = new URL(database);
  if (
    !["postgres:", "postgresql:"].includes(db.protocol) ||
    !["127.0.0.1", "[::1]", "localhost"].includes(db.hostname) ||
    database === process.env.DATABASE_URL
  )
    throw new Error("Use a separate loopback replica database");
  const config = ledgerConfig(process.env);
  if (!config)
    throw new Error(
      "Supply the ledger genesis, chain ID and native verifier and enable the ledger",
    );
  const store = new LedgerStore(config, database);
  try {
    await store.initialize("replica");
    // Publish a complete file only after every receipt and the prior anchor verified.
    const temp = exportPath
      ? exportPath + "." + randomUUID() + ".tmp"
      : undefined;
    const fd = temp ? openSync(temp, "wx", 0o600) : undefined;
    try {
      const verified = await verifyPeer(store, endpoint, targetHeight, {
        anchor,
        record:
          fd === undefined
            ? undefined
            : (id) => {
                // A short write is possible even for a regular file.
                const line = Buffer.from(hex(id) + "\n", "ascii");
                for (let offset = 0; offset < line.length;) {
                  const written = writeSync(
                    fd,
                    line,
                    offset,
                    line.length - offset,
                  );
                  if (!written) throw new Error("Incomplete receipt export");
                  offset += written;
                }
              },
      });
      if (fd !== undefined && temp && exportPath) {
        fsyncSync(fd);
        linkSync(temp, exportPath);
      }
      console.log(JSON.stringify(verified));
    } finally {
      if (fd !== undefined && temp) {
        try {
          closeSync(fd);
        } finally {
          unlinkSync(temp);
        }
      }
    }
    if (serve) {
      const read = ledgerRpc(store, { readOnly: true });
      const listener = Bun.serve({
        hostname: "127.0.0.1",
        port: 0,
        fetch(req) {
          return ["/rpc", "/rpc/health"].includes(new URL(req.url).pathname)
            ? read(req)
            : new Response(null, { status: 404 });
        },
      });
      console.log(
        "Read-only replica listening at " + new URL("/rpc", listener.url),
      );
      await new Promise<void>((resolve) => {
        const stop = () => {
          process.off("SIGINT", stop);
          process.off("SIGTERM", stop);
          resolve();
        };
        process.once("SIGINT", stop);
        process.once("SIGTERM", stop);
      });
      await listener.stop(true);
    }
  } finally {
    await store.close();
  }
}
