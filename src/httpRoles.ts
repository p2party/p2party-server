import { descriptorPath, type ServerDirectory } from "./directory";
import { maxAccountRelayBody, type PublicRelay } from "./relay/http";
import { hostedBodyBytes, type HostedGateway } from "./rendezvous/gateway";
import { admissionAddress, admissionSources } from "./utils/admission";

export type LedgerHandler = (
  request: Request,
  source: string,
  aggregate: string,
  coarse: string,
) => Promise<Response>;
export function httpRoles(
  ledger?: LedgerHandler,
  ledgerBodyBytes = 68 * 1024,
  hosted?: HostedGateway,
  directory?: ServerDirectory,
  publicGrants?: PublicRelay,
) {
  return {
    maxBodyBytes: Math.max(
      ledger ? ledgerBodyBytes : 0,
      hosted ? hostedBodyBytes : 0,
      publicGrants ? maxAccountRelayBody : 0,
    ),
    dispatch(req: Request, url: URL, remote: () => string | undefined) {
      if (url.pathname === descriptorPath)
        return directory?.fetch(req) ?? new Response(null, { status: 404 });
      if (url.pathname === "/rpc" || url.pathname === "/rpc/health") {
        if (!ledger) return new Response(null, { status: 404 });
        const address = admissionAddress(
          remote(),
          req.headers.get("x-real-ip"),
          process.env.TRUST_LOCAL_PROXY === "true",
        );
        const source = address
          ? admissionSources(address)
          : {
              key: "unparseable",
              aggregate: "unparseable",
              coarse: "unparseable",
            };
        return ledger(req, source.key, source.aggregate, source.coarse);
      }
      if (publicGrants?.accepts(url)) return publicGrants.fetch(req);
      if (hosted?.accepts(url)) return hosted.fetch(req);
      if (
        url.pathname.startsWith("/service/") ||
        url.pathname.startsWith("/p2party/prototype-v1/") ||
        url.pathname.startsWith("/.well-known/p2party-store/")
      )
        return new Response(null, { status: 404 });
    },
  };
}
