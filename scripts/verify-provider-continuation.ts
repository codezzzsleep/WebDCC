/** Offline verification of the November 2026 isolated native diagnostics.
 * No provider access, credentials, history mutation or model calls.
 * Usage: pnpm exec tsx scripts/verify-provider-continuation.ts PRIVATE_EVIDENCE_ROOT
 * Stdout contains only conclusions and evidence digests, never captured bodies.
 */
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import type { ModelProxyRecord } from '../packages/testing/model-proxy/src/index.js';
import { array, decodeCapture, object, requireCompletedStage, sha256, verifyToolContinuity } from './lib/provider-continuation-evidence.js';

type Value = Record<string, unknown>;
const root = process.argv[2];
assert(root, 'Provide the private diagnostic evidence directory');
const manifests: { name: string; sha256: string }[] = [];
function bytes(job: string, name: string): Buffer {
  const data = readFileSync(join(resolve(root!), job, name));
  manifests.push({ name: `${job}/${name}`, sha256: sha256(data) }); return data;
}
function load(job: string): { report: Value; requests: { receipt: Value; record: ModelProxyRecord; body: Value }[] } {
  const report = object(JSON.parse(bytes(job, 'report.json').toString()));
  assert(typeof report['finishedAt'] === 'string', 'Job is still running');
  const records = new Map<string, ModelProxyRecord>();
  for (const name of readdirSync(join(resolve(root!), job)).filter(name => /^(provider-|route_.*-model-).*redacted\.jsonl$/.test(name))) {
    for (const line of bytes(job, name).toString().split('\n').filter(Boolean)) {
      const record = JSON.parse(line) as ModelProxyRecord;
      assert(record.requestId && !records.has(record.requestId), 'Missing or duplicate proxy identity');
      records.set(record.requestId, record);
    }
  }
  const captures = array(report['captures']).map(object), receipts = array(report['requests'] ?? report['admissions']).map(object);
  assert.equal(captures.length, records.size, 'Unaccounted captured request');
  assert.equal(captures.length, receipts.length, 'Forwarded request ledger is incomplete');
  // These diagnostics admit sequential native turns. Preserve provider-local request order;
  // do not infer a stage from the model answer or from a successful final report flag.
  const queues = new Map<string, ModelProxyRecord[]>();
  for (const capture of captures) {
    const record = records.get(String(capture['requestId'])); assert(record, 'Missing capture bytes');
    assert.equal(record.response.upstreamStatus ?? null, capture['httpStatus'] ?? capture['upstreamStatus'] ?? null);
    const provider = String(capture['provider']), queue = queues.get(provider) ?? [];
    queue.push(record); queues.set(provider, queue);
  }
  const requests = receipts.map(receipt => {
    const record = queues.get(String(receipt['provider']))?.shift(); assert(record, 'Missing provider request');
    const { body } = decodeCapture(record);
    if (receipt['model'] !== undefined) assert.equal(body['model'], receipt['model'], 'Model admission mismatch');
    assert.equal(record.response.upstreamStatus ?? null, receipt['httpStatus'] ?? null, 'Response admission mismatch');
    return { receipt, record, body };
  });
  return { report, requests };
}
function atStage(job: ReturnType<typeof load>, stage: string): ReturnType<typeof load>['requests'] {
  const requests = job.requests.filter(request => request.receipt['stage'] === stage);
  assert(requests.length > 0, 'No recorded inference for native stage'); return requests;
}
function received(request: ReturnType<typeof load>['requests'][number]): Value {
  assert.equal(request.record.response.upstreamStatus, 200, 'Provider did not accept request');
  assert.equal(request.record.outcome, 'completed', 'Response transport did not complete');
  return request.body;
}
function mappedStage(job: string, name: string, stage: Value, nativeId: unknown, agent: 'dsh' | 'claude'): void {
  const events = bytes(job, 'native-projected-redacted.jsonl').toString().split('\n').filter(Boolean).map(line => object(JSON.parse(line)))
    .filter(row => row['stage'] === name).map(row => object(row['event']));
  const ends = events.filter(event => event['type'] === 'turn.end'); assert.equal(ends.length, 1, 'Missing native completion witness');
  const end = ends[0]!; assert.equal(end['status'], 'completed');
  const native = object(end['native']);
  if (agent === 'claude') assert.equal(native['session_id'], nativeId);
  else {
    assert.equal(end['nativeTurnId'], stage['nativeTurnId']);
    assert(String(end['nativeTurnId']).startsWith(`${String(nativeId)}:`));
    assert.equal(object(object(native['data'])['reason'])['kind'], 'completed');
  }
  const reads = events.filter(event => event['type'] === 'item.complete' && event['kind'] === 'file.read');
  assert.equal(reads.length, array(stage['fileReads']).length, 'File execution evidence mismatch');
  for (const raw of array(stage['fileReads'])) {
    const read = object(raw), event = reads.find(item => item['itemKey'] === read['itemKey']); assert(event);
    assert.equal(object(event['data'])['path'], read['path']); assert.equal(object(event['data'])['status'], read['status']);
  }
}

