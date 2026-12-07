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
}
export interface NativeTerminalDirectory {
  nativeId: string;
  hostFingerprint: string;
  terminals: NativeRetainedTerminal[];
}
export interface NativeTerminalScreen {
  nativeId: string;
  hostFingerprint: string;
  sequence: number;
  screen: string;
  info: NativeRetainedTerminal;
}
