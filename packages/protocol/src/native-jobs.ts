export interface NativeJobView {
  id: string;
  kind: string;
  label: string;
  owner?: string;
  status: 'failed' | 'running' | 'stopping' | 'completed' | 'killed';
  progress?: string;
  detail?: string;
  startedAt: number;
  finishedAt?: number;
  output: { total: number; earliest: number; spillPaths?: string[] };
}
export interface NativeJobOutput {
  nativeId: string;
  hostFingerprint: string;
  job: NativeJobView;
  chunks: { at: number; text: string; channel?: 'stdout' | 'stderr' | 'log'; gapBefore?: true }[];
  /** Only a native output frame supplies an advanced read cursor. */
  next?: number;
  lossy?: boolean;
  /** Native follow delivered its terminal status after draining the output. */
  drained: boolean;
}
