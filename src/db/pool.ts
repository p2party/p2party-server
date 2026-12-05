import pg from "pg";

import { postgresConnection } from "./ssl";
import { requestPoolConnections } from "./poolSize";
import databaseDeadlines from "./deadlines.json";

/**
 * The signaling worker's request pool: door mode's queries (src/door/store.ts)
 * run on it as plain SQL. Only the migrations use Prisma (its CLI); nothing
 * at runtime does.
 */
const connectionString = process.env.DATABASE_URL;
if (!connectionString)
  throw new Error("p2party: DATABASE_URL is required: a postgresql:// URL.");

// One TLS decision for every connection (src/db/ssl.ts).
const pgConnection = postgresConnection(connectionString);

/** Connections in the request pool, from DATABASE_URL's connection_limit. */
const POOL_CONNECTIONS = requestPoolConnections(pgConnection.connectionString);

export const pgPool = new pg.Pool({
  max: POOL_CONNECTIONS,
  connectionString: pgConnection.connectionString,
  ssl: pgConnection.ssl,
  connectionTimeoutMillis: databaseDeadlines.poolAcquireMs,
  statement_timeout: databaseDeadlines.poolStatementMs,
  query_timeout: databaseDeadlines.poolReadMs,
  keepAlive: true,
  keepAliveInitialDelayMillis: databaseDeadlines.poolReadMs,
});
