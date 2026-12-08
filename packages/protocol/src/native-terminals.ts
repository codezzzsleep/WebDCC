export interface NativeRetainedTerminal {
  id: string;
  title: string;
  shell: { path: string; args: string[]; name: string };
  /** Initial cwd; shell directory changes are not reflected in this field. */
  cwd: string;
  cols: number;
  rows: number;
  state: 'failed' | 'running' | 'exited';
  exitCode: number | null;
  error?: string;
  origin?: 'user' | 'agent';
  control?: 'user' | 'agent';
  sandboxMode?: 'read-only' | 'workspace-write' | 'danger-full-access';
}
export interface NativeTerminalDirectory {
  nativeId: string;
  hostFingerprint: string;
  terminals: NativeRetainedTerminal[];
}
/** Native rc.5 physical-attachment input. Never persist or replay these commands. */
export type NativeTerminalInput =
  | { type: 'write'; sequence: number; data: string; typed?: boolean }
  | { type: 'resize'; sequence: number; cols: number; rows: number };
export interface NativeTerminalEnvironment {
  cwd: string;
  maxInputBytes: number;
  maxBufferedBytes: number;
  maxCols: number;
  maxRows: number;
  scrollback: number;
}
export type NativeTerminalOutput =
  | { type: 'snapshot'; sequence: number; screen: string; info: NativeRetainedTerminal; writable: boolean; environment: NativeTerminalEnvironment; inputWindow?: { maxBytes: number; frameOverheadBytes: number } }
  | { type: 'output'; sequence: number; data: string }
  | { type: 'state'; info: NativeRetainedTerminal; writable: boolean }
  | { type: 'ack'; sequence: number; refusal?: 'read-only' | 'not-running' }
  | { type: 'closed'; reason: string };
export interface NativeTerminalAttachment {
  send(input: NativeTerminalInput): void;
  /** Detach only; the native terminal process survives. */
  close(): void;
}
export interface NativeTerminalTarget {
  nativeId: string;
  hostFingerprint: string;
  terminalId: string;
}
