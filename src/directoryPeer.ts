import { lookup } from "node:dns/promises";
import { get } from "node:https";
import { BlockList, isIP } from "node:net";
import peerPolicy from "./relay/peer-policy.conf" with { type: "text" };

export const descriptorPath = "/.well-known/p2party-server.json";
export const maxDescriptorBytes = 16384;
const deniedIPv4 = new BlockList();
const deniedIPv6 = new BlockList();
for (const line of peerPolicy.split(/\r?\n/)) {
  if (!line.startsWith("denied-peer-ip=")) continue;
  const [first, last] = line.slice("denied-peer-ip=".length).split("-");
  const family = isIP(first) === 4 ? "ipv4" : "ipv6";
  const denied = family === "ipv4" ? deniedIPv4 : deniedIPv6;
  if (last) denied.addRange(first, last, family);
  else denied.addAddress(first, family);
}
deniedIPv4.addSubnet("224.0.0.0", 4, "ipv4");
deniedIPv6.addSubnet("2001::", 23, "ipv6");
deniedIPv6.addSubnet("2002::", 16, "ipv6");
const globalV6 = new BlockList();
globalV6.addSubnet("2000::", 3, "ipv6");

export function publicPeerAddress(address: string) {
  const family = isIP(address);
  if (family === 4) return !deniedIPv4.check(address, "ipv4");
  return (
    family === 6 &&
    globalV6.check(address, "ipv6") &&
    !deniedIPv6.check(address, "ipv6")
  );
}

export async function fetchPeerDescriptor(
  origin: string,
  configuredSeed: boolean,
  signal: AbortSignal,
): Promise<unknown> {
  const url = new URL(descriptorPath, origin);
  const host = url.hostname.replace(/^\[|\]$/g, "");
  const deadline = AbortSignal.any([signal, AbortSignal.timeout(4000)]);
  deadline.throwIfAborted();
  const addresses = isIP(host)
    ? [{ address: host }]
    : await Promise.race([
        lookup(host, { all: true }),
        new Promise<never>((_, reject) =>
          deadline.addEventListener("abort", () => reject(deadline.reason), {
            once: true,
          }),
        ),
      ]);
  deadline.throwIfAborted();
  const targets = addresses.filter(
    ({ address }) => configuredSeed || publicPeerAddress(address),
  );
  let failure: unknown = Error("No suitable directory peer address");
  for (const { address } of targets.slice(0, 2)) {
    try {
      return await readDescriptor(
        url,
        host,
        address,
        AbortSignal.any([deadline, AbortSignal.timeout(2000)]),
      );
    } catch (error) {
      failure = error;
      deadline.throwIfAborted();
    }
  }
  throw failure;
}
function readDescriptor(
  url: URL,
  host: string,
  address: string,
  signal: AbortSignal,
): Promise<unknown> {
  return new Promise((resolve, reject) => {
    // Connect to the checked literal IP. The Host and TLS names still identify
    // the configured origin. No later DNS lookup or HTTP redirect can replace it.
    const request = get(
      {
        hostname: address,
        port: url.port || 443,
        path: descriptorPath,
        servername: isIP(host) ? undefined : host,
        agent: false,
        signal,
        maxHeaderSize: 8192,
        headers: {
          host: url.host,
          accept: "application/json",
          "accept-encoding": "identity",
        },
      },
      async (response) => {
        try {
          if (
            response.statusCode !== 200 ||
            Number(response.headers["content-length"]) > maxDescriptorBytes
          )
            throw Error("Unexpected peer descriptor response");
          let length = 0;
          const parts: Buffer[] = [];
          for await (const part of response) {
            length += part.length;
            if (length > maxDescriptorBytes)
              throw Error("Peer descriptor is too large");
            parts.push(part);
          }
          resolve(
            JSON.parse(
              new TextDecoder("utf-8", { fatal: true }).decode(
                Buffer.concat(parts, length),
              ),
            ),
          );
        } catch (error) {
          response.destroy();
          reject(error);
        }
      },
    );
    request.on("error", reject);
  });
}
