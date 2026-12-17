/** The stored session with its per-file keys folded back in (#1032). */
export async function storedSession<T extends object = Record<string, unknown>>(
  storage: DurableObjectStorage,
): Promise<(T & { files: Record<string, string>; baselineFiles: Record<string, string> }) | undefined> {
  const record = await storage.get<Record<string, unknown> & { fileIndex?: { files: string[]; baseline: string[] } }>("session");
  if (!record) return undefined;
  const { fileIndex, ...rest } = record;
  if (!fileIndex) return rest as never;
  const read = async (prefix: string, paths: string[]) => {
    const values = await storage.list<string>({ prefix });
    return Object.fromEntries(paths.map((path) => [path, values.get(prefix + path) as string]));
  };
  return { ...rest, files: await read("file:", fileIndex.files), baselineFiles: await read("base:", fileIndex.baseline) } as never;
}
