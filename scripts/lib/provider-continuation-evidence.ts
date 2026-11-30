import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { brotliDecompressSync, gunzipSync, inflateSync } from 'node:zlib';
import type { ModelProxyRecord } from '../../packages/testing/model-proxy/src/index.js';

type Value = Record<string, unknown>;
export type Protocol = 'responses' | 'messages';
export interface ToolPair { callId: string; itemId?: string; kind: string; name: string; input: unknown; output: unknown; }
export const sha256 = (value: string | Buffer): string => createHash('sha256').update(value).digest('hex');
export function object(value: unknown): Value {
  assert(value !== null && typeof value === 'object' && !Array.isArray(value), 'Expected evidence object');
  return value as Value;
}
export function array(value: unknown): unknown[] { assert(Array.isArray(value), 'Expected evidence array'); return value; }
function string(value: unknown): string { assert.equal(typeof value, 'string', 'Expected evidence string'); return value as string; }

/** Reads captured bytes only. A cancelled recording can still contain a native completion;
 * callers must inspect both transport outcome and native stage, never rewrite either. */
export function decodeCapture(record: ModelProxyRecord): { body: Value; response: string } {
  assert.equal(record.coverage?.truncated, false, 'Incomplete diagnostic capture');
  const request = Buffer.from(record.request.body, 'base64');
  assert.equal(sha256(request), record.request.sha256, 'Request digest mismatch');
  const chunks = record.response.chunks.map(chunk => {
    const bytes = Buffer.from(chunk.data, 'base64');
    assert.equal(sha256(bytes), chunk.sha256, 'Response chunk digest mismatch');
    return bytes;
  });
  let response: Buffer = Buffer.concat(chunks);
  const encoding = record.response.headers['content-encoding'];
  if (encoding === 'gzip') response = gunzipSync(response);
  else if (encoding === 'br') response = brotliDecompressSync(response);
  else if (encoding === 'deflate') response = inflateSync(response);
  else assert(encoding === undefined || encoding === 'identity', 'Unknown response encoding');
  return { body: object(JSON.parse(request.toString())), response: response.toString() };
}

/** Only complete call/result pairs qualify as preserved tool evidence. */
export function toolPairs(body: Value, protocol: Protocol): ToolPair[] {
  const calls = new Map<string, Omit<ToolPair, 'output'>>(), results = new Map<string, { kind: string; output: unknown }>();
  const add = (map: Map<string, unknown>, id: string, value: unknown): void => {
    assert(!map.has(id), 'Ambiguous duplicate tool identity'); map.set(id, value);
  };
  if (protocol === 'responses') {
    for (const raw of array(body['input'])) {
      const item = object(raw);
      if (item['type'] === 'function_call' || item['type'] === 'custom_tool_call') {
        const id = string(item['call_id']);
        add(calls, id, { callId: id, ...(item['id'] === undefined ? {} : { itemId: string(item['id']) }),
          kind: string(item['type']), name: string(item['name']),
          input: item['type'] === 'custom_tool_call' ? item['input'] : JSON.parse(string(item['arguments'])) });
      } else if (item['type'] === 'function_call_output' || item['type'] === 'custom_tool_call_output') {
        add(results, string(item['call_id']), { kind: item['type'], output: item['output'] });
      }
    }
  } else {
    for (const raw of array(body['messages'])) {
      const message = object(raw);
      if (!Array.isArray(message['content'])) continue;
      for (const value of message['content']) {
        const block = object(value);
        if (block['type'] === 'tool_use') {
          const id = string(block['id']);
          add(calls, id, { callId: id, kind: 'tool_use', name: string(block['name']), input: block['input'] });
        } else if (block['type'] === 'tool_result') add(results, string(block['tool_use_id']), { kind: 'tool_result', output: block['content'] });
      }
    }
  }
  return [...results].map(([id, result]) => {
    const call = calls.get(id); assert(call, 'Tool result has no matching call');
    assert.equal(result.kind, call.kind === 'tool_use' ? 'tool_result' : `${call.kind}_output`, 'Call/result protocol mismatch');
    return { ...call, output: result.output };
  });
}

/** Matches the observed pi-ai 1.3.0 custom Responses route transformation.
 * This is a verification rule, never an outgoing native history rewrite. */
export function dshCustomRouteId(compoundId: string): string {
  return compoundId.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 64).replace(/_+$/, '');
}
export function verifyToolContinuity(source: Value, target: Value, protocol: Protocol,
  mapping?: { kind: 'dsh-pi-ai-1.3-custom-route'; nativeCompoundId: string }): { outputSha256: string; callIdChanged: boolean }[] {
  const originals = toolPairs(source, protocol), continued = toolPairs(target, protocol);
  assert(originals.length > 0, 'No source tool results');
  return originals.map(original => {
    let expectedId = original.callId;
    if (mapping !== undefined) {
      assert.equal(protocol, 'responses');
      assert.equal(mapping.nativeCompoundId, `${original.callId}|${original.itemId}`, 'Unbound native compound ID');
      expectedId = dshCustomRouteId(mapping.nativeCompoundId);
    }
    const match = continued.find(pair => pair.callId === expectedId);
    assert(match, 'Missing or incorrectly mapped preserved tool pair');
    assert.equal(match.kind, original.kind, 'Tool protocol changed');
    assert.equal(match.name, original.name, 'Tool name changed');
    assert.deepEqual(match.input, original.input, 'Tool input changed');
    assert.deepEqual(match.output, original.output, 'Tool output changed');
    return { outputSha256: sha256(JSON.stringify(original.output)), callIdChanged: match.callId !== original.callId };
  });
}

export function requireCompletedStage(report: Value, name: string): Value {
  const stages = array(report['stages']).map(object).filter(stage => stage['stage'] === name);
  assert.equal(stages.length, 1, 'Missing or ambiguous native stage');
  const stage = stages[0]!; assert.equal(stage['status'], 'completed', 'Native stage did not complete');
  return stage;
}
