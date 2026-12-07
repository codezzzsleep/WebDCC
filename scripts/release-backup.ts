import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { chmod, cp, lstat, mkdir, readdir, rename, rm } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { join } from 'node:path';

interface SnapshotDb { backup(path: string): Promise<unknown>; close(): void }
const Database = createRequire(new URL('../packages/server/package.json', import.meta.url))('better-sqlite3') as
  new (path: string, options: { readonly: true; fileMustExist: true }) => SnapshotDb;

/** Publish complete release snapshots only; leave unrelated backup files alone. */
export async function backupReleaseData(dataDir: string, backupRoot: string, commit: string): Promise<string> {
  const name = `${commit}-${Date.now().toString(36)}-${randomUUID()}`;
  await mkdir(backupRoot, { recursive: true, mode: 0o700 });
  const staged = join(backupRoot, `.partial-${randomUUID()}`);
  const target = join(backupRoot, name);
  await mkdir(staged, { mode: 0o700 });
  try {
    const database = join(dataDir, 'webdcc.db');
    if (existsSync(database)) {
      const db = new Database(database, { readonly: true, fileMustExist: true });
      try { await db.backup(join(staged, 'webdcc.db')); }
      finally { db.close(); }
      await chmod(join(staged, 'webdcc.db'), 0o600);
    }
    // Copy immutable file objects after their database references. The online
    // SQLite snapshot includes committed WAL pages, never the live WAL files.
    const databaseFiles = new Set([database, `${database}-wal`, `${database}-shm`, `${database}-journal`]);
    await cp(dataDir, staged, { recursive: true, filter: source => !databaseFiles.has(source) });
    await chmod(staged, 0o700);
    await rename(staged, target);
  } catch (error) { await rm(staged, { recursive: true, force: true }); throw error; }
  const completed: { path: string; modified: number }[] = [];
  for (const entry of await readdir(backupRoot, { withFileTypes: true })) {
    if (!entry.isDirectory() || !/^[a-f0-9]{40}-[a-z0-9]+(?:-[a-f0-9-]{36})?$/.test(entry.name)) continue;
    const path = join(backupRoot, entry.name);
    completed.push({ path, modified: (await lstat(path)).mtimeMs });
  }
  completed.sort((a, b) => b.modified - a.modified || b.path.localeCompare(a.path));
  for (const old of completed.filter(entry => entry.path !== target).slice(4)) await rm(old.path, { recursive: true });
  return target;
}
