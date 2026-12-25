import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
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
  await mkdir(join(root, '.agents', 'skills', 'webdcc-artifacts'), { recursive: true, mode: 0o700 });
  await mkdir(join(root, '.agents', 'skills', 'webdcc-config'), { recursive: true, mode: 0o700 });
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
  await immutable(join(root, '.agents', 'skills', 'webdcc-artifacts', 'SKILL.md'), artifactText);
  await immutable(join(root, '.agents', 'skills', 'webdcc-config', 'SKILL.md'), configText);
  await immutable(join(root, '.claude-plugin', 'plugin.json'), JSON.stringify({ name: 'webdcc', description: 'WebDCC file delivery, artifact, and unified configuration guidance', version: '1.1.0' }) + '\n');
  return { root, fingerprint };
}

/**
 * Sync WebDCC's self-configuration skill into host-level skill roots for Agents
 * that discover global user skills (DSH `$DSH_HOME/skills` and Antigravity
 * `~/.gemini/config/skills`). Only called on production/non-test server startup.
 */
export async function syncHostConfigSkills(env: NodeJS.ProcessEnv = process.env): Promise<string[]> {
  const configText = await readConfigSkill();
  const home = env['HOME'] || homedir();
  const dshHome = env['DSH_HOME'] || join(home, '.dsh');
  const claudeHome = env['CLAUDE_CONFIG_DIR'] || join(home, '.claude');
  const agentsHome = env['DSH_AGENTS_HOME'] || join(home, '.agents');
  const targets = [
    join(dshHome, 'skills', 'webdcc-config', 'SKILL.md'),
    join(home, '.gemini', 'config', 'skills', 'webdcc-config', 'SKILL.md'),
    join(claudeHome, 'skills', 'webdcc-config', 'SKILL.md'),
    join(agentsHome, 'skills', 'webdcc-config', 'SKILL.md'),
  ];
  const synced: string[] = [];
  for (const file of targets) {
    try {
      await mkdir(join(file, '..'), { recursive: true, mode: 0o700 });
      const existing = await readFile(file, 'utf8').catch(() => null);
      if (existing !== configText) await writeFile(file, configText, { mode: 0o600 });
      synced.push(file);
    } catch {
      // Best-effort sync; never block server startup.
    }
  }
  return synced;
}
