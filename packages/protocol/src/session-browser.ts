import type { FsReadResponse } from './api.js';

export interface ConversationInput {
  seq: number;
  ordinal: number;
  at: string;
  text: string;
  truncated?: boolean;
  attachments: number;
  intent?: string;
}
export interface ConversationInputText { sessionId: string; seq: number; text: string }
export interface SessionBrowserPage<T> {
  sessionId: string;
  resetSeq: number;
  throughSeq: number;
  total: number;
  entries: T[];
  next?: string;
}
export interface SessionArtifact {
  id: string;
  kind: 'file' | 'form';
  name: string;
  seq: number;
  path?: string;
  offset?: number;
}

export interface ArtifactFileObservation {
  sessionId: string;
  workspaceId: string;
  seq: number;
  path: string;
  observedAt: string;
  status: 'available' | 'missing' | 'unavailable';
  file?: FsReadResponse;
  reason?: string;
}

export type ExtensionChoice = 'inherit' | 'on' | 'off';
export interface ExtensionPreferences {
  codex: ExtensionChoice;
  'claude-code': ExtensionChoice;
  dsh: ExtensionChoice;
}
export interface ExtensionSettings {
  scope: string;
  revision: string;
  preferences: ExtensionPreferences;
  effective: Record<keyof ExtensionPreferences, boolean>;
}
