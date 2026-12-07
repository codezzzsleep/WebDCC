export interface NativeSessionDirectoryEntry {
  nativeId: string;
  title: string;
  lastModified: number;
  revision: string;
  cwd?: string;
  tag?: string;
}
export interface NativeSessionDirectory {
  agent: string;
  profileFingerprint: string;
  entries: NativeSessionDirectoryEntry[];
  nextOffset: number;
  hasMore: boolean;
  searchScope?: 'page';
}
export interface NativeSessionPreview {
  nativeId: string;
  profileFingerprint: string;
  revision: string;
  messages: { type: string; uuid: string; message: unknown }[];
  nextOffset: number;
  hasMore: boolean;
}
