// Isolated browser fixture. All identities, certificates and queues die with the page.
import {
  createSession,
  generateSessionIdentity,
  WIRE_CHUNK_FRAME_LEN,
} from "fixture:p2party-session";
import { dataChannelTransport } from "fixture:p2party-channel";

const links = new Map();
const encode = new TextEncoder();
const decode = new TextDecoder("utf-8", { fatal: true });
let allowedAddresses,
  certificate,
  identity,
  wasmBinary,
  session,
  pinnedFingerprint;

function check(test, message) {
  if (!test) throw new Error(message);
}

function fingerprint(sdp) {
  const found = [...sdp.matchAll(/^a=fingerprint:sha-256 ([0-9a-f:]+)\r?$/gim)];
  check(found.length === 1, "expected one SHA-256 certificate fingerprint");
  return found[0][1].toLowerCase();
}

function fingerprintBytes(value) {
  return Uint8Array.from(value.split(":"), (part) => parseInt(part, 16));
}

const configuration = () => ({ iceServers: [], certificates: [certificate] });

async function initialize(addresses, endpoint) {
  allowedAddresses = new Set(addresses);
  certificate = await RTCPeerConnection.generateCertificate({
    name: "ECDSA",
    namedCurve: "P-256",
  });
  if (!endpoint) return;
  wasmBinary = await (await fetch("/libcrypto.wasm")).arrayBuffer();
  identity = await generateSessionIdentity({ wasmBinary });
  const probe = new RTCPeerConnection(configuration());
  try {
    probe.createDataChannel("fingerprint");
    // createOffer alone neither starts ICE nor publishes an address.
    const offer = await probe.createOffer();
    return {
      key: Array.from(identity.ed25519PublicKey),
      fingerprint: fingerprint(offer.sdp),
      // The test observer recognizes only public byte patterns. It never
      // receives the corresponding secret keys or a session snapshot.
      audit: {
        x25519: Array.from(identity.x25519PublicKey),
        crossSignature: Array.from(identity.x25519CrossSignature),
      },
    };
  } finally {
    probe.close();
  }
}

function link(name, initiator) {
  check(!links.has(name), "link name already in use");
  const pc = new RTCPeerConnection(configuration());
  const record = { pc };
  record.opened = new Promise((resolve) => {
    const attach = (channel) => {
      channel.binaryType = "arraybuffer";
      record.channel = channel;
      channel.addEventListener("open", resolve, { once: true });
    };
    if (initiator) attach(pc.createDataChannel("signaling-proof"));
    else
      pc.addEventListener("datachannel", (event) => attach(event.channel), {
        once: true,
      });
  });
  links.set(name, record);
  return pc;
}

async function localDescription(pc, value) {
  await pc.setLocalDescription(value);
  if (pc.iceGatheringState !== "complete") {
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        cleanup();
        reject(new Error("ICE gathering deadline"));
      }, 5000);
      function cleanup() {
        clearTimeout(timer);
        pc.removeEventListener("icegatheringstatechange", completed);
      }
      function completed() {
        if (pc.iceGatheringState === "complete") {
          cleanup();
          resolve();
        }
      }
      pc.addEventListener("icegatheringstatechange", completed);
      completed();
    });
  }
  // Exchange only UDP host candidates owned by this machine. No STUN or TURN.
  const lines = pc.localDescription.sdp.split("\r\n");
  const permitted = lines.filter((line) => {
    if (!line.startsWith("a=candidate:")) return true;
    const fields = line.split(" ");
    return (
      fields[2].toLowerCase() === "udp" &&
      fields[7] === "host" &&
      allowedAddresses.has(fields[4])
    );
  });
  check(
    permitted.some((s) => s.startsWith("a=candidate:")),
    "no same-host ICE candidate",
  );
  return permitted.join("\r\n");
}

async function offer(name) {
  const pc = link(name, true);
  return localDescription(pc, await pc.createOffer());
}

async function receiveOffer(name, sdp) {
  const pc = link(name, false);
  await pc.setRemoteDescription({ type: "offer", sdp });
}

async function answer(name) {
  const { pc } = links.get(name);
  return localDescription(pc, await pc.createAnswer());
}

function receiveAnswer(name, sdp) {
  return links.get(name).pc.setRemoteDescription({ type: "answer", sdp });
}

async function open(name) {
  await links.get(name).opened;
}

function lane(name) {
  return dataChannelTransport(links.get(name).channel);
}

async function handshake({ role, own, peer, channelId }) {
  pinnedFingerprint = peer.fingerprint;
  session = await createSession({
    transport: lane("hop"),
    role,
    identity,
    peerIdentityEd25519PublicKey: Uint8Array.from(peer.key),
    channel: {
      channelId: Uint8Array.from(channelId),
      localFingerprint: fingerprintBytes(own.fingerprint),
      remoteFingerprint: fingerprintBytes(peer.fingerprint),
    },
    mode: "nopin",
    pqMode: "hybrid-mlkem768",
    crypto: { wasmBinary },
  });
  check(session.canEncrypt, "session did not establish");
}

