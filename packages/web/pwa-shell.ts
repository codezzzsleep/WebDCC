export interface BuildManifestEntry { file: string; isEntry?: boolean; imports?: string[]; css?: string[]; assets?: string[] }

/** The entry's static dependencies are needed at startup; dynamic imports are not. */
export function shellFiles(manifest: Record<string, BuildManifestEntry>): Set<string> {
  const files = new Set<string>(); const seen = new Set<string>();
  const visit = (key: string): void => {
    if (seen.has(key)) return;
    const chunk = manifest[key];
    if (!chunk) throw new Error(`Missing application shell dependency: ${key}`);
    seen.add(key); files.add(chunk.file);
    for (const file of [...chunk.css ?? [], ...chunk.assets ?? []]) files.add(file);
    for (const dependency of chunk.imports ?? []) visit(dependency);
  };
  for (const [key, chunk] of Object.entries(manifest)) if (chunk.isEntry) visit(key);
  if (files.size === 0) throw new Error('Application shell entry is missing');
  return files;
}
