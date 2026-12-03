// A co-hosted operator may keep one ledger role and several introduction workers.
// Only the funded checkout crosses this fixed loopback link. Public requests
// cannot choose a destination or cause a second hop.
const marker = "x-p2party-local-paid-role";
export const paidRoleRequest = (req: Request) =>
  req.headers.get(marker) === "1";
export function paidRolePort(env: NodeJS.ProcessEnv) {
  const raw = env.RENDEZVOUS_PAID_ROLE_PORT;
  if (raw === undefined) return;
  if (
    !/^[1-9]\d{0,4}$/.test(raw) ||
    Number(raw) > 65535 ||
    Number(raw) === Number(env.PORT)
  )
    throw Error("Invalid local ledger-enabled introduction port");
  return Number(raw);
}
export function localPaidRole(port: number, origin: string) {
  const host = new URL(origin).host;
  async function send(
    req: Request,
    path: "/service/terms" | "/service/reserve",
    body?: unknown,
  ) {
    const headers = new Headers({ host, [marker]: "1" });
    if (body !== undefined) {
      headers.set("content-type", "application/json");
      const authorization = req.headers.get("authorization");
      if (authorization) headers.set("authorization", authorization);
    }
    return fetch("http://127.0.0.1:" + port + path, {
      method: body === undefined ? "GET" : "POST",
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
      redirect: "error",
      signal: AbortSignal.any([
        req.signal,
        AbortSignal.timeout(body === undefined ? 750 : 5000),
      ]),
    });
  }
  return {
    async available(req: Request) {
      try {
        const response = await send(req, "/service/terms");
        if (!response.ok) {
          await response.body?.cancel();
          return false;
        }
        return (await response.json()).paidEnabled === true;
      } catch {
        return false;
      }
    },
    reserve: (req: Request, body: unknown) =>
      send(req, "/service/reserve", body),
  };
}
export type LocalPaidRole = ReturnType<typeof localPaidRole>;
