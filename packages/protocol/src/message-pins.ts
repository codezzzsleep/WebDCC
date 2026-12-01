/** UI organization only; pinning never changes native conversation input. */
export interface MessagePin {
  key: string;
  seq: number;
  turnId: string | null;
  itemKey: string;
  kind: 'user.message' | 'assistant.message';
  text: string;
  truncated: boolean;
  pinnedAt: string;
}
export interface MessagePins {
  sessionId: string;
  entries: MessagePin[];
}
export const messagePinKey = (message: { turnId: string | null; itemKey: string; kind: string }): string =>
  JSON.stringify([message.turnId, message.itemKey, message.kind]);
