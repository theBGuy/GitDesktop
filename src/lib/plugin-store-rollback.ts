/** Structural Store subset so the helper needs no runtime imports. */
export interface RollbackableStore {
  entries<T>(): Promise<Array<[key: string, value: T]>>;
  set(key: string, value: unknown): Promise<void>;
  delete(key: string): Promise<unknown>;
  save(): Promise<void>;
  reload(options?: { ignoreDefaults?: boolean }): Promise<void>;
  /** A refused save of this store leaves its file as it was, so a rollback has nothing to put
   *  back there and never saves: a file it can't read, even a missing or empty one, can be whole
   *  a moment later. Without the mark, the store's own save can have cut the file off. */
  readonly isSavedWhole?: true;
}

/** Raw reload must reject missing files so the pre-write snapshot can restore them.
 * The caller holds the lock until rollback settles, even if snapshot restore fails.
 * The original rejection passes through unchanged because callers' error handlers
 * match on that rejection object. */
export async function writeWithRollback<T>(
  store: RollbackableStore,
  write: () => Promise<T>,
): Promise<T> {
  const snapshot = await store.entries<unknown>();
  try {
    return await write();
  } catch (error) {
    let restored = false;
    try {
      await store.reload({ ignoreDefaults: true });
      restored = true;
    } catch {
      try {
        // The keys that memory lacks first, the ones the write added last: records it moved from
        // one key to another are under at least one of them throughout. A quit in between can save
        // memory over an empty file.
        const held = new Set((await store.entries<unknown>()).map(([k]) => k));
        const kept = new Set(snapshot.map(([key]) => key));
        for (const [key, value] of snapshot)
          if (!held.has(key)) await store.set(key, value);
        for (const [key, value] of snapshot)
          if (held.has(key)) await store.set(key, value);
        for (const key of held) if (!kept.has(key)) await store.delete(key);
        restored = true;
      } catch {
        // Unrestored memory may contain failed or partial edits; saving it would
        // persist values the caller is being told failed.
      }
    }
    if (restored && !store.isSavedWhole) {
      try {
        await store.save();
      } catch {
        // Save cancels the autosave debounce before writing; reload never does.
        // Even a rejected save disarms a late write outside the caller's lock.
      }
    }
    throw error;
  }
}
