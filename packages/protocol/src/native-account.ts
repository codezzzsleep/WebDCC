export type NativeAccountBalance = null | { status: 'failed' } | {
  status: 'ready';
  value: { currency: 'CNY' | 'USD'; balance: string }[];
  bonusWallets: { currency: 'CNY' | 'USD'; balance: string }[];
};
export interface NativeAccountView {
  agent: string;
  hostFingerprint: string;
  observedAt: string;
  credentialState: 'signed-out' | 'credential-stored';
  balance: NativeAccountBalance;
}
