import { readFile } from 'node:fs/promises';

export function readArtifactSkill(): Promise<string> {
  return readFile(new URL('./skills/webdcc-artifacts/SKILL.md', import.meta.url), 'utf8');
}
