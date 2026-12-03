import {
  createHash,
  createHmac,
  randomBytes,
  timingSafeEqual,
} from "node:crypto";

const hash = (data: string | Buffer) =>
  createHash("sha256").update(data).digest();
const workDomain = Buffer.from("p2party/admission/work/v1\0");

// The same input as the measured browser worker: domain, challenge hash, u64 nonce.
export function workInput(challenge: string) {
  return Buffer.concat([workDomain, hash(challenge), Buffer.alloc(8)]);
}

export function meetsDifficulty(digest: Uint8Array, bits: number) {
  if (!Number.isInteger(bits) || bits < 1 || bits > 24) return false;
  for (let i = 0; i < bits >>> 3; i++) if (digest[i] !== 0) return false;
  return (bits & 7) === 0 || digest[bits >>> 3] >>> (8 - (bits & 7)) === 0;
}

export interface WorkSolution {
  challenge: string;
  nonce: string;
}

export class AdmissionWork {
  constructor(
    private readonly key: string,
    private readonly service: string,
  ) {}

  private mac(payload: string) {
    return createHmac("sha256", this.key)
      .update("p2party/admission/challenge/v1\0")
      .update(payload)
      .digest();
  }

  issue(profile: string, binding: string, difficulty: number, now: number) {
    const expiresAt = now + 30_000;
    const payload = Buffer.from(
      JSON.stringify({
        policy: { version: 1, service: this.service, profile, difficulty },
        binding,
        expiresAt,
        seed: randomBytes(16).toString("hex"),
      }),
    ).toString("base64url");
    return {
      challenge: payload + "." + this.mac(payload).toString("base64url"),
      difficulty,
      expiresAt,
    };
  }

  verify(
    profile: string,
    binding: string,
    solution: WorkSolution,
  ): { id: Buffer; expiresAt: number } | undefined {
    if (
      typeof solution?.challenge !== "string" ||
      solution.challenge.length > 2048 ||
      typeof solution.nonce !== "string" ||
      !/^[0-9a-f]{16}$/.test(solution.nonce)
    )
      return;
    const parts = /^([A-Za-z0-9_-]+)\.([A-Za-z0-9_-]{43})$/.exec(
      solution.challenge,
    );
    if (!parts) return;
    // Compare canonical signatures so alternate encodings cannot create new puzzle IDs.
    const signature = this.mac(parts[1]).toString("base64url");
    if (!timingSafeEqual(Buffer.from(parts[2]), Buffer.from(signature))) return;
    const claim = JSON.parse(
      Buffer.from(parts[1], "base64url").toString("utf8"),
    );
    if (
      claim.policy.version !== 1 ||
      claim.policy.service !== this.service ||
      claim.policy.profile !== profile ||
      claim.binding !== binding
    )
      return;
    const input = workInput(solution.challenge);
    Buffer.from(solution.nonce, "hex").copy(input, input.length - 8);
    if (meetsDifficulty(hash(input), claim.policy.difficulty))
      return { id: hash(solution.challenge), expiresAt: claim.expiresAt };
  }
}
