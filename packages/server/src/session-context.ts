import type { SessionContextBudget, SessionContextUsage, SessionDto } from '@webdcc/protocol';
import type { Db } from './db.js';

type RecordValue = Record<string, unknown>;
function record(value: unknown): RecordValue {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as RecordValue : {};
}
function count(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}
function sum(input: unknown, output: unknown, ...cache: unknown[]): number | undefined {
  const a = count(input); const b = count(output);
  if (a === undefined || b === undefined || cache.some(value => value !== undefined && value !== null && count(value) === undefined)) return undefined;
  return count(a + b + cache.reduce<number>((total, value) => total + (count(value) ?? 0), 0));
}
interface ContextRow {
  seq: number;
  at: string;
  kind: string;
  native_type: string | null;
  subtype: string | null;
  marker: string | null;
  model: string | null;
  usage: string | null;
  token_usage: string | null;
  model_usage: string | null;
  request_context: string | null;
  context_budget: string | null;
}

function budgetObservation(value: string): SessionContextBudget | undefined {
  const budget = record(JSON.parse(value));
  if (typeof budget['model'] !== 'string' || typeof budget['nativeVersion'] !== 'string' ||
    !['bundled-native', 'native-cache', 'configured-catalog'].includes(String(budget['catalogSource'])) ||
    typeof budget['windowConfigured'] !== 'boolean' || typeof budget['compactionConfigured'] !== 'boolean') return undefined;
  const window = count(budget['modelWindowTokens']); const usable = count(budget['usableBudgetTokens']);
  if (!window || !usable || usable > window) return undefined;
  if (budget['autoCompactTokens'] !== undefined && !count(budget['autoCompactTokens'])) return undefined;
  if (budget['autoCompactScope'] !== undefined && !['total', 'body_after_prefix'].includes(String(budget['autoCompactScope']))) return undefined;
  return budget as unknown as SessionContextBudget;
}

function claudeCapacity(capacities: RecordValue, model: string | undefined, sawResult: boolean): {
  tokens?: number; status: NonNullable<SessionContextUsage['capacityStatus']>;
} {
  if (!sawResult) return { status: 'awaiting-result' };
  if (model === undefined) return { status: 'model-unmatched' };
  let entry: unknown;
  if (Object.hasOwn(capacities, model)) entry = capacities[model];
  else {
    const matches = Object.values(capacities).filter(value => record(value)['canonicalModel'] === model);
    if (matches.length > 1) return { status: 'ambiguous-model' };
    if (matches.length === 1) entry = matches[0];
    else return { status: Object.keys(capacities).length === 0 ? 'not-reported' : 'model-unmatched' };
  }
  const tokens = count(record(entry)['contextWindow']);
  return tokens === undefined || tokens === 0 ? { status: 'not-reported' } : { tokens, status: 'reported' };
}