const codexSource = load('live-codex-62-encrypted-4'), codexFork = load('live-codex-62-continuation-6');
requireCompletedStage(codexSource.report, 'A-create-with-tool');
const codexEnd = requireCompletedStage(codexFork.report, 'B-fork-continue');
assert.equal(codexSource.report['nativeVersion'], 'codex-cli 0.172.0');
assert.equal(codexFork.report['nativeVersion'], codexSource.report['nativeVersion']);
const sourceThread = object(codexSource.report['source'])['threadId'], fork = object(codexFork.report['fork']);
assert.equal(object(codexFork.report['source'])['threadId'], sourceThread);
assert.notEqual(fork['threadId'], sourceThread, 'Fork must retain its distinct native identity');
assert.equal(codexEnd['threadId'], fork['threadId']);
assert.equal(codexFork.report['sourceUnchangedAfterFork'], true);
const codexFrames = bytes('live-codex-62-continuation-6', 'native-redacted.jsonl').toString().split('\n').filter(Boolean).map(line => object(JSON.parse(line)));
const forkRequest = codexFrames.find(row => row['direction'] === 'out' && object(row['frame'])['method'] === 'thread/fork'); assert(forkRequest);
const forkFrame = object(forkRequest['frame']), forkParams = object(forkFrame['params']);
assert.equal(forkParams['threadId'], sourceThread); assert.equal(forkParams['modelProvider'], fork['provider']);
const forkResponse = codexFrames.find(row => row['direction'] === 'in' && object(row['frame'])['id'] === forkFrame['id']); assert(forkResponse);
assert.equal(object(object(object(forkResponse['frame'])['result'])['thread'])['id'], fork['threadId']);
assert(codexFrames.some(row => {
  const frame = object(row['frame']);
  if (row['direction'] !== 'in' || frame['method'] !== 'turn/completed') return false;
  const params = object(frame['params']), turn = object(params['turn']);
  return params['threadId'] === fork['threadId'] && turn['id'] === codexEnd['turnId'] && turn['status'] === 'completed';
}), 'Missing native completion witness');
const sourceRaw = bytes('live-codex-62-encrypted-4', 'source-original-rollout.jsonl');
assert.equal(sha256(sourceRaw), codexSource.report['sourceOriginalSha256']);
assert.equal(sha256(sourceRaw), codexFork.report['sourceOriginalSha256']);
const encryptedCount = sourceRaw.toString().split('\n').filter(Boolean).map(line => object(JSON.parse(line)))
  .filter(row => typeof object(row['payload'])['encrypted_content'] === 'string').length;
assert.equal(encryptedCount, 0, 'Crypto evidence changed; review it separately');
const codexBefore = received(atStage(codexSource, 'A-create-with-tool').at(-1)!), codexAfter = received(atStage(codexFork, 'B-fork-continue')[0]!);
assert.notEqual(codexBefore['model'], codexAfter['model']);
const codexTools = verifyToolContinuity(codexBefore, codexAfter, 'responses');
assert(!array(codexEnd['items']).map(object).some(item => item['type'] === 'commandExecution'), 'Continuation re-executed a command');

