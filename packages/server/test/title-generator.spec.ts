import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { FakeAdapter } from '@webdcc/fake-adapter';
import { openDb } from '../src/db.js';
import { SessionManager } from '../src/manager.js';
import { ProviderRegistry } from '../src/providers.js';
import { Store } from '../src/store.js';
import {
  TitleGenerator,
  deriveFallbackTitle,
  extractUserIntentText,
  sanitizeGeneratedTitle,
} from '../src/title-generator.js';

async function waitFor(condition: () => boolean, timeoutMs = 5_000): Promise<void> {
  const started = Date.now();
  while (!condition()) {
    if (Date.now() - started > timeoutMs) throw new Error('等待超时');
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

describe('title-generator helpers', () => {
  it('strips WebDCC session-reference preamble to extract actual user intent', () => {
    const prompt = [
      '请先读取以下会话上下文，再继续处理。',
      '会话："请先读取以下会话上下文，再继续处理。"',
      'Agent：Antigravity',
      '原生 Session ID：abc',
      'WebDCC 会话 ID：01TEST',
      '工作区："/root"',
      '索引位于上述服务器工作区。',
      '',
      '帮我把对话标题改成 AI 自动生成',
    ].join('\n');

    expect(extractUserIntentText(prompt)).toBe('帮我把对话标题改成 AI 自动生成');
    expect(deriveFallbackTitle(prompt)).toBe('帮我把对话标题改成 AI 自动生成');
  });

  it('falls back to referenced session title when no trailing user text exists', () => {
    const prompt = [
      '请先读取以下会话上下文，再继续处理。',
      '会话："修复 Provider 导入逻辑"',
      '索引位于上述服务器工作区。',
    ].join('\n');
    expect(deriveFallbackTitle(prompt)).toBe('修复 Provider 导入逻辑');
  });

  it('sanitizes markdown, quotes, prefixes, and trailing punctuation from LLM titles', () => {
    expect(sanitizeGeneratedTitle('标题：「AI 自动生成会话标题」。\n附加说明')).toBe('AI 自动生成会话标题');
    expect(sanitizeGeneratedTitle('**Title: Fix WebDCC Auth Flow!**')).toBe('Fix WebDCC Auth Flow');
    expect(sanitizeGeneratedTitle('   \n  ')).toBeNull();
    expect(sanitizeGeneratedTitle('a')).toBeNull();
  });
});

describe('TitleGenerator provider dispatch', () => {
  it('generates titles via openai-responses, anthropic-messages, gemini-api, and falls back across providers', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'wdcc-title-gen-'));
    try {
      const db = openDb(':memory:');
      const store = new Store(db);
      const registry = new ProviderRegistry(store, dir);
      await registry.init();

      const openai = await registry.create({
        name: 'OpenAI Proxy',
        baseUrl: 'https://openai.example.test/v1',
        protocols: ['openai-responses'],
        models: ['gpt-test'],
        apiKey: 'sk-openai-test',
      });
      const claude = await registry.create({
        name: 'Claude Proxy',
        baseUrl: 'https://claude.example.test',
        protocols: ['anthropic-messages'],
        models: ['claude-test'],
        apiKey: 'sk-claude-test',
      });
      const gemini = await registry.create({
        name: 'Gemini Proxy',
        baseUrl: 'https://gemini.example.test',
        protocols: ['gemini-api'],
        models: ['gemini-test'],
        apiKey: 'sk-gemini-test',
      });

      const calls: string[] = [];
      const mockFetch: typeof fetch = async (input) => {
        const url = String(input);
        calls.push(url);
        if (url === 'https://openai.example.test/v1/responses') {
          const sse = [
            'event: response.output_text.delta',
            'data: {"type":"response.output_text.delta","delta":"「排查"}',
            '',
            'event: response.output_text.delta',
            'data: {"type":"response.output_text.delta","delta":"构建失败」"}',
            '',
            'data: [DONE]',
          ].join('\n');
          return new Response(sse, { status: 200, headers: { 'content-type': 'text/event-stream' } });
        }
        if (url === 'https://claude.example.test/v1/messages') {
          return new Response(JSON.stringify({ content: [{ type: 'text', text: 'Title: Refactor Auth Middleware.' }] }), { status: 200 });
        }
        if (url === 'https://gemini.example.test/v1beta/models/gemini-test:generateContent') {
          return new Response(JSON.stringify({ candidates: [{ content: { parts: [{ text: '部署线上校验' }] } }] }), { status: 200 });
        }
        return new Response('not found', { status: 404 });
      };

      const generator = new TitleGenerator(registry, { fetchImpl: mockFetch, timeoutMs: 2_000 });

      expect(await generator.generate({
        sessionId: 's1',
        agent: 'codex',
        providerId: openai.id,
        model: 'gpt-test',
        userText: '帮我排查一下 pnpm build 报错',
      })).toBe('排查构建失败');

      expect(await generator.generate({
        sessionId: 's2',
        agent: 'claude-code',
        providerId: claude.id,
        model: 'claude-test',
        userText: 'Refactor the auth middleware to use cookies',
      })).toBe('Refactor Auth Middleware');

      expect(await generator.generate({
        sessionId: 's3',
        agent: 'antigravity',
        providerId: gemini.id,
        model: 'gemini-test',
        userText: '帮我部署并校验线上接口',
      })).toBe('部署线上校验');

      // When session has no providerId (e.g. Antigravity OAuth), falls back to available configured providers.
      expect(await generator.generate({
        sessionId: 's4',
        agent: 'antigravity',
        providerId: null,
        userText: '帮我排查一下 pnpm build 报错',
      })).toBe('排查构建失败');

      expect(calls).toContain('https://openai.example.test/v1/responses');
      expect(calls).toContain('https://claude.example.test/v1/messages');
      expect(calls).toContain('https://gemini.example.test/v1beta/models/gemini-test:generateContent');
      db.close();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe('SessionManager AI title lifecycle', () => {
  it('sets fallback title first, then replaces it with AI-generated title and pushes feed update', async () => {
    const db = openDb(':memory:');
    const store = new Store(db);
    const workspace = store.createWorkspace('ws', '/tmp');
    const feedTitles: string[] = [];

    let resolveTitle: ((title: string | null) => void) | undefined;
    const manager = new SessionManager(store, {
      idleDisposeMin: 30,
      generateTitle: async () => new Promise<string | null>((resolve) => { resolveTitle = resolve; }),
    });
    manager.registerAdapter(new FakeAdapter({ id: 'codex', delayMs: 5 }));
    manager.setHooks({
      onFeed: (_sid, patch) => { if (typeof patch.title === 'string') feedTitles.push(patch.title); },
      onEvent: () => undefined,
      onDelta: () => undefined,
      onUpdate: () => undefined,
      onStatus: () => undefined,
    });

    const session = await manager.createSession({ workspaceId: workspace.id, agent: 'codex' });
    await manager.send(session.id, { text: '请先读取以下会话上下文，再继续处理。\n索引位于上述服务器工作区。\n\n优化会话标题生成' });

    expect(store.getSession(session.id)?.title).toBe('优化会话标题生成');
    expect(store.titleSource(session.id)).toBe('fallback');
    expect(resolveTitle).toBeTypeOf('function');

    resolveTitle?.('AI 自动生成会话标题');
    await waitFor(() => store.titleSource(session.id) === 'ai');

    expect(store.getSession(session.id)?.title).toBe('AI 自动生成会话标题');
    expect(feedTitles).toContain('AI 自动生成会话标题');
    await manager.disposeAll();
    db.close();
  });

  it('never overwrites an explicit user rename even if AI title generation was in flight', async () => {
    const db = openDb(':memory:');
    const store = new Store(db);
    const workspace = store.createWorkspace('ws', '/tmp');

    let resolveTitle: ((title: string | null) => void) | undefined;
    const manager = new SessionManager(store, {
      idleDisposeMin: 30,
      generateTitle: async () => new Promise<string | null>((resolve) => { resolveTitle = resolve; }),
    });
    manager.registerAdapter(new FakeAdapter({ id: 'codex', delayMs: 5 }));

    const session = await manager.createSession({ workspaceId: workspace.id, agent: 'codex' });
    await manager.send(session.id, { text: '帮我检查一下日志' });
    expect(store.titleSource(session.id)).toBe('fallback');

    await manager.rename(session.id, '我的自定义标题');
    expect(store.titleSource(session.id)).toBe('user');

    resolveTitle?.('日志排查');
    await new Promise((resolve) => setTimeout(resolve, 30));

    expect(store.getSession(session.id)?.title).toBe('我的自定义标题');
    expect(store.titleSource(session.id)).toBe('user');
    await manager.disposeAll();
    db.close();
  });
});