export function readSessionContext(db: Db, session: SessionDto): SessionContextUsage | undefined {
  const boundary = session.conversation;
  const previousNative = session.nativeId !== undefined && boundary?.previousNativeId !== session.nativeId ? boundary?.previousNativeId : undefined;
  // Project only metadata: assistant bodies and tool outputs stay in SQLite.
  // Child assistant messages never describe the main conversation's context.
  const rows = db.prepare(`SELECT seq, at, kind,
      json_extract(native, '$.type') AS native_type,
      json_extract(native, '$.subtype') AS subtype,
      json_extract(data, '$.nativeType') AS marker,
      COALESCE(json_extract(native, '$.message.model'), json_extract(native, '$.model'),
        json_extract(native, '$.threadSettings.model'), json_extract(native, '$.data.model')) AS model,
      CASE WHEN json_extract(native, '$.type') = 'assistant' THEN json_extract(native, '$.message.usage')
        WHEN kind = 'usage' THEN json_extract(native, '$.usage') END AS usage,
      json_extract(native, '$.tokenUsage') AS token_usage,
      CASE WHEN json_extract(native, '$.type') = 'result' THEN json_extract(native, '$.modelUsage') END AS model_usage,
      CASE WHEN json_extract(native, '$.type') = 'request/context' THEN json_extract(native, '$.data') END AS request_context,
      CASE WHEN json_extract(data, '$.nativeType') = 'context/budget' THEN json_extract(data, '$.contextBudget') END AS context_budget
    FROM events WHERE session_id = ? AND seq > ? AND seq <= ?
      AND (kind = 'usage' OR json_extract(native, '$.type') IN ('assistant', 'result', 'system', 'request/context', 'compaction/summary')
        OR json_extract(data, '$.nativeType') IN ('thread/compacted', 'thread/settings/updated', 'thread/tokenUsage/updated', 'provider-switch', 'context/budget'))
      AND json_extract(native, '$.parent_tool_use_id') IS NULL
      AND (? IS NULL OR json_extract(native, '$.session_id') IS NOT ?)
      AND (? IS NULL OR json_extract(native, '$.threadId') IS NULL OR json_extract(native, '$.threadId') = ?)
    ORDER BY seq`).iterate(session.id, boundary?.resetSeq ?? 0, session.lastSeq, previousNative ?? null,
      previousNative ?? null, session.agent === 'codex' ? session.nativeId ?? null : null, session.nativeId ?? null) as Iterable<ContextRow>;

  // A confirmed route change makes earlier samples unsuitable for this model.
  const change = db.prepare(`SELECT at, json_extract(patch, '$.contextResetSeq') AS reset_seq FROM feed WHERE session_id = ?
    AND (json_type(patch, '$.model') IS NOT NULL OR json_type(patch, '$.providerId') IS NOT NULL)
    ORDER BY feed_seq DESC LIMIT 1`).get(session.id) as { at: string; reset_seq: number | null } | undefined;
  let context: SessionContextUsage | undefined;
  let model: string | undefined;
  let capacities: RecordValue = {};
  let sawClaudeResult = false;
  let budget: SessionContextBudget | undefined;
  let codexTotal: number | undefined;
  const invalidate = (seq: number, keepCapacity: boolean) => {
    context = { observedSeq: seq, state: 'awaiting-usage', model,
      capacityKind: session.agent === 'codex' ? 'usable-budget' : 'model-window',
      ...(keepCapacity && context?.budget !== undefined ? { budget: context.budget } : {}),
      ...(keepCapacity && context?.capacityTokens !== undefined ? { capacityTokens: context.capacityTokens } : {}) };
  };
  for (const row of rows) {
    if (change !== undefined && (change.reset_seq === null ? row.at <= change.at : row.seq <= change.reset_seq)) continue;
    if (session.agent === 'codex' && row.context_budget !== null) {
      const observation = budgetObservation(row.context_budget);
      if (observation !== undefined && (model === observation.model || model === undefined && (session.model === undefined || session.model === observation.model))) {
        budget = observation;
        if (context?.capacityTokens === observation.usableBudgetTokens) context.budget = observation;
      }
      continue;
    }
    const compacted = row.marker === 'thread/compacted' || row.subtype === 'compact_boundary' || row.native_type === 'compaction/summary';
    if (compacted) { invalidate(row.seq, true); continue; }
    if (row.marker === 'provider-switch') { model = undefined; capacities = {}; sawClaudeResult = false; budget = undefined; codexTotal = undefined; invalidate(row.seq, false); continue; }
    if (row.model !== null && row.model !== model) {
      model = row.model;
      budget = undefined;
      capacities = {};
      sawClaudeResult = false;
      invalidate(row.seq, false);
    }
    if (session.agent === 'codex' && row.token_usage !== null) {
      const tokens = record(JSON.parse(row.token_usage)); const last = record(tokens['last']);
      const total = count(record(tokens['total'])['totalTokens']);
      if (total !== undefined && codexTotal !== undefined && total < codexTotal) continue;
      if (total !== undefined) codexTotal = total;
      const capacity = count(tokens['modelContextWindow']);
      const used = count(last['totalTokens']) ?? sum(last['inputTokens'], last['outputTokens']);
      context = { model, capacityKind: 'usable-budget', observedSeq: row.seq, state: used === undefined ? 'awaiting-usage' : 'sampled',
        ...(budget !== undefined && budget.usableBudgetTokens === capacity ? { budget } : {}),
        ...(used === undefined ? {} : { usedTokens: used }), ...(capacity === undefined || capacity === 0 ? {} : { capacityTokens: capacity }) };
    } else if (session.agent === 'claude-code') {
      if (row.native_type === 'result') {
        sawClaudeResult = true;
        capacities = row.model_usage === null ? {} : record(JSON.parse(row.model_usage));
      }
      if (row.native_type === 'assistant' && row.usage !== null) {
        const usage = record(JSON.parse(row.usage));
        const used = sum(usage['input_tokens'], usage['output_tokens'], usage['cache_read_input_tokens'], usage['cache_creation_input_tokens']);
        context = { model, capacityKind: 'model-window', observedSeq: row.seq, state: used === undefined ? 'awaiting-usage' : 'sampled',
          ...(used === undefined ? {} : { usedTokens: used }) };
      }
    } else if (session.agent === 'dsh') {
      if (row.request_context !== null) {
        const request = record(JSON.parse(row.request_context)); const capacity = count(request['contextWindow']);
        context ??= { model, capacityKind: 'model-window', observedSeq: row.seq, state: 'awaiting-usage' };
        if (capacity !== undefined && capacity > 0) context.capacityTokens = capacity;
        else delete context.capacityTokens;
      }
      if (row.kind === 'usage' && row.usage !== null) {
        const usage = record(JSON.parse(row.usage));
        const used = count(usage['totalTokens']) ?? sum(usage['inputTokens'], usage['outputTokens'], usage['cacheReadTokens'], usage['cacheWriteTokens']);
        context = { model, capacityKind: 'model-window', observedSeq: row.seq, state: used === undefined ? 'awaiting-usage' : 'sampled',
          ...(used === undefined ? {} : { usedTokens: used }),
          ...(context?.capacityTokens === undefined ? {} : { capacityTokens: context.capacityTokens }) };
      }
    }
  }
  if (session.agent === 'claude-code') {
    // Aggregate result counters never supply the main conversation's footprint.
    // The SDK's canonicalModel is explicit alias evidence; do not guess names.
    const capacity = claudeCapacity(capacities, model, sawClaudeResult);
    context ??= { model, capacityKind: 'model-window', observedSeq: boundary?.resetSeq ?? 0, state: 'awaiting-usage' };
    context.capacityStatus = capacity.status;
    if (capacity.tokens === undefined) delete context.capacityTokens;
    else context.capacityTokens = capacity.tokens;
  }
  return context;
}
