import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { realpathSync } from "node:fs";
import { networkInterfaces } from "node:os";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

const checkout = resolve(import.meta.dir, "../../..");
const sdk = realpathSync(
  process.env.P2PARTY_SDK ?? resolve(checkout, "p2party-js"),
);
const playwright =
  process.env.P2PARTY_PLAYWRIGHT ??
  resolve(checkout, "p2party.com/node_modules/playwright/index.mjs");
const { chromium } = await import(pathToFileURL(realpathSync(playwright)).href);
const paths = {
  "fixture:p2party-session": "src/session.ts",
  "fixture:p2party-channel": "src/blindRendezvous/prototype/webrtcProvider.ts",
};
const build = await Bun.build({
  entrypoints: [resolve(import.meta.dir, "browser-peer.mjs")],
  target: "browser",
  format: "esm",
  define: { "process.env": JSON.stringify({ NODE_ENV: "production" }) },
  plugins: [
    {
      name: "local-sdk",
      setup(builder) {
        builder.onResolve({ filter: /^fixture:p2party-/ }, ({ path }) => ({
          path: resolve(sdk, paths[path]),
        }));
      },
    },
  ],
});
if (!build.success)
  throw new Error(
    "could not bundle local SDK: " +
      build.logs.map((log) => log.message).join(", "),
  );
const wasm = Bun.file(resolve(sdk, "src/cryptography/libcrypto.wasm"));
const server = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  fetch(req) {
    const path = new URL(req.url).pathname;
    if (path === "/peer.js")
      return new Response(build.outputs[0], {
        headers: { "content-type": "text/javascript" },
      });
    if (path === "/libcrypto.wasm")
      return new Response(wasm, {
        headers: { "content-type": "application/wasm" },
      });
    if (path === "/")
      return new Response('<script type="module" src="/peer.js"></script>', {
        headers: {
          "content-type": "text/html",
          "content-security-policy":
            "default-src 'self'; connect-src 'self'; script-src 'self' 'wasm-unsafe-eval'",
        },
      });
    return new Response(null, { status: 404 });
  },
});
const origin = server.url.origin;
const allowed = Object.values(networkInterfaces())
  .flat()
  .filter(Boolean)
  .map((a) => a.address.split("%")[0]);
const browsers = [];
const role = (p, method, ...args) =>
  p.evaluate(({ method, args }) => globalThis.proof[method](...args), {
    method,
    args,
  });
const elapsed = (start) => Math.round(performance.now() - start);
let stage = "browser startup";

async function newBrowser() {
  const browser = await chromium.launch({
    args: [
      "--disable-background-networking",
      "--disable-features=WebRtcHideLocalIpsWithMdns",
      "--allow-loopback-in-peer-connection",
    ],
  });
  browsers.push(browser);
  const page = await browser.newPage();
  let loadError;
  page.once("pageerror", (e) => {
    loadError = e.message;
  });
  await page.route("**/*", (route) =>
    new URL(route.request().url()).origin === origin
      ? route.continue()
      : route.abort(),
  );
  await page.goto(origin);
  if (!(await page.evaluate(() => Boolean(globalThis.proof)))) {
    throw new Error(loadError || "browser fixture module did not load");
  }
  return page;
}

// The trusted fixture exchanges descriptions only for these two pre-existing
// volunteer links. Below this point, direct SDP never leaves the endpoint pages.
async function bootstrap(from, fromName, to, toName) {
  const sdp = await role(from, "offer", fromName);
  await role(to, "receiveOffer", toName, sdp);
  await role(from, "receiveAnswer", fromName, await role(to, "answer", toName));
  await Promise.all([role(from, "open", fromName), role(to, "open", toName)]);
  await Promise.all([
    role(from, "selectedLink", fromName),
    role(to, "selectedLink", toName),
  ]);
}

