import { expect, it } from 'vitest';
import { decodeCapture, dshCustomRouteId, requireCompletedStage, sha256, verifyToolContinuity } from './provider-continuation-evidence.js';
import type { ModelProxyRecord } from '../../packages/testing/model-proxy/src/index.js';

const call = { type: 'function_call', call_id: 'call-original', id: 'fc_original', name: 'read', arguments: '{"path":"proof.txt"}' };
const result = { type: 'function_call_output', call_id: call.call_id, output: 'unique real tool output' };
const source = { input: [call, result] };
it('requires the original tool arguments and result, even when the assistant answer is correct', () => {
  expect(verifyToolContinuity(source, structuredClone(source), 'responses')).toHaveLength(1);
  for (const changed of [{ ...result, output: 'same answer but altered tool evidence' }, { ...call, arguments: '{"path":"other.txt"}' }]) {
    const input = changed.type === 'function_call_output' ? [call, changed] : [changed, result];
    expect(() => verifyToolContinuity(source, { input }, 'responses')).toThrow();
  }
  expect(() => verifyToolContinuity(source, { input: [] }, 'responses')).toThrow();
  expect(() => verifyToolContinuity({ input: [] }, source, 'responses')).toThrow('No source');
});
it('accepts only the native-witnessed custom route ID mapping with paired call and output', () => {
  const nativeCompoundId = `${call.call_id}|${call.id}`, id = dshCustomRouteId(nativeCompoundId);
  const target = { input: [{ ...call, id: undefined, call_id: id }, { ...result, call_id: id }] };
  expect(() => verifyToolContinuity(source, target, 'responses')).toThrow();
  const mapping = { kind: 'dsh-pi-ai-1.3-custom-route' as const, nativeCompoundId };
  expect(verifyToolContinuity(source, target, 'responses', mapping)[0]?.callIdChanged).toBe(true);
  expect(() => verifyToolContinuity(source, target, 'responses', { ...mapping, nativeCompoundId: 'unrelated' })).toThrow('Unbound');
  expect(() => verifyToolContinuity(source, { input: [target.input[0], result] }, 'responses', mapping)).toThrow('matching call');
});
it('rejects duplicate identities instead of choosing a convenient tool result', () => {
  expect(() => verifyToolContinuity(source, { input: [call, result, result] }, 'responses')).toThrow('duplicate');
});
it('preserves Codex custom tool inputs and outputs as exact text', () => {
  const body = { input: [{ type: 'custom_tool_call', call_id: 'command', name: 'exec', input: 'cat proof.txt' },
    { type: 'custom_tool_call_output', call_id: 'command', output: 'native output' }] };
  expect(verifyToolContinuity(body, structuredClone(body), 'responses')).toHaveLength(1);
  const changed = structuredClone(body); changed.input[0]!.input = 'cat other.txt';
  expect(() => verifyToolContinuity(body, changed, 'responses')).toThrow('input changed');
  const wrongProtocol = structuredClone(body); wrongProtocol.input[1]!.type = 'function_call_output';
  expect(() => verifyToolContinuity(body, wrongProtocol, 'responses')).toThrow('protocol mismatch');
});
it('checks Claude tool pairs without applying the DSH identity rule', () => {
  const body = { messages: [{ role: 'assistant', content: [{ type: 'tool_use', id: 'tool-original', name: 'Read', input: { file_path: 'proof.txt' } }] },
    { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tool-original', content: [{ type: 'text', text: 'original output' }] }] }] };
  expect(verifyToolContinuity(body, structuredClone(body), 'messages')).toHaveLength(1);
  const changed = structuredClone(body), block = changed.messages[1]!.content[0]!;
  if (!('content' in block)) throw new Error('Expected result fixture');
  block.content = [{ type: 'text', text: 'corrupted' }];
  expect(() => verifyToolContinuity(body, changed, 'messages')).toThrow('output changed');
});
it('checks capture digests and refuses missing coverage, truncation and damaged response chunks', () => {
  const bytes = Buffer.from(JSON.stringify(source)), reply = Buffer.from('data: {"type":"response.completed"}\n\n');
  const record: ModelProxyRecord = { i: 1, t: 0, request: { method: 'POST', path: '/v1/responses', headers: {}, body: bytes.toString('base64'), sha256: sha256(bytes) },
    response: { status: 200, headers: {}, chunks: [{ t: 1, data: reply.toString('base64'), sha256: sha256(reply) }] },
    coverage: { truncated: false, requestBytes: bytes.length, responseBytes: reply.length, responseChunks: 1, digestScope: 'redacted' } };
  expect(decodeCapture(record).body).toEqual(source);
  expect(() => decodeCapture({ ...record, coverage: undefined })).toThrow('Incomplete');
  expect(() => decodeCapture({ ...record, coverage: { ...record.coverage!, truncated: true } })).toThrow('Incomplete');
  expect(() => decodeCapture({ ...record, request: { ...record.request, sha256: 'incorrect' } })).toThrow('Request digest');
  expect(() => decodeCapture({ ...record, response: { ...record.response, chunks: [{ ...record.response.chunks[0]!, sha256: 'incorrect' }] } })).toThrow('chunk digest');
});
it('never converts admitted, failed or ambiguous native stages into completed evidence', () => {
  expect(requireCompletedStage({ stages: [{ stage: 'B', status: 'completed' }] }, 'B')['stage']).toBe('B');
  for (const stages of [[], [{ stage: 'B', status: 'admitted' }], [{ stage: 'B', status: 'failed' }], [{ stage: 'B', status: 'completed' }, { stage: 'B', status: 'completed' }]]) {
    expect(() => requireCompletedStage({ stages }, 'B')).toThrow();
  }
});
