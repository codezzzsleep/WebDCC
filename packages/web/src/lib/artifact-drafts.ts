import type { ArtifactValues } from '@webdcc/protocol';

export interface ArtifactDraft { values: ArtifactValues; pending?: { id: string; values: ArtifactValues } }
const prefix = 'wdcc-artifact-draft:';

export function readArtifactDraft(key: string): ArtifactDraft {
  const raw = sessionStorage.getItem(prefix + key);
  if (raw === null) return { values: {} };
  const draft = JSON.parse(raw) as ArtifactDraft;
  if (!draft || typeof draft.values !== 'object' || draft.values === null || Array.isArray(draft.values)
    || draft.pending !== undefined && (typeof draft.pending.id !== 'string' || typeof draft.pending.values !== 'object' || draft.pending.values === null || Array.isArray(draft.pending.values))) throw new Error('暂存的 Artifact 无法读取，请保留此页面并核对已保存记录。');
  return draft;
}

export function writeArtifactDraft(key: string, draft: ArtifactDraft): void {
  if (Object.keys(draft.values).length === 0 && draft.pending === undefined) sessionStorage.removeItem(prefix + key);
  else sessionStorage.setItem(prefix + key, JSON.stringify(draft));
}
