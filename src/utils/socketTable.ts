/**
 * The process's open sockets in the order they are evicted when the table is
 * full (admission.ts). Least valuable first:
 *
 * 1. sockets that have not become current, oldest first;
 * 2. current sockets that hold no door and knock at none, longest idle first;
 * 3. current sockets whose doors involve no other identity's current socket
 *    here, longest idle first.
 *
 * A socket that shares a door with another identity's current socket (a
 * holder and an arrival knocking at its door) is never evicted to admit a
 * newcomer. A door is the opaque name the door registry gives it
 * (door/registry.ts, tableTag): a socket joins it when it opens the door or
 * takes part in a knock at it, and leaves it when that ends.
 *
 * Every operation is O(1) apart from removal, which is O(doors of the socket).
 */

export type SocketTier = "pending" | "doorless" | "alone" | "shared";

export interface TableEntry {
  /** The proved identity once the socket became current; "" before. */
  identity: string;
  tier?: SocketTier;
  doors: Set<string>;
  /** Doors of this socket that involve another identity's current socket here. */
  shared: number;
  /** Close the socket and release its lease; set when it is attached. */
  evict?: () => void;
  /** Whether the socket is still open; a closed one is never evicted. */
  isOpen?: () => boolean;
}

export const newTableEntry = (): TableEntry => ({
  identity: "",
  doors: new Set(),
  shared: 0,
});

export class SocketTable {
  /** Each tier in eviction order: oldest attach, or least recent activity, first. */
  private readonly tiers: Record<SocketTier, Map<TableEntry, true>> = {
    pending: new Map(),
    doorless: new Map(),
    alone: new Map(),
    shared: new Map(),
  };
  /** Door to the current sockets here that joined it, by identity. */
  private readonly doors = new Map<string, Map<string, TableEntry>>();

  size(tier: SocketTier): number {
    return this.tiers[tier].size;
  }

  /** The socket opened; it can be evicted from now on, while it is open. */
  attach(
    entry: TableEntry,
    evict: () => void,
    isOpen: () => boolean = () => true,
  ): void {
    entry.evict = evict;
    entry.isOpen = isOpen;
    this.place(entry);
  }

  /** The socket became its identity's current socket. */
  authenticated(entry: TableEntry, identity: string): void {
    if (entry.identity !== "") return;
    entry.identity = identity;
    if (entry.tier) this.place(entry);
  }

  /** A frame other than a heartbeat: the socket is not idle. */
  touch(entry: TableEntry): void {
    if (!entry.tier || entry.tier === "pending") return;
    const tier = this.tiers[entry.tier];
    tier.delete(entry);
    tier.set(entry, true);
  }

  /*
   * Invariant, kept by joined, left and remove and pinned by a model test
   * (tests/utils/socketTableModel.test.ts): every entry's `shared` is the
   * number of its doors whose member map holds another identity, so it is
   * never negative, and `doors` maps each door to exactly the entries that
   * list it, one per identity, with no empty map. `shared` changes only when
   * a door's map grows from one member to two or shrinks from two to one, and
   * then for both of them.
   */
  joined(entry: TableEntry, door: string): void {
    if (entry.identity === "" || entry.doors.has(door)) return;
    // Another socket of the same identity is not another member: it leaves
    // the door first, which may empty and drop the door's map, so the map is
    // looked up only afterwards.
    const previous = this.doors.get(door)?.get(entry.identity);
    if (previous && previous !== entry) this.left(previous, door);
    let members = this.doors.get(door);
    if (!members) this.doors.set(door, (members = new Map()));
    if (members.size === 1) {
      const [other] = members.values();
      other!.shared++;
      this.place(other!);
    }
    if (members.size >= 1) entry.shared++;
    members.set(entry.identity, entry);
    entry.doors.add(door);
    this.place(entry);
  }

  left(entry: TableEntry, door: string): void {
    if (!entry.doors.delete(door)) return;
    const members = this.doors.get(door);
    // Only the entry the map holds for its identity counts as a member.
    if (members?.get(entry.identity) === entry) {
      members.delete(entry.identity);
      if (members.size >= 1) entry.shared--;
      if (members.size === 1) {
        const [other] = members.values();
        other!.shared--;
        this.place(other!);
      }
      if (members.size === 0) this.doors.delete(door);
    }
    this.place(entry);
  }

  /** The socket's lease was released: it leaves every door and tier. */
  remove(entry: TableEntry): void {
    for (const door of [...entry.doors]) this.left(entry, door);
    if (entry.tier) this.tiers[entry.tier].delete(entry);
    entry.tier = undefined;
    entry.evict = undefined;
    entry.isOpen = undefined;
  }

  /** Evict the oldest socket that has not become current; false when none. */
  evictPending(): boolean {
    return this.evictFirst(this.tiers.pending);
  }

  /** Evict the least valuable evictable socket; false when none is. */
  evictLeastValuable(): boolean {
    return (
      this.evictFirst(this.tiers.pending) ||
      this.evictFirst(this.tiers.doorless) ||
      this.evictFirst(this.tiers.alone)
    );
  }

  private evictFirst(tier: Map<TableEntry, true>): boolean {
    for (;;) {
      const first = tier.keys().next();
      if (first.done) return false;
      const entry = first.value;
      const { evict, isOpen } = entry;
      // Removed first, so a failing close cannot leave it evictable.
      this.remove(entry);
      // A socket that already closed keeps its seat until its close handler
      // settles it (admission.ts, closed): evicting it would free nothing.
      if (isOpen && !isOpen()) continue;
      evict?.();
      return true;
    }
  }

  private place(entry: TableEntry): void {
    // Not attached yet, or already removed: in no tier.
    if (!entry.evict) return;
    const next: SocketTier =
      entry.identity === ""
        ? "pending"
        : entry.doors.size === 0
          ? "doorless"
          : entry.shared > 0
            ? "shared"
            : "alone";
    if (entry.tier === next) return;
    if (entry.tier) this.tiers[entry.tier].delete(entry);
    entry.tier = next;
    this.tiers[next].set(entry, true);
  }
}
