import type { ModelOption } from './adapter.js';

export interface CodexSubagentPreferences {
  model?: string;
  reasoningEffort?: string;
  catalogSkill: boolean;
}
export interface CodexSubagentSettings {
  supported: boolean;
  reason?: string;
  nativeVersion?: string;
  providerId: string | null;
  preferences: CodexSubagentPreferences;
  models: ModelOption[];
  revision: string;
}
export function isCodexSubagentPreferences(value: unknown): value is CodexSubagentPreferences {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const v = value as Record<string, unknown>;
  const name = (x: unknown) => typeof x === 'string' && x.length > 0 && x.length <= 256 && [...x].every(char => char.charCodeAt(0) >= 32);
  return Object.keys(v).every(key => ['model', 'reasoningEffort', 'catalogSkill'].includes(key))
    && typeof v['catalogSkill'] === 'boolean' && (v['model'] === undefined || name(v['model']))
    && (v['reasoningEffort'] === undefined || name(v['reasoningEffort']) && v['model'] !== undefined);
}
