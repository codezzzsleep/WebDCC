import { mkdtemp, mkdir, readdir, readFile, rm, symlink, utimes, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { backupReleaseData } from './release-backup.js';

interface TestDb { exec(sql: string): void; prepare(sql: string): { all(): unknown[]; get(): unknown }; close(): void }
const Database = createRequire(new URL('../packages/server/package.json', import.meta.url))('better-sqlite3') as new (path: string) => TestDb;

it('backs up committed WAL state while excluding uncommitted writes and live SQLite sidecars', async () => {
  const root = await mkdtemp(join(tmpdir(), 'wdcc-release-wal-')); const data = join(root, 'data');
  await mkdir(data); const db = new Database(join(data, 'webdcc.db'));
  try {
    db.exec("PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0; CREATE TABLE records (value TEXT); INSERT INTO records VALUES ('committed'); BEGIN; INSERT INTO records VALUES ('uncommitted')");
    await writeFile(join(data, 'file-object'), 'retained bytes');
    const target = await backupReleaseData(data, join(root, 'backups'), 'a'.repeat(40));
    const snapshot = new Database(join(target, 'webdcc.db'));
    try {
      expect(snapshot.prepare('PRAGMA integrity_check').get()).toEqual({ integrity_check: 'ok' });
      expect(snapshot.prepare('SELECT * FROM records').all()).toEqual([{ value: 'committed' }]);
    } finally { snapshot.close(); }
    expect(await readFile(join(target, 'file-object'), 'utf8')).toBe('retained bytes');
    expect(await readdir(target)).not.toContain('webdcc.db-wal');
    expect(await readdir(target)).not.toContain('webdcc.db-shm');
  } finally { db.close(); await rm(root, { recursive: true, force: true }); }
});

it('retains five completed release backups and leaves unrelated files and symlinks alone', async () => {
  const root = await mkdtemp(join(tmpdir(), 'wdcc-release-retention-')); const data = join(root, 'data'); const backups = join(root, 'backups');
  try {
    await mkdir(data); await mkdir(backups);
    await writeFile(join(data, 'setting'), 'value');
    for (let i = 0; i < 7; i++) {
      const path = join(backups, `${'a'.repeat(40)}-${i}`); await mkdir(path); await utimes(path, i + 1, i + 1);
    }
    await mkdir(join(backups, 'manual-archive'));
    await symlink(data, join(backups, `${'b'.repeat(40)}-old`));
    const target = await backupReleaseData(data, backups, 'c'.repeat(40));
    expect(await readdir(backups)).toEqual(expect.arrayContaining(['manual-archive', `${'b'.repeat(40)}-old`]));
    expect((await readdir(backups)).filter(name => name.startsWith('a'.repeat(40)))).toEqual([3, 4, 5, 6].map(i => `${'a'.repeat(40)}-${i}`));
    expect(await readFile(join(target, 'setting'), 'utf8')).toBe('value');
    await writeFile(join(data, 'webdcc.db'), 'invalid database');
    await expect(backupReleaseData(data, backups, 'd'.repeat(40))).rejects.toThrow();
    expect((await readdir(backups)).some(name => name.startsWith('.partial-') || name.startsWith('d'.repeat(40)))).toBe(false);
    expect(await readFile(join(target, 'setting'), 'utf8')).toBe('value');
  } finally { await rm(root, { recursive: true, force: true }); }
});
