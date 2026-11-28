import { expect, test } from "bun:test";
import {
  ledgerConfig,
  ledgerCorsOrigins,
  bytes,
  quantity,
} from "../src/ledger/config";
import {
  ledgerRpc,
  RPC_BODIES,
  RPC_BODIES_PER_AGGREGATE,
  RPC_BODIES_PER_COARSE_PREFIX,
  RPC_BODIES_PER_SOURCE,
  RPC_BODY_DEADLINE_MS,
  RPC_IN_FLIGHT,
} from "../src/ledger/rpc";
import type { LedgerStore } from "../src/ledger/store";

const rpc = () =>
  ledgerRpc({
    config: { rpcChainId: 77, corsOrigins: [] },
  } as unknown as LedgerStore);
const request = (body: BodyInit) =>
  new Request("http://localhost/rpc", {
    method: "POST",
    headers: { "content-type": "application/json; charset=utf-8" },
    body,
  });
test("ledger startup requires explicit opt-in, chain identity and native verifier", () => {
  expect(ledgerConfig({})).toBeUndefined();
  expect(
    ledgerConfig({ LEDGER_ENABLED: "false", LEDGER_VERIFIER: "/missing" }),
  ).toBeUndefined();
  expect(() => ledgerConfig({ LEDGER_ENABLED: "yes" })).toThrow();
  expect(() => ledgerConfig({ LEDGER_ENABLED: "true" })).toThrow();
  for (const invalid of ["0x", "0x00", "0x-1", "0X1", "0x8000000000000000"])
    expect(() => quantity(invalid)).toThrow();
  expect(() => bytes("0xAZ", 1)).toThrow();
});
test("public browser access requires an explicit wildcard and never grants credentials", async () => {
  expect(ledgerCorsOrigins(undefined)).toEqual([]);
  expect(ledgerCorsOrigins("https://a.example,https://a.example")).toEqual([
    "https://a.example",
  ]);
  expect(ledgerCorsOrigins("http://[::1]:8080")).toEqual(["http://[::1]:8080"]);
  for (const value of [
    "*,https://a.example",
    "http://a.example",
    "https://u:p@a.example",
    "https://a.example/path",
    Array(17).fill("https://a.example").join(","),
  ]) {
    expect(() => ledgerCorsOrigins(value)).toThrow();
  }
  const handle = ledgerRpc({
    config: { rpcChainId: 77, corsOrigins: ledgerCorsOrigins("*") },
  } as unknown as LedgerStore);
  const preflight = (header: string) =>
    new Request("http://localhost/rpc", {
      method: "OPTIONS",
      headers: {
        Origin: "https://wallet.example",
        "Access-Control-Request-Method": "POST",
        "Access-Control-Request-Headers": header,
      },
    });
  const publicResponse = await handle(preflight("Content-Type"));
  expect(publicResponse.status).toBe(204);
  expect(publicResponse.headers.get("Access-Control-Allow-Origin")).toBe("*");
  expect(publicResponse.headers.has("Access-Control-Allow-Credentials")).toBe(
    false,
  );
  expect((await handle(preflight("Authorization"))).status).toBe(403);
  expect((await rpc()(preflight("Content-Type"))).status).toBe(403);
});
test("RPC bounds transport, batch size and malformed values", async () => {
  const handle = rpc();
  expect((await handle(new Request("http://localhost/rpc"))).status).toBe(405);
  expect(
    (
      await handle(
        new Request("http://localhost/rpc", { method: "POST", body: "{}" }),
      )
    ).status,
  ).toBe(415);
  expect((await handle(request("x".repeat(68 * 1024 + 1)))).status).toBe(413);
  expect(
    (await (await handle(request(Uint8Array.from([255])))).json()).error.code,
  ).toBe(-32700);
  expect(
    (await (await handle(request(JSON.stringify(Array(9).fill({}))))).json())
      .error.code,
  ).toBe(-32600);
  const result = await (
    await handle(
      request(
        JSON.stringify([
          { jsonrpc: "2.0", method: "eth_chainId", params: [], id: 3 },
          { jsonrpc: "2.0", method: "unknown", id: "x" },
          { jsonrpc: "2.0", method: "eth_chainId" },
        ]),
      ),
    )
  ).json();
  expect(result).toEqual([
    { jsonrpc: "2.0", id: 3, result: "0x4d" },
    {
      jsonrpc: "2.0",
      id: "x",
      error: { code: -32601, message: "Method not found" },
    },
  ]);
  expect(
    (
      await (
        await handle(
          request(
            JSON.stringify({
              jsonrpc: "2.0",
              id: 1,
              method: "eth_chainId",
              params: [0],
            }),
          ),
        )
      ).json()
    ).error.code,
  ).toBe(-32602);
});
test("unfinished bodies hold no dispatch slot, and only their own source's body slots", async () => {
  const handle = rpc();
  const controllers: ReadableStreamDefaultController<Uint8Array>[] = [];
  const unfinished = () =>
    request(
      new ReadableStream<Uint8Array>({
        start(c) {
          controllers.push(c);
        },
      }),
    );
  const reads = Array.from({ length: RPC_BODIES_PER_SOURCE }, () =>
    handle(unfinished(), "slow"),
  );
  try {
    // The slow source's next body is refused; everyone else is served.
    expect((await handle(unfinished(), "slow")).status).toBe(429);
    const other = await handle(
      request(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "eth_chainId" })),
      "other",
    );
    expect(other.status).toBe(200);
    expect((await other.json()).result).toBe("0x4d");
  } finally {
    for (const c of controllers) c.close();
    await Promise.all(reads);
  }
  expect((await handle(request("{}"), "slow")).status).toBe(200);
});

