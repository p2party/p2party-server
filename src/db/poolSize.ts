/**
 * Connections in the request pool: DATABASE_URL's connection_limit (1–256,
 * default 10). Read here, apart from the client (src/prismaClient.ts), so
 * that sizing what depends on it (src/utils/loginGate.ts) does not construct
 * a client.
 */
export const requestPoolConnections = (
  databaseUrl: string | undefined = process.env.DATABASE_URL,
): number => {
  let limits: string[] = [];
  try {
    limits = new URL(databaseUrl ?? "").searchParams.getAll("connection_limit");
  } catch {
    return 10;
  }
  if (
    limits.length > 1 ||
    (limits.length &&
      (!/^[1-9][0-9]*$/.test(limits[0]!) || Number(limits[0]) > 256))
  )
    throw new Error(
      "DATABASE_URL connection_limit must be a single integer from 1 to 256",
    );
  return Number(limits[0] ?? 10);
};
