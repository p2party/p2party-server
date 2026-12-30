import { isSuite } from "../../clients/evm/src/suites.ts";
import { execFile } from "node:child_process";
import { bytes, RpcError, type LedgerConfig } from "./config";

export type StoredUnit = {
  id: Buffer;
  weight: string;
  suite: number;
  commitment: Buffer;
  created: string;
  spent: string | null;
};
export function validateTransfer(
  config: LedgerConfig,
  height: bigint,
  input: StoredUnit,
  wire: Buffer,
  signal?: AbortSignal,
  verifyRequest?: (request: Buffer) => Promise<Buffer | null> | null,
): Promise<{
  id: Buffer;
  outputId: Buffer;
  suite: number;
  commitment: Buffer;
}> {
  signal?.throwIfAborted();
  const prefix = Buffer.alloc(183);
  prefix.write("DLV1");
  bytes(config.chainId, 32).copy(prefix, 4);
  prefix[36] = config.spendMask;
  prefix[37] = config.receiveMask;
  prefix.writeBigUInt64BE(height, 38);
  input.id.copy(prefix, 46);
  prefix.writeBigUInt64BE(BigInt(input.weight), 110);
  prefix[118] = input.suite;
  input.commitment.copy(prefix, 119);
  const request = Buffer.concat([prefix, wire]);
  const unavailable = () => new RpcError(-32005, "Native verifier unavailable");
  function decode(out: Buffer | null) {
    if (out === null) throw new RpcError(-32010, "Transfer rejected");
    if (out.length !== 193 || !isSuite(out[128])) throw unavailable();
    return {
      id: out.subarray(0, 64),
      outputId: out.subarray(64, 128),
      suite: out[128],
      commitment: out.subarray(129),
    };
  }
  if (verifyRequest)
    return Promise.resolve()
      .then(() => verifyRequest(request))
      .catch(() => {
        throw unavailable();
      })
      .then(decode);
  return new Promise<Buffer | null>((resolve, reject) => {
    const child = execFile(
      config.verifier,
      [],
      {
        env: {},
        timeout: 3000,
        signal,
        killSignal: "SIGKILL",
        maxBuffer: 512,
        encoding: "buffer",
      },
      (err, out) => {
        if (err?.code === 1) resolve(null);
        else if (err) reject(unavailable());
        else resolve(out);
      },
    );
    // Early rejection can close the pipe before the kernel has copied the request.
    child.stdin!.on("error", () => {});
    child.stdin!.end(request);
  }).then(decode);
}
