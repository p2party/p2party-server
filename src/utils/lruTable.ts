/**
 * A Map in least-recently-used order, bounded at `capacity` entries: the
 * per-source tables of the door's knock limits (door/knockLimits.ts) and of
 * its relay grants (relay/sourceGrants.ts). A source that sends nothing for
 * long enough is dropped to make room, which only ever gives it a fresh
 * budget, never a smaller one.
 */
export class LruTable<V> {
  private readonly entries = new Map<string, V>();
  constructor(private readonly capacity: number) {}
  get size(): number {
    return this.entries.size;
  }
  /** The entry of `key`, made with `create` if there is none, now the newest. */
  use(key: string, create: () => V): V {
    let value = this.entries.get(key);
    if (value === undefined) {
      if (this.entries.size >= this.capacity) {
        const oldest = this.entries.keys().next();
        if (!oldest.done) this.entries.delete(oldest.value);
      }
      value = create();
    } else this.entries.delete(key);
    this.entries.set(key, value);
    return value;
  }
  /** The entry of `key`, if any, without touching its place. */
  peek(key: string): V | undefined {
    return this.entries.get(key);
  }
}
