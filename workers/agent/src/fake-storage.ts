/** In-memory stand-in for DurableObjectStorage's key/value API, for tests. Values
 *  are cloned like the real storage, and put/delete take one key or a batch. */

export function fakeKv(store: Map<string, unknown>) {
  return {
    get: async (k: string) => structuredClone(store.get(k)),
    put: async (k: string | Record<string, unknown>, v?: unknown) => {
      for (const [key, value] of typeof k === "string" ? [[k, v] as const] : Object.entries(k)) store.set(key, structuredClone(value));
    },
    delete: async (k: string | string[]) => {
      for (const key of [k].flat()) store.delete(key);
      return true;
    },
    deleteAll: async () => store.clear(),
    list: async ({ prefix = "" }: { prefix?: string } = {}) =>
      new Map([...store].filter(([key]) => key.startsWith(prefix)).map(([key, value]) => [key, structuredClone(value)])),
  };
}

/** The stored session with its per-file keys folded back into `files` / `baselineFiles` (#1032). */
export function savedSession(store: Map<string, unknown>): any {
  const record = store.get("session") as Record<string, any> | undefined;
  if (!record) return record;
  const { fileIndex, ...rest } = record;
  if (!fileIndex) return structuredClone(rest);
  const pick = (prefix: string, paths: string[]) => Object.fromEntries(paths.map((p) => [p, store.get(prefix + p)]));
  return structuredClone({ ...rest, files: pick("file:", fileIndex.files), baselineFiles: pick("base:", fileIndex.baseline) });
}