test("body slots are limited per aggregate as well as per source, and the total is sized by memory", async () => {
  const handle = rpc();
  const controllers: ReadableStreamDefaultController<Uint8Array>[] = [];
  const unfinished = () =>
    request(
      new ReadableStream<Uint8Array>({
        start(c) {
          controllers.push(c);
        },
      }),
    );
  const reads: Promise<Response>[] = [];
  try {
    // 64 sources in 16 aggregates, each source at its own limit.
    for (let aggregate = 0; aggregate < 16; aggregate++)
      for (let source = 0; source < 4; source++)
        for (let body = 0; body < RPC_BODIES_PER_SOURCE; body++)
          reads.push(
            handle(unfinished(), `s${aggregate}.${source}`, `a${aggregate}`),
          );
    // A fifth source of a full aggregate is refused; any other source reads.
    expect((await handle(unfinished(), "s0.9", "a0")).status).toBe(429);
    const other = await handle(
      request(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "eth_chainId" })),
      "other",
      "elsewhere",
    );
    expect(other.status).toBe(200);
    expect(RPC_BODIES_PER_AGGREGATE).toBe(4 * RPC_BODIES_PER_SOURCE);
    // Every body is at most 68 KiB: the total bounds them to 136 MiB.
    expect(RPC_BODIES * 68 * 1024).toBe(136 * 1024 * 1024);
  } finally {
    for (const c of controllers) c.close();
    await Promise.all(reads);
  }
});

