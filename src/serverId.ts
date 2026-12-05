import { randomUUID } from "node:crypto";

/**
 * Identifies this process for the lifetime of the process: the worker that
 * the door rows it writes name (Door.holderWorker, DoorKnock.arrivalWorker),
 * its door channel (`door_<SERVER_ID>`) and its sibling socket file. In its
 * own module, with no imports of this server's, so any module can read it
 * without an import cycle.
 */
export const SERVER_ID = randomUUID();
