/**
 * The rooms each current socket of this process is a member of, as this
 * process last saw them: a cache that lets a relayed frame between two
 * sockets it holds skip the database (findRoomPeers.ts).
 *
 * It is safe to trust for a current socket because an identity's memberships
 * change only through the socket that holds its routing claim: joins and
 * leaves run in withClaimedRoom (membershipTransaction.ts), which refuses a
 * socket whose claim is not its own, and the retention and ceiling deletes
 * touch only identities with no claim at all. So while a socket here is its
 * identity's current one, every change to that identity's memberships passes
 * through this process, which records it here:
 *
 * - a join, after it commits (noteJoined);
 * - a leave, before it starts and again after it ends (noteLeft), so a
 *   membership read that overlapped the leave cannot be recorded after it;
 * - a membership the database confirmed (learnMembership), only if no join or
 *   leave of the socket began since the read began: the socket's epoch counts
 *   them.
 *
 * A socket replaced by a session on another process stays registered here
 * until its eviction arrives (microseconds from a sibling, milliseconds
 * through PostgreSQL); until then this cache can still relay to and from it
 * in a room its new session has left. Both sockets belong to the same key
 * holder. A new socket starts with no cached rooms.
 */

/** What a socket carries for the cache (P2PartyWSData has both). */
export interface MembershipState {
  rooms?: Set<string>;
  roomsEpoch?: number;
  /** Room ids by locator identifier, for the joins this process saw. */
  roomIdentifiers?: Map<string, string>;
}

export interface MembershipSocket {
  data: MembershipState;
}

/** The socket's count of joins and leaves begun, read before a database read. */
export const membershipEpoch = (ws: MembershipSocket): number =>
  ws.data.roomsEpoch ?? 0;

/** Whether this process saw the socket's identity become a member of `roomId`. */
export const knownMember = (ws: MembershipSocket, roomId: string): boolean =>
  ws.data.rooms?.has(roomId) === true;

/** A join of `roomId` (locator `identifier`) committed for the socket's identity. */
export const noteJoined = (
  ws: MembershipSocket,
  roomId: string,
  identifier: string,
): void => {
  ws.data.roomsEpoch = membershipEpoch(ws) + 1;
  (ws.data.rooms ??= new Set()).add(roomId);
  (ws.data.roomIdentifiers ??= new Map()).set(identifier, roomId);
};

/**
 * A leave of the room with locator `identifier` begins or ended. When this
 * process never saw that room's id, every cached room of the socket is
 * dropped: the next frame in each reads the database again.
 */
export const noteLeft = (ws: MembershipSocket, identifier: string): void => {
  ws.data.roomsEpoch = membershipEpoch(ws) + 1;
  const roomId = ws.data.roomIdentifiers?.get(identifier);
  if (roomId === undefined) ws.data.rooms?.clear();
  else ws.data.rooms?.delete(roomId);
};

/**
 * The database showed the socket's identity as a member of `roomId` in a read
 * that began at `epoch`: recorded only if no join or leave began since.
 */
export const learnMembership = (
  ws: MembershipSocket,
  roomId: string,
  epoch: number,
): void => {
  if (membershipEpoch(ws) !== epoch) return;
  (ws.data.rooms ??= new Set()).add(roomId);
};
