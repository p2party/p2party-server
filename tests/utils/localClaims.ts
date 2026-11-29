import { deliverByClaim, SERVER_ID } from "../../src/pubsub";

import type { P2PartyWSClient } from "../../src/wsServer";

/**
 * The process's sendToPeer (pubsub.ts) as it behaves when every socket in
 * `clients` holds its identity's routing claim on this worker: a frame goes
 * to the socket the claim names. A peer with no socket here counts as held
 * by another worker; its id is recorded in `routed` and nothing is sent.
 */
export const sendToLocalClaims =
  (clients: Map<string, P2PartyWSClient>, routed: string[] = []) =>
  async (peerId: string, payload: string): Promise<boolean> => {
    const ws = clients.get(peerId);
    if (!ws) {
      routed.push(peerId);
      return true;
    }
    return deliverByClaim(
      peerId,
      { serverId: SERVER_ID, socketGeneration: ws.data.socketGeneration },
      payload,
      clients,
    );
  };
