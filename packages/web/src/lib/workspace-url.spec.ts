import { describe, expect, it } from 'vitest';
import { workspaceFileUrl } from './workspace-url.js';

const workspaceId = 'test-workspace';
const origin = 'http://localhost:8080';

describe('workspaceFileUrl', () => {
  it.each([
    'http://127.0.0.1:8787，随后继续。',
    'http://127.0.0.1:8787%EF%BC%8C%E9%9A%8F%E5%90%8E',
    'https://localhost:invalid/',
    'https://[invalid]/',
  ])('discards malformed HTTP links without throwing: %s', value => {
    expect(workspaceFileUrl(value, workspaceId, origin)).toBeUndefined();
  });

  it.each([
    'https://example.com/docs?q=test#section',
    'http://127.0.0.1:8787',
    `${origin}/s/session-id`,
    '#section',
  ])('preserves normal links: %s', value => {
    expect(workspaceFileUrl(value, workspaceId, origin)).toBe(value);
  });

  it.each([
    '/tmp/说明.md',
    'sandbox:/tmp/说明.md',
    'file:///tmp/%E8%AF%B4%E6%98%8E.md',
    `${origin}/tmp/%E8%AF%B4%E6%98%8E.md`,
  ])('keeps workspace file rewriting intact: %s', value => {
    expect(workspaceFileUrl(value, workspaceId, origin)).toBe(
      `/api/workspaces/${workspaceId}/raw?path=${encodeURIComponent('/tmp/说明.md')}`,
    );
  });
});