const dsh = load('live-dsh-recovery-2');
const dshRead = requireCompletedStage(dsh.report, 'B-read-after-failure'), dshEnd = requireCompletedStage(dsh.report, 'C-continue');
assert.equal(object(dsh.report['nativeHost'])['version'], '0.2.2-rc.1');
const dshSourceId = dsh.report['sourceNativeId'];
assert.equal(object(dsh.report['secondSelection'])['nativeId'], dshSourceId);
assert.equal(object(dsh.report['thirdSelection'])['nativeId'], dshSourceId);
mappedStage('live-dsh-recovery-2', 'B-read-after-failure', dshRead, dshSourceId, 'dsh');
mappedStage('live-dsh-recovery-2', 'C-continue', dshEnd, dshSourceId, 'dsh');
assert.equal(array(dshEnd['fileReads']).length, 0);
const dshReadItems = array(dshRead['fileReads']).map(object); assert.equal(dshReadItems.length, 1);
const dshItem = dshReadItems[0]!; assert.equal(dshItem['status'], 'completed');
const dshItemKey = String(dshItem['itemKey']); assert(dshItemKey.startsWith('tool-'));
const dshBefore = received(atStage(dsh, 'B-read-after-failure').at(-1)!), dshAfter = received(atStage(dsh, 'C-continue')[0]!);
assert.notEqual(dshBefore['model'], dshAfter['model']);
const dshTools = verifyToolContinuity(dshBefore, dshAfter, 'responses', { kind: 'dsh-pi-ai-1.3-custom-route', nativeCompoundId: dshItemKey.slice(5) });

const claude = load('live-claude-continuation-3');
const claudeRead = requireCompletedStage(claude.report, 'B-explicit-file-task'), claudeEnd = requireCompletedStage(claude.report, 'C-model-continue');
assert.equal(object(claude.report['nativeProbe'])['version'], '0.3.322');
const claudeIds = object(claude.report['nativeIds']);
assert.equal(claudeIds['B-explicit-file-task'], claude.report['sourceNativeId']);
assert.equal(claudeIds['C-model-continue'], claude.report['sourceNativeId']);
mappedStage('live-claude-continuation-3', 'B-explicit-file-task', claudeRead, claude.report['sourceNativeId'], 'claude');
mappedStage('live-claude-continuation-3', 'C-model-continue', claudeEnd, claude.report['sourceNativeId'], 'claude');
assert(array(claudeRead['fileReads']).map(object).some(read => read['status'] === 'completed'));
assert.equal(array(claudeEnd['fileReads']).length, 0);
const claudeBefore = received(atStage(claude, 'B-explicit-file-task').at(-1)!), claudeAfter = received(atStage(claude, 'C-model-continue')[0]!);
assert.notEqual(claudeBefore['model'], claudeAfter['model']);
const claudeTools = verifyToolContinuity(claudeBefore, claudeAfter, 'messages');
const failedA = atStage(claude, 'A-provider-continue');
assert(failedA.every(request => request.record.response.upstreamStatus === null && request.record.coverage?.responseBytes === 0));
assert(!array(claude.report['stages']).map(object).some(stage => stage['stage'] === 'A-provider-continue' && stage['status'] === 'completed'));

console.log(JSON.stringify({ scope: 'Offline verification of captured live native diagnostics; no current provider or deployment claim',
  codex: { nativeVersion: codexSource.report['nativeVersion'], providerAndModelFork: 'verified', nativeThreadChanged: true,
    sourceRawUnchangedAtFork: true, tools: codexTools, crypto: 'NOT_TRIGGERED' },
  dsh: { nativeVersion: '0.2.2-rc.1', sameSessionModelChange: 'verified', tools: dshTools,
    failedProviderRecovery: 'completed-on-B-after-A-401', completedToolHistoryAcrossProviders: 'NOT_TRIGGERED',
    originalDriverFailure: 'retained; whole-object equality rejected native call ID normalization' },
  claude: { sdkVersion: '0.3.322', cliVersion: '2.1.322', sameSessionModelChange: 'verified', tools: claudeTools,
    completedToolHistoryAcrossProviders: 'INCOMPLETE; A timed out with zero response bytes', originalFailure: 'retained' },
  evidence: manifests.sort((a, b) => a.name.localeCompare(b.name)),
}, null, 2));