async function experiment() {
  const a = await newBrowser(),
    b = await newBrowser(),
    c = await newBrowser();
  stage = "fresh identities and local links";
  const [alice, , carol] = await Promise.all([
    role(a, "initialize", allowed, true),
    role(b, "initialize", allowed, false),
    role(c, "initialize", allowed, true),
  ]);
  const setupStart = performance.now();
  await Promise.all([bootstrap(a, "hop", b, "a"), bootstrap(b, "c", c, "hop")]);
  const bootstrapMs = elapsed(setupStart);
  await Promise.all([
    role(a, "prepare", "hop"),
    role(b, "volunteer", { aToC: alice.audit, cToA: carol.audit }),
    role(c, "prepare", "hop"),
  ]);
  await role(b, "mark", "handshake");
  stage = "SDK endpoint handshake via volunteer";
  const channelId = Array.from(randomBytes(32));
  const handshakeStart = performance.now();
  await Promise.all([
    role(a, "handshake", {
      role: "initiator",
      own: alice,
      peer: carol,
      channelId,
    }),
    role(c, "handshake", {
      role: "responder",
      own: carol,
      peer: alice,
      channelId,
    }),
  ]);
  const handshakeMs = elapsed(handshakeStart);

  async function offerThroughB(name) {
    const [sent, received] = await Promise.all([
      role(a, "sendDescription", { name, type: "offer" }),
      role(c, "acceptDescription", { name, type: "offer" }),
    ]);
    assert.equal(sent, received);
    return sent;
  }
  stage = "encrypted offer and answer";
  await role(b, "mark", "directNegotiation");
  const negotiationStart = performance.now();
  const offerBytes = await offerThroughB("direct");
  const [answerBytes, received] = await Promise.all([
    role(c, "sendDescription", { name: "direct", type: "answer" }),
    role(a, "acceptDescription", { name: "direct", type: "answer" }),
  ]);
  assert.equal(received, answerBytes);
  await Promise.all([role(a, "open", "direct"), role(c, "open", "direct")]);
  const negotiationMs = elapsed(negotiationStart);
  for (const p of [a, c]) {
    await role(p, "selectedLink", "direct");
    await role(p, "prepare", "direct");
  }
  const deadlineMs = 1200;
  stage = "unresponsive forwarder";
  await role(b, "mark", "droppedAnswer", "cToA");
  await offerThroughB("silent");
  const [silent] = await Promise.all([
    role(a, "failedAnswer", "silent", deadlineMs),
    role(c, "sendDescription", { name: "silent", type: "answer" }),
  ]);
  assert.equal(silent.reason, "deadline");
  stage = "volunteer disconnects between offer and answer";
  await role(b, "mark", "withdrawn");
  await offerThroughB("withdrawn");
  const [withdrawn] = await Promise.all([
    role(a, "failedAnswer", "withdrawn", deadlineMs),
    role(b, "withdraw"),
  ]);
  for (const failure of [silent, withdrawn])
    assert.ok(failure.elapsedMs <= deadlineMs + 300);
  const before = await role(b, "counters");
  assert.equal(before.droppedAnswer.cToA.droppedFrames, 2);
  stage = "established direct link after both volunteer links close";
  const directStart = performance.now();
  const directPayloadBytes = [];
  for (const [from, to, content] of [
    [a, c, "Alice to Carol over the direct channel"],
    [c, a, "Carol to Alice with the volunteer offline"],
  ]) {
    const [, actual] = await Promise.all([
      role(from, "directSend", content),
      role(to, "directReceive"),
    ]);
    assert.equal(actual, content);
    directPayloadBytes.push(Buffer.byteLength(content));
  }
  const directExchangeMs = elapsed(directStart);
  assert.deepEqual(await role(b, "counters"), before);
  for (const phase of Object.values(before)) {
    for (const d of Object.values(phase)) assert.equal(d.sdpMarkerFrames, 0);
  }
  for (const d of Object.values(before.directNegotiation)) {
    assert.equal(d.frames, 2);
    assert.equal(d.droppedFrames, 0);
    assert.equal(d.senderX25519Frames, 0);
    assert.equal(d.senderCrossSignatureFrames, 0);
  }
  for (const d of Object.values(before.handshake)) {
    assert.equal(d.senderX25519Frames, 1);
    assert.equal(d.senderCrossSignatureFrames, 1);
  }
  return {
    bun: Bun.version,
    sdkCommit: execFileSync("git", ["-C", sdk, "rev-parse", "HEAD"], {
      encoding: "utf8",
    }).trim(),
    chromium: browsers[0].version(),
    sameHostLinksVerified: 3,
    bootstrapMs,
    handshakeMs,
    offerThroughDirectOpenMs: negotiationMs,
    sdpPlaintextBytes: { offer: offerBytes, answer: answerBytes },
    volunteer: before,
    failureDeadlineMs: deadlineMs,
    silent,
    withdrawn,
    directPayloadBytes,
    directExchangeMs,
    additionalVolunteerFramesDuringDirectExchange: 0,
  };
}

let timer;
try {
  const result = await Promise.race([
    experiment(),
    new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error("proof deadline")), 45000);
    }),
  ]);
  console.log(JSON.stringify(result, null, 2));
} catch (error) {
  // SDK and browser errors can carry descriptions. Print only a safe first
  // line and redact sensitive fields should an implementation surface them.
  const reason = String(error.message).split(/[\r\n]/, 1)[0];
  const printable =
    /a=(ice-|candidate|fingerprint)|v=0|[0-9A-Fa-f:]{24}|key.?[:=]/i.test(
      reason,
    )
      ? "browser step failed"
      : reason;
  console.error(`Proof failed at ${stage}. ${printable}`);
  process.exitCode = 1;
} finally {
  clearTimeout(timer);
  await Promise.allSettled(browsers.map((browser) => browser.close()));
  await server.stop(true);
}
