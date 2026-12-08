export interface NativeThreadAttachmentPage {
  nativeId: string;
  data: { id: string; attachmentType: string; identityKey: string; payload: unknown; createdAt: number }[];
  nextCursor: string | null;
}
