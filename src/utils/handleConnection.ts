import { createFreshSocketChallenge } from "./socketAuth";
import { DOOR_PROTOCOL_VERSION } from "../door/protocol";
import { describeError } from "./logError";
import { sendBounded } from "./socketSend";

import type { P2PartyWSClient } from "../wsServer";
import type {
  WebSocketMessageChallengeRequest,
  WebSocketMessageError,
} from "./interfaces";

const handleConnection = (ws: P2PartyWSClient): void => {
  try {
    // A socket opened in door mode is told protocol 8 from its first frame.
    const request = ws.data.door
      ? createFreshSocketChallenge(
          ws.data,
          undefined,
          undefined,
          DOOR_PROTOCOL_VERSION,
        )
      : createFreshSocketChallenge(ws.data);
    sendBounded(
      ws,
      JSON.stringify(request satisfies WebSocketMessageChallengeRequest),
    );
  } catch (error) {
    console.error("handleConnection failed", describeError(error));
    sendBounded(
      ws,
      JSON.stringify({
        type: "error",
        fromAction: "requestPeerId",
        error: { message: "Could not initialize WebSocket identity" },
      } as WebSocketMessageError),
    );
    // Send only a generic error and close gracefully so it reaches the client.
    ws.close(1011, "Could not initialize WebSocket identity");
  }
};

export default handleConnection;
