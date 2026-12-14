import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { readArtifactSkill, readConfigSkill } from './artifact-guide.js';

/** Platform-owned immutable copy. Never writes native user/project profiles. */
export async function prepareArtifactExtension(dataDir: string): Promise<{ root: string; fingerprint: string }> {
  const [artifactText, configText] = await Promise.all([readArtifactSkill(), readConfigSkill()]);
  const fingerprint = createHash('sha256').update(artifactText).update('\0').update(configText).digest('hex');
  const root = join(dataDir, 'platform-extensions', fingerprint);
  await mkdir(join(root, 'skills', 'webdcc-artifacts'), { recursive: true, mode: 0o700 });
  await mkdir(join(root, 'skills', 'webdcc-config'), { recursive: true, mode: 0o700 });
  await mkdir(join(root, '.claude-plugin'), { recursive: true, mode: 0o700 });
  const immutable = async (file: string, content: string): Promise<void> => {
    try { await writeFile(file, content, { mode: 0o600, flag: 'wx' }); }
    catch (cause) {
      if ((cause as NodeJS.ErrnoException).code !== 'EEXIST') throw cause;
      if (await readFile(file, 'utf8') !== content) throw new Error('平台扩展副本已变化，请核对存储目录', { cause });
    }
  };
  await immutable(join(root, 'skills', 'webdcc-artifacts', 'SKILL.md'), artifactText);
  await immutable(join(root, 'skills', 'webdcc-config', 'SKILL.md'), configText);
  await immutable(join(root, '.claude-plugin', 'plugin.json'), JSON.stringify({ name: 'webdcc', description: 'WebDCC file delivery, artifact, and unified configuration guidance', version: '1.1.0' }) + '\n');
  return { root, fingerprint };
}