test("one coarse prefix's aggregates together hold at most its share of body slots", async () => {
  const handle = rpc();
  const controllers: ReadableStreamDefaultController<Uint8Array>[] = [];
  const unfinished = () =>
    request(
      new ReadableStream<Uint8Array>({
        start(c) {
          controllers.push(c);
        },
      }),
    );
  const reads: Promise<Response>[] = [];
  try {
    // 16 aggregates of one /32, each at its own limit: 256 bodies tried.
    for (let aggregate = 0; aggregate < 16; aggregate++)
      for (let body = 0; body < RPC_BODIES_PER_AGGREGATE; body++)
        reads.push(
          handle(
            unfinished(),
            `s${aggregate}.${body % 4}`,
            `a${aggregate}`,
            "coarse",
          ),
        );
    const refused = (
      await Promise.all(
        reads.map((read) =>
          Promise.race([read, Bun.sleep(50).then(() => undefined)]),
        ),
      )
    ).filter((response) => response?.status === 429).length;
    expect(refused).toBe(
      16 * RPC_BODIES_PER_AGGREGATE - RPC_BODIES_PER_COARSE_PREFIX,
    );
    const other = await handle(
      request(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "eth_chainId" })),
      "other",
      "elsewhere",
      "another",
    );
    expect(other.status).toBe(200);
  } finally {
    for (const c of controllers) c.close();
    await Promise.all(reads);
  }
});

test("a body that does not arrive within the deadline is answered 408 and frees its slot", async () => {
  const handle = rpc();
  const started = Date.now();
  const stalled = await handle(
    request(new ReadableStream<Uint8Array>({ start() {} })),
    "slow",
  );
  expect(stalled.status).toBe(408);
  expect(Date.now() - started).toBeGreaterThanOrEqual(
    RPC_BODY_DEADLINE_MS - 50,
  );
  expect(Date.now() - started).toBeLessThan(RPC_BODY_DEADLINE_MS + 1000);
});

test("dispatch slots are limited per source as well as in total", async () => {
  let release!: () => void;
  const gate = new Promise<void>((done) => {
    release = done;
  });
  // A store whose reads wait: each request holds its dispatch slot.
  const handle = ledgerRpc({
    config: { rpcChainId: 77, corsOrigins: [], chainId: "0x01" },
    head: async () => {
      await gate;
      return { chainId: "0x01", height: "0x3" };
    },
  } as unknown as LedgerStore);
  const head = () =>
    request(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "demos_getHead" }));
  // A request admitted to a slot waits at the gate instead of answering.
  const status = (response: Promise<Response>) =>
    Promise.race([
      response.then(({ status }) => status),
      Bun.sleep(200).then(() => "admitted and waiting"),
    ]);
  const held = [handle(head(), "a"), handle(head(), "a")];
  await Bun.sleep(10);
  expect(await status(handle(head(), "a"))).toBe(429);
  for (let i = 0; i < RPC_IN_FLIGHT - 2; i++)
    held.push(handle(head(), `s${i}`));
  await Bun.sleep(10);
  expect(await status(handle(head(), "late"))).toBe(429);
  release();
  for (const response of await Promise.all(held))
    expect(response.status).toBe(200);
});

test("/rpc/health answers from a cached head without taking a slot", async () => {
  let reads = 0;
  let height = 3;
  const handle = ledgerRpc({
    config: { rpcChainId: 77, corsOrigins: [], chainId: "0x01" },
    head: async () => {
      reads++;
      return { chainId: "0x01", height: `0x${height.toString(16)}` };
    },
    submit: async () => {
      height++;
      return "0x" + "ab".repeat(32);
    },
  } as unknown as LedgerStore);
  const health = () =>
    handle(new Request("http://localhost/rpc/health"), "anyone");
  const answers = await Promise.all(Array.from({ length: 50 }, health));
  for (const answer of answers) expect(answer.status).toBe(200);
  expect(await answers[0]!.json()).toEqual({
    status: "ok",
    rpcChainId: "0x4d",
    chainId: "0x01",
    height: "0x3",
  });
  // Fifty answers, at most two reads (the start and one timer tick).
  expect(reads).toBeLessThanOrEqual(2);
  // An accepted transfer refreshes it.
  // A wire of suite 1's length: 244 + key + signature bytes.
  const raw = "0x" + "00".repeat(244 + 1952 + 3309);
  await handle(
    request(
      JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "demos_sendRawTransfer",
        params: [raw],
      }),
    ),
    "wallet",
  );
  await Bun.sleep(10);
  expect((await (await health()).json()).height).toBe("0x4");
});
