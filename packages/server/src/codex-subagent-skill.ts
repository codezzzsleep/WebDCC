import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import type { CodexSubagentPreferences, ModelOption } from '@webdcc/protocol';

/** Immutable per-runtime skill roots live in private app data, outside the
 * workspace and native profile. Old roots cannot be overwritten mid-turn. */
export async function createSubagentSkill(dataDir: string, sessionId: string, providerId: string | null, version: string, models: ModelOption[], preferences: CodexSubagentPreferences): Promise<string> {
  const root = join(dataDir, 'native-skills', sessionId, randomUUID());
  const skill = join(root, 'webdcc-model-routing');
  await mkdir(skill, { recursive: true, mode: 0o700 });
  await writeFile(join(skill, 'SKILL.md'), `---
name: webdcc-model-routing
description: Consult this session's available coding models when choosing a model for a native Codex sub-agent.
---

Read [catalog.json](catalog.json) for this session's native model catalog and the user's optional default child model.
Use Codex's existing spawn_agent and the arguments it actually exposes. Omit model to use the configured native child default; choose another listed model when the task or user calls for it. The parent model stays unchanged.
Keep native permissions, tool definitions, role rules and history-fork restrictions. A full-history fork may reject model overrides; follow the native contract rather than rebuilding its context. A catalog listing does not prove a Provider can currently serve that model.
The catalog applies to the current Provider only. Video and music services are separate capabilities and are not coding sub-agent models merely because their names appear in a request. If the native tool does not expose model selection, report the limitation.
`, { mode: 0o600, flag: 'wx' });
  await writeFile(join(skill, 'catalog.json'), JSON.stringify({ nativeVersion: version, providerId, capturedAt: new Date().toISOString(), preferences,
    models: models.map(({ id, label, reasoningEfforts }) => ({ id, label, reasoningEfforts })) }, null, 2) + '\n', { mode: 0o600, flag: 'wx' });
  return root;
}