// Each fixture payload fits one SDK chunk. The SDK supplies both the padded
// and authenticated frame and its Merkle root. Keep framing local to the test.
async function seal(linkName, text) {
  const transport = lane(linkName);
  const { root, frames } = await session.encrypt(encode.encode(text));
  check(
    root.length === 64 && frames.length === 1,
    "fixture expects one SDK frame",
  );
  await transport.sendApp(root);
  await transport.sendApp(frames[0]);
}

async function unseal(linkName, signal) {
  const transport = lane(linkName);
  const root = await transport.recvApp(signal);
  check(root.byteLength === 64, "invalid root length");
  const frame = await transport.recvApp(signal);
  check(
    frame.byteLength === WIRE_CHUNK_FRAME_LEN,
    "invalid encrypted frame length",
  );
  return decode.decode(
    await session.decrypt({ protocolVersion: 4, root, frames: [frame] }),
  );
}

async function sendDescription({ name, type }) {
  const sdp = type === "offer" ? await offer(name) : await answer(name);
  await seal("hop", sdp);
  return encode.encode(sdp).byteLength;
}

async function acceptDescription({ name, type, timeoutMs = 10000 }) {
  const sdp = await unseal("hop", AbortSignal.timeout(timeoutMs));
  check(
    fingerprint(sdp) === pinnedFingerprint,
    "direct certificate differs from preauthorized peer",
  );
  if (type === "offer") await receiveOffer(name, sdp);
  else await receiveAnswer(name, sdp);
  return encode.encode(sdp).byteLength;
}

// B installs no session and possesses no endpoint identity or private key.
let phase, counters, droppedDirection;
const publicMarkers = [
  "v=0\r\n",
  "a=ice-ufrag:",
  "a=fingerprint:",
  "a=candidate:",
];
function contains(bytes, pattern) {
  for (
    let i = bytes.indexOf(pattern[0]);
    i !== -1;
    i = bytes.indexOf(pattern[0], i + 1)
  ) {
    if (pattern.every((value, j) => bytes[i + j] === value)) return true;
  }
  return false;
}

function volunteer(publicProbes) {
  counters = {};
  const a = links.get("a").channel;
  const c = links.get("c").channel;
  function forward(from, to, direction) {
    from.addEventListener("message", ({ data }) => {
      const bucket = counters[phase][direction];
      bucket.frames++;
      bucket.bytes += data.byteLength;
      const view = new TextDecoder().decode(data);
      if (publicMarkers.some((m) => view.includes(m))) bucket.sdpMarkerFrames++;
      const bytes = new Uint8Array(data);
      if (contains(bytes, publicProbes[direction].x25519))
        bucket.senderX25519Frames++;
      if (contains(bytes, publicProbes[direction].crossSignature))
        bucket.senderCrossSignatureFrames++;
      if (direction === droppedDirection) {
        bucket.droppedFrames++;
        return;
      }
      to.send(data);
    });
  }
  forward(a, c, "aToC");
  forward(c, a, "cToA");
}

function mark(name, drop = null) {
  phase = name;
  droppedDirection = drop;
  const empty = () => ({
    frames: 0,
    bytes: 0,
    sdpMarkerFrames: 0,
    droppedFrames: 0,
    senderX25519Frames: 0,
    senderCrossSignatureFrames: 0,
  });
  counters[name] = { aToC: empty(), cToA: empty() };
}

async function selectedLink(name) {
  const stats = await links.get(name).pc.getStats();
  const transport = [...stats.values()].find((s) => s.type === "transport");
  const pair = stats.get(transport.selectedCandidatePairId);
  const local = stats.get(pair.localCandidateId),
    remote = stats.get(pair.remoteCandidateId);
  check(pair.state === "succeeded", "direct ICE did not succeed");
  for (const candidate of [local, remote]) {
    check(
      candidate.candidateType === "host" &&
        candidate.protocol === "udp" &&
        allowedAddresses.has(candidate.address),
      "ICE did not select same-host UDP",
    );
  }
  return "same-host UDP host candidates";
}

globalThis.proof = {
  initialize,
  offer,
  receiveOffer,
  answer,
  receiveAnswer,
  open,
  handshake,
  sendDescription,
  acceptDescription,
  prepare: (name) => {
    lane(name);
  },
  volunteer,
  mark,
  counters: () => counters,
  selectedLink,
  withdraw: () => {
    for (const { pc } of links.values()) pc.close();
  },
  directSend: (text) => seal("direct", text),
  directReceive: () => unseal("direct", AbortSignal.timeout(10000)),
  // Only an actual channel closure or the explicit deadline counts.
  async failedAnswer(name, timeoutMs) {
    const start = performance.now();
    const signal = AbortSignal.timeout(timeoutMs);
    try {
      await unseal("hop", signal);
    } catch (error) {
      if (
        signal.aborted ||
        error.reason === "closed" ||
        error.reason === "errored"
      ) {
        links.get(name).pc.close();
        return {
          reason: signal.aborted ? "deadline" : "channel-" + error.reason,
          elapsedMs: Math.round(performance.now() - start),
        };
      }
      throw error;
    }
    throw new Error("received answer after volunteer withdrew");
  },
};
