import { createHash } from "node:crypto";
import { Bookings, ServiceError } from "../../src/rendezvous/bookings";
import { workInput, meetsDifficulty } from "../../src/admission/work";
export function solve(puzzle: { challenge: string; difficulty: number }) {
  const work = workInput(puzzle.challenge);
  for (let nonce = 0; ; nonce++) {
    work.writeBigUInt64BE(BigInt(nonce), work.length - 8);
    if (
      meetsDifficulty(
        createHash("sha512").update(work).digest(),
        puzzle.difficulty,
      )
    )
      return {
        challenge: puzzle.challenge,
        nonce: work.subarray(-8).toString("hex"),
      };
  }
}

export async function sponsoredWork(
  bookings: Bookings,
  key: string,
  claim?: string,
) {
  try {
    await bookings.reserve(key, 0, 0, claim);
  } catch (error) {
    if (
      error instanceof ServiceError &&
      error.code === "puzzle_required" &&
      typeof error.details?.challenge === "string" &&
      typeof error.details.difficulty === "number"
    ) {
      return solve({
        challenge: error.details.challenge,
        difficulty: error.details.difficulty,
      });
    }
    throw error;
  }
  throw Error("Expected a fresh sponsored booking to require work");
}

export async function reserveSponsored(
  bookings: Bookings,
  key: string,
  claim?: string,
) {
  return bookings.reserve(
    key,
    0,
    0,
    claim,
    await sponsoredWork(bookings, key, claim),
  );
}
