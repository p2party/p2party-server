import type { PoolClient } from "pg";
import type { SuiteRetirement } from "../../clients/evm/src/suites";

type Pinned = {
  suite: number;
  receive_from: string;
  spend_from: string | null;
};

async function storedRules(c: PoolClient): Promise<Pinned[]> {
  const result = await c.query<Pinned>(
    "SELECT suite,receive_from,spend_from FROM p2party_ledger.suite_retirements",
  );
  return result.rows;
}

// Both read-only deployment preflight and the locked migration check the same transitions.
function pendingRules(
  rules: readonly SuiteRetirement[],
  stored: readonly Pinned[],
  height: bigint,
) {
  for (const previous of stored) {
    const rule = rules.find((r) => r.suite === previous.suite);
    if (
      !rule ||
      BigInt(rule.stopReceivingAt) !== BigInt(previous.receive_from) ||
      (previous.spend_from !== null &&
        (rule.stopSpendingAt === undefined ||
          BigInt(rule.stopSpendingAt) !== BigInt(previous.spend_from)))
    )
      throw new Error(
        "Configured suite retirement differs from the pinned ledger rules",
      );
  }
  return rules.filter((rule) => {
    const previous = stored.find((r) => r.suite === rule.suite);
    const addingSpend =
      previous?.spend_from == null && rule.stopSpendingAt !== undefined;
    if (
      (!previous && BigInt(rule.stopReceivingAt) <= height) ||
      (addingSpend && BigInt(rule.stopSpendingAt!) <= height)
    )
      throw new Error("Cannot retire a signature suite retroactively");
    return !previous || addingSpend;
  });
}

export async function preflightSuiteRetirements(
  c: PoolClient,
  rules: readonly SuiteRetirement[],
  height: bigint,
) {
  const table = await c.query(
    "SELECT to_regclass('p2party_ledger.suite_retirements') AS name",
  );
  pendingRules(rules, table.rows[0].name ? await storedRules(c) : [], height);
}

/** The migration lock serializes nodes installing policy. The chain row also
 * orders it against submissions already being verified by other workers. */
export async function pinSuiteRetirements(
  c: PoolClient,
  rules: readonly SuiteRetirement[],
) {
  const stored = await storedRules(c);
  if (!rules.length && !stored.length) return;
  const head = await c.query<{ height: string }>(
    "SELECT height FROM p2party_ledger.chain WHERE singleton FOR UPDATE",
  );
  for (const rule of pendingRules(
    rules,
    stored,
    BigInt(head.rows[0]?.height ?? 0),
  )) {
    await c.query(
      `INSERT INTO p2party_ledger.suite_retirements(suite,receive_from,spend_from)
       VALUES($1,$2,$3) ON CONFLICT(suite) DO UPDATE SET spend_from=EXCLUDED.spend_from`,
      [
        rule.suite,
        BigInt(rule.stopReceivingAt).toString(),
        rule.stopSpendingAt === undefined
          ? null
          : BigInt(rule.stopSpendingAt).toString(),
      ],
    );
  }
  // Install the database guard on the first real schedule only. Ordinary
  // payments on an unscheduled network incur no extra trigger or index work.
  if (!stored.length)
    await c.query(`
      CREATE INDEX IF NOT EXISTS units_created_height ON p2party_ledger.units(created);
      CREATE FUNCTION p2party_ledger.check_retired_suites() RETURNS trigger
      LANGUAGE plpgsql AS $$
      BEGIN
        IF EXISTS (SELECT FROM p2party_ledger.units u JOIN p2party_ledger.suite_retirements r USING (suite)
                   WHERE u.id=NEW.input_id AND r.spend_from<=NEW.height)
           OR EXISTS (SELECT FROM p2party_ledger.units u JOIN p2party_ledger.suite_retirements r USING (suite)
                      WHERE u.created=NEW.height AND r.receive_from<=NEW.height) THEN
          RAISE EXCEPTION 'Retired signature suite at this height' USING ERRCODE='P2501';
        END IF;
        RETURN NEW;
      END $$;
      CREATE TRIGGER enforce_suite_retirements BEFORE INSERT ON p2party_ledger.transfers
        FOR EACH ROW EXECUTE FUNCTION p2party_ledger.check_retired_suites();
    `);
}
