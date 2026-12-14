import { stableAtLeast } from '@webdcc/protocol';

/** The schema baseline stays frozen; runtime compatibility is reviewed separately. */
export const PINNED_VERSION = '0.167.0';
export const SUPPORTED_CODEX_VERSIONS = ['0.167.0', '0.168.0', '0.169.0', '0.172.0', '0.173.0', '0.177.0'] as const;

export function isSupportedCodexVersion(version: string | undefined): boolean {
  return stableAtLeast(version, PINNED_VERSION);
}

export const CODEX_COMPATIBILITY_LABEL = `稳定版 ≥ ${PINNED_VERSION}`;

/** Optional extensions and Provider continuation were reviewed from 0.172.0. */
export function supportsCodexExtensions(version: string | undefined): boolean {
  return stableAtLeast(version, '0.172.0');
}
