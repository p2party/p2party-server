/**
 * The shape checks every signaling frame handler shares: a frame is a JSON
 * object (not an array, not null) with exactly the keys its type allows.
 */

/** A JSON object: not null, not an array. */
export const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);

/**
 * Whether `value` has every key of `required`, and no key outside
 * `required` and `optional`.
 */
export const hasExactKeys = (
  value: object,
  required: readonly string[],
  optional: readonly string[] = [],
): boolean => {
  const keys = Object.keys(value);
  return (
    required.every((key) => keys.includes(key)) &&
    keys.every((key) => required.includes(key) || optional.includes(key))
  );
};
