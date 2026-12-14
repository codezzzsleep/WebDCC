import type { ProviderRuntimeConfig } from '@webdcc/protocol';
import type { ProviderRegistry } from './providers.js';

export interface TitleGenerationInput {
  sessionId: string;
  agent: string;
  providerId?: string | null;
  model?: string | null;
  userText: string;
  assistantText?: string;
}

const REFERENCE_HEADER = '请先读取以下会话上下文，再继续处理。';
const REFERENCE_TAIL_MARKER = '索引位于上述服务器工作区。';

const TITLE_SYSTEM_PROMPT = [
  '你是一个对话标题生成助手。请根据用户消息（以及可选的助手回复摘要）生成一个简短、准确的对话标题。',
  '要求：',
  '1. 使用与用户消息相同的语言（中文提问用中文，英文提问用英文）。',
  '2. 尽量简洁：中文不超过 15 个字，英文不超过 8 个词。',
  '3. 只输出标题本身，不要加引号、书名号、序号、Markdown 格式、前缀（如"标题："）或末尾标点。',
].join('\n');

/**
 * Strip WebDCC's session-reference preamble when deriving a user's actual intent
 * for fallback or AI-generated session titles.
 */
export function extractUserIntentText(text: string): string {
  const trimmed = text.trim();
  if (!trimmed.startsWith(REFERENCE_HEADER)) return trimmed;

  const tailIndex = trimmed.indexOf(REFERENCE_TAIL_MARKER);
  if (tailIndex !== -1) {
    const after = trimmed.slice(tailIndex + REFERENCE_TAIL_MARKER.length).trim();
    if (after.length > 0) return after;
  }

  // Fallback to the referenced session title if the user sent no extra instructions.
  const titleMatch = trimmed.match(/^会话："(.+)"$/m);
  if (titleMatch?.[1] !== undefined) {
    const refTitle = titleMatch[1].trim();
    if (refTitle.length > 0 && refTitle !== REFERENCE_HEADER) return refTitle;
  }
  return '会话接续';
}

export function deriveFallbackTitle(text: string): string {
  const intent = extractUserIntentText(text);
  const line = intent.split(/\r?\n/).map(part => part.trim()).find(Boolean) ?? '';
  if (line.length === 0) return '新会话';
  return line.length > 40 ? `${line.slice(0, 40)}…` : line;
}

