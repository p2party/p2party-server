import type { GrantSource } from "../../src/relay/sourceGrants";

let next = 0;
/**
 * A network source in a /24 of its own, which no other call shares, so tests
 * of other limits never meet the per-source grant limits (sourceGrants.ts).
 */
export const freshSource = (): GrantSource => {
  const n = next++;
  const prefix = `10.${String((n >> 8) & 255)}.${String(n & 255)}`;
  return { key: `${prefix}.1`, aggregate: `${prefix}.0/24` };
};
