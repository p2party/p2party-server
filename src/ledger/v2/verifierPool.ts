import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { constants, createReadStream } from "node:fs";
import { chmod, copyFile, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import {
  decodeMoveVerdict,
  decodeSignatureVerdict,
  encodeCheckMove,
  encodeSignatureCheck,
  isHex,
  MAX_REPLY,
  RULES_REQUEST,
  type MoveCheck,
  type MoveVerdict,
  type SignatureCheck,
} from "./frames";

export type VerifierOptions = {
  executable: string;
  sha512: string;
  rulesDigest: string;
  size: number;
  timeoutMs?: number;
};
export type VerifierPool = {
  checkMove(check: MoveCheck): Promise<MoveVerdict>;
  verifySignature(check: SignatureCheck): Promise<boolean>;
  close(): Promise<void>;
};
export class VerifierBusyError extends Error {
  constructor() {
    super("All native verifiers are busy");
  }
}

type Pending = {
  resolve: (body: Buffer) => void;
  reject: (err: Error) => void;
  timer: ReturnType<typeof setTimeout>;
};

// The read-only process has one outstanding request. It receives no key
// directory, database credentials or application environment.
class Worker {
  private readonly child;
  private readonly exited: Promise<void>;
  private pending?: Pending;
  private failure?: Error;
  private received: Buffer = Buffer.alloc(0);

  constructor(
    executable: string,
    private readonly timeoutMs: number,
  ) {
    const child = spawn(executable, [], {
      stdio: ["pipe", "pipe", "ignore"],
      env: {},
    });
    this.child = child;
    this.exited = new Promise((resolve) =>
      child.once("close", () => {
        this.fail(new Error("Native verifier exited"));
        resolve();
      }),
    );
    child.on("error", (err) => this.fail(err));
    child.stdin.on("error", (err) => this.fail(err));
    child.stdout.on("error", (err) => this.fail(err));
    child.stdout.on("data", (chunk: Buffer) => this.receive(chunk));
  }

  private fail(err: Error) {
    if (this.failure) return;
    this.failure = err;
    const pending = this.pending;
    this.pending = undefined;
    if (pending) {
      clearTimeout(pending.timer);
      pending.reject(err);
    }
    this.child.kill("SIGKILL");
  }

  private receive(chunk: Buffer) {
    const pending = this.pending;
    if (!pending || chunk.length + this.received.length > MAX_REPLY + 4)
      return this.fail(new Error("Unexpected native verifier output"));
    this.received = Buffer.concat([this.received, chunk]);
    if (this.received.length < 4) return;
    const count = this.received.readUInt32BE();
    if (count < 1 || count > MAX_REPLY || this.received.length > count + 4)
      return this.fail(new Error("Invalid native reply length"));
    if (this.received.length < count + 4) return;
    const body = this.received.subarray(4);
    this.received = Buffer.alloc(0);
    this.pending = undefined;
    clearTimeout(pending.timer);
    pending.resolve(body);
  }

  request(frame: Buffer): Promise<Buffer> {
    if (this.failure) return Promise.reject(this.failure);
    if (this.pending) throw new Error("Native verifier already has a request");
    return new Promise((resolve, reject) => {
      const timer = setTimeout(
        () => this.fail(new Error("Native verifier timed out")),
        this.timeoutMs,
      );
      this.pending = { resolve, reject, timer };
      this.child.stdin.write(frame);
    });
  }

  stop(): Promise<void> {
    this.fail(new Error("Native verifier closed"));
    return this.exited;
  }
}

export async function createVerifierPool(
  options: VerifierOptions,
): Promise<VerifierPool> {
  const { executable, sha512, rulesDigest, size, timeoutMs = 5000 } = options;
  if (!isAbsolute(executable) || !isHex(sha512, 64) || !isHex(rulesDigest, 64))
    throw new Error(
      "An absolute worker path and both trusted digests are required",
    );
  if (
    !Number.isInteger(size) ||
    size < 1 ||
    size > 16 ||
    !Number.isInteger(timeoutMs) ||
    timeoutMs < 1 ||
    timeoutMs > 60000
  )
    throw new RangeError("Invalid native verifier pool size or timeout");

  const directory = await mkdtemp(join(tmpdir(), "p2party-v2-verifier-"));
  const image = join(directory, "worker");
  type Slot = { busy: boolean; worker?: Worker };
  const slots: Slot[] = Array.from({ length: size }, () => ({ busy: false }));
  let closing: Promise<void> | undefined;
  function close(): Promise<void> {
    closing ??= Promise.all(slots.map((slot) => slot.worker?.stop())).then(() =>
      rm(directory, { recursive: true, force: true }),
    );
    return closing;
  }
  async function start(slot: Slot) {
    if (closing) throw new Error("Native verifier pool closed");
    const worker = new Worker(image, timeoutMs);
    slot.worker = worker;
    const reply = await worker.request(RULES_REQUEST);
    if (
      reply.length !== 65 ||
      reply[0] !== 1 ||
      reply.toString("hex", 1) !== rulesDigest
    )
      throw new Error("Native verifier rules digest mismatch");
    return worker;
  }
  try {
    // Check the exact private copy executed by every worker, including restarts.
    await copyFile(executable, image, constants.COPYFILE_EXCL);
    await chmod(image, 0o500);
    const hash = createHash("sha512");
    for await (const chunk of createReadStream(image)) hash.update(chunk);
    if (hash.digest("hex") !== sha512)
      throw new Error("Native verifier SHA-512 mismatch");
    for (const slot of slots) await start(slot);
  } catch (error) {
    await close();
    throw error;
  }

  async function execute<T>(
    request: () => Buffer,
    decode: (body: Buffer) => T,
  ): Promise<T> {
    if (closing) throw new Error("Native verifier pool closed");
    const slot = slots.find((s) => !s.busy);
    if (!slot) throw new VerifierBusyError();
    const frame = request();
    slot.busy = true;
    try {
      for (let attempt = 0; ; attempt++) {
        try {
          const worker = slot.worker ?? (await start(slot));
          return decode(await worker.request(frame));
        } catch (error) {
          await slot.worker?.stop();
          slot.worker = undefined;
          if (closing || attempt === 1) throw error;
        }
      }
    } finally {
      slot.busy = false;
    }
  }
  return {
    checkMove: (check) =>
      execute(() => encodeCheckMove(check), decodeMoveVerdict),
    verifySignature: (check) =>
      execute(() => encodeSignatureCheck(check), decodeSignatureVerdict),
    close,
  };
}