export function sanitizeGeneratedTitle(raw: string): string | null {
  const firstNonEmpty = raw
    .split(/\r?\n/)
    .map(line => line.trim())
    .find(line => line.length > 0);
  if (firstNonEmpty === undefined) return null;

  let cleaned = firstNonEmpty
    .replace(/^[*#>\s-]+/, '')
    .replace(/\*+/g, '')
    .replace(/`+/g, '')
    .trim()
    .replace(/^(?:标题|对话标题|会话标题|title|session title)\s*[:：-]\s*/i, '')
    .trim();

  // Trim trailing punctuation before and after stripping surrounding quotes/brackets.
  cleaned = cleaned
    .replace(/[。．.!！?？,，;；:：]+$/g, '')
    .trim()
    .replace(/^["'“”‘’「」『』《》【】\[\]]+|["'“”‘’「」『』《》【】\[\]]+$/g, '')
    .trim()
    .replace(/\s+/g, ' ')
    .replace(/[。．.!！?？,，;；:：]+$/g, '')
    .trim();

  if (cleaned.length < 2) return null;
  return cleaned.length > 40 ? cleaned.slice(0, 40).trim() : cleaned;
}

function buildUserPrompt(input: TitleGenerationInput): string {
  const userExcerpt = extractUserIntentText(input.userText).slice(0, 1200);
  const assistantExcerpt = input.assistantText?.trim().slice(0, 800) ?? '';
  if (assistantExcerpt.length === 0) {
    return `用户消息：\n${userExcerpt}\n\n请直接输出对话标题：`;
  }
  return `用户消息：\n${userExcerpt}\n\n助手回复摘要：\n${assistantExcerpt}\n\n请直接输出对话标题：`;
}

function endpointFor(config: ProviderRuntimeConfig, protocol: string): string {
  const mapped = config.endpoints?.[protocol]?.trim();
  const base = mapped && mapped.length > 0 ? mapped : config.baseUrl;
  return base.replace(/\/+$/, '');
}

function extractOpenAiResponsesText(payload: unknown): string | null {
  if (payload === null || typeof payload !== 'object') return null;
  const record = payload as Record<string, unknown>;
  if (typeof record['output_text'] === 'string' && record['output_text'].trim() !== '') {
    return record['output_text'];
  }
  if (Array.isArray(record['output'])) {
    for (const item of record['output']) {
      if (item === null || typeof item !== 'object') continue;
      const content = (item as Record<string, unknown>)['content'];
      if (!Array.isArray(content)) continue;
      for (const part of content) {
        if (part === null || typeof part !== 'object') continue;
        const text = (part as Record<string, unknown>)['text'];
        if (typeof text === 'string' && text.trim() !== '') return text;
      }
    }
  }
  return null;
}

function extractOpenAiResponsesSseText(raw: string): string | null {
  let deltas = '';
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed.startsWith('data:')) continue;
    const data = trimmed.slice(5).trim();
    if (data === '' || data === '[DONE]') continue;
    let parsed: unknown;
    try { parsed = JSON.parse(data); } catch { continue; }
    if (parsed === null || typeof parsed !== 'object') continue;
    const record = parsed as Record<string, unknown>;
    if (record['type'] === 'response.output_text.delta' && typeof record['delta'] === 'string') {
      deltas += record['delta'];
    } else if (record['type'] === 'response.output_text.done' && typeof record['text'] === 'string' && record['text'].trim() !== '') {
      return record['text'];
    } else if (record['type'] === 'response.completed' && record['response'] !== undefined) {
      const completed = extractOpenAiResponsesText(record['response']);
      if (completed !== null) return completed;
    }
  }
  return deltas.trim() === '' ? null : deltas;
}

function extractChatCompletionsText(payload: unknown): string | null {
  if (payload === null || typeof payload !== 'object') return null;
  const choices = (payload as Record<string, unknown>)['choices'];
  if (!Array.isArray(choices) || choices.length === 0) return null;
  const first = choices[0] as Record<string, unknown> | null;
  const message = first?.['message'] as Record<string, unknown> | undefined;
  if (typeof message?.['content'] === 'string') return message['content'];
  if (Array.isArray(message?.['content'])) {
    for (const part of message['content']) {
      if (part !== null && typeof part === 'object' && typeof (part as Record<string, unknown>)['text'] === 'string') {
        return (part as Record<string, unknown>)['text'] as string;
      }
    }
  }
  return null;
}

function extractAnthropicText(payload: unknown): string | null {
  if (payload === null || typeof payload !== 'object') return null;
  const content = (payload as Record<string, unknown>)['content'];
  if (!Array.isArray(content)) return null;
  for (const part of content) {
    if (part !== null && typeof part === 'object' && typeof (part as Record<string, unknown>)['text'] === 'string') {
      return (part as Record<string, unknown>)['text'] as string;
    }
  }
  return null;
}

function extractGeminiText(payload: unknown): string | null {
  if (payload === null || typeof payload !== 'object') return null;
  const candidates = (payload as Record<string, unknown>)['candidates'];
  if (!Array.isArray(candidates) || candidates.length === 0) return null;
  const content = (candidates[0] as Record<string, unknown> | null)?.['content'] as Record<string, unknown> | undefined;
  const parts = content?.['parts'];
  if (!Array.isArray(parts)) return null;
  for (const part of parts) {
    if (part !== null && typeof part === 'object' && typeof (part as Record<string, unknown>)['text'] === 'string') {
      return (part as Record<string, unknown>)['text'] as string;
    }
  }
  return null;
}

interface Candidate {
  config: ProviderRuntimeConfig;
  model: string;
}

export class TitleGenerator {
  private readonly fetchImpl: typeof fetch;
  private readonly timeoutMs: number;

  constructor(
    private readonly providers: ProviderRegistry,
    options: { fetchImpl?: typeof fetch; timeoutMs?: number } = {},
  ) {
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.timeoutMs = options.timeoutMs ?? 12_000;
  }

  async generate(input: TitleGenerationInput): Promise<string | null> {
    const intent = extractUserIntentText(input.userText);
    if (intent.length === 0 && (!input.assistantText || input.assistantText.trim().length === 0)) {
      return null;
    }

    const candidates = this.selectCandidates(input);
    if (candidates.length === 0) return null;

    const userPrompt = buildUserPrompt(input);
    for (const candidate of candidates.slice(0, 5)) {
      try {
        const raw = await this.callCandidate(candidate, userPrompt);
        if (raw !== null) {
          const title = sanitizeGeneratedTitle(raw);
          if (title !== null) return title;
        }
      } catch {
        // Try next candidate provider; title generation is strictly best-effort.
      }
    }
    return null;
  }

  private selectCandidates(input: TitleGenerationInput): Candidate[] {
    const result: Candidate[] = [];
    const seen = new Set<string>();
    const dtos = this.providers.list();
    const dtoById = new Map(dtos.map(item => [item.id, item]));

    const pushProvider = (providerId: string, preferredModel?: string | null) => {
      if (seen.has(providerId)) return;
      seen.add(providerId);
      const config = this.providers.runtimeConfig(providerId);
      if (config === null || !config.apiKey || !config.baseUrl) return;
      const dto = dtoById.get(providerId);
      const model = (preferredModel && preferredModel.trim() !== '' ? preferredModel.trim() : undefined)
        ?? dto?.nativeDefaultModel
        ?? dto?.models[0];
      if (!model) return;
      result.push({ config, model });
    };

    if (input.providerId) pushProvider(input.providerId, input.model);
    for (const dto of dtos) {
      if (!dto.hasKey || dto.models.length === 0) continue;
      pushProvider(dto.id, undefined);
    }
    return result;
  }

  private async postJson(url: string, headers: Record<string, string>, body: unknown): Promise<{ ok: boolean; status: number; json: unknown; text: string }> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    try {
      const response = await this.fetchImpl(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...headers },
        body: JSON.stringify(body),
        signal: controller.signal,
      });
      const text = await response.text();
      let json: unknown = null;
      try { json = JSON.parse(text); } catch { json = null; }
      return { ok: response.ok, status: response.status, json, text };
    } finally {
      clearTimeout(timer);
    }
  }

  private async callCandidate(candidate: Candidate, userPrompt: string): Promise<string | null> {
    const { config, model } = candidate;
    const apiKey = config.apiKey ?? '';
    const protocols = config.protocols;

    if (protocols.includes('openai-responses')) {
      const base = endpointFor(config, 'openai-responses');
      const res = await this.postJson(
        `${base}/responses`,
        { authorization: `Bearer ${apiKey}`, accept: 'text/event-stream, application/json' },
        {
          model,
          instructions: TITLE_SYSTEM_PROMPT,
          input: [{ role: 'user', content: [{ type: 'input_text', text: userPrompt }] }],
          stream: true,
          store: false,
        },
      );
      if (res.ok) {
        const text = res.json !== null ? extractOpenAiResponsesText(res.json) : extractOpenAiResponsesSseText(res.text);
        if (text !== null) return text;
      }
      // Fallback to chat/completions on the same OpenAI-compatible base URL.
      const fallback = await this.postJson(
        `${base}/chat/completions`,
        { authorization: `Bearer ${apiKey}` },
        {
          model,
          messages: [
            { role: 'system', content: TITLE_SYSTEM_PROMPT },
            { role: 'user', content: userPrompt },
          ],
          max_tokens: 64,
          temperature: 0.2,
        },
      );
      if (fallback.ok) return extractChatCompletionsText(fallback.json);
      return null;
    }

    if (protocols.includes('anthropic-messages')) {
      const base = endpointFor(config, 'anthropic-messages');
      const url = base.endsWith('/v1') ? `${base}/messages` : `${base}/v1/messages`;
      const res = await this.postJson(
        url,
        { 'x-api-key': apiKey, 'anthropic-version': '2023-06-01' },
        {
          model,
          max_tokens: 64,
          system: TITLE_SYSTEM_PROMPT,
          messages: [{ role: 'user', content: userPrompt }],
        },
      );
      if (res.ok) return extractAnthropicText(res.json);
      return null;
    }

    if (protocols.includes('gemini-api')) {
      const base = endpointFor(config, 'gemini-api');
      const url = `${base}/v1beta/models/${encodeURIComponent(model)}:generateContent`;
      const res = await this.postJson(
        url,
        { 'x-goog-api-key': apiKey },
        {
          systemInstruction: { parts: [{ text: TITLE_SYSTEM_PROMPT }] },
          contents: [{ role: 'user', parts: [{ text: userPrompt }] }],
          generationConfig: { maxOutputTokens: 64, temperature: 0.2 },
        },
      );
      if (res.ok) return extractGeminiText(res.json);
      return null;
    }

    // Generic OpenAI-compatible chat completions fallback.
    const base = endpointFor(config, protocols[0] ?? 'openai-chat');
    const res = await this.postJson(
      `${base}/chat/completions`,
      { authorization: `Bearer ${apiKey}` },
      {
        model,
        messages: [
          { role: 'system', content: TITLE_SYSTEM_PROMPT },
          { role: 'user', content: userPrompt },
        ],
        max_tokens: 64,
        temperature: 0.2,
      },
    );
    if (res.ok) return extractChatCompletionsText(res.json);
    return null;
  }
}
