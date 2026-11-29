import { consumeProofOwnerPong } from "./handlePong";
import { enqueueSocketMessage } from "./socketMessageQueue";

import type { P2PartyWSClient, P2PartyWSMsg } from "../wsServer";

/** The 1013 reason past MESSAGES_PER_IDENTITY_PER_MINUTE, for a proved socket. */
export const IDENTITY_MESSAGE_RATE_REASON = "Signaling message rate exceeded";
/** The 1013 reason past UNPROVED_FRAMES_PER_SOCKET, before proof. */
export const UNPROVED_FRAMES_REASON =
  "Signaling frames before proof exceeded";

export const handleSocketMessageIngress = (
  clients: Map<string, P2PartyWSClient>,
  ws: P2PartyWSClient,
  message: P2PartyWSMsg,
  handle: (ws: P2PartyWSClient, message: P2PartyWSMsg) => Promise<void>,
): Promise<void> => {
  if (ws.data.admission && !ws.data.admission.message()) {
    // Two limits, two reasons, so an operator can tell them apart; neither
    // says anything about the source.
    ws.close(
      1013,
      ws.data.socketGeneration.length > 0
        ? IDENTITY_MESSAGE_RATE_REASON
        : UNPROVED_FRAMES_REASON,
    );
    return Promise.resolve();
  }
  if (consumeProofOwnerPong(clients, ws, message)) return Promise.resolve();
  // Every frame but a heartbeat counts as activity for eviction order.
  ws.data.admission?.activity();
  return enqueueSocketMessage(ws, message, handle);
};
