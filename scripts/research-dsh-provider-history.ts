/** Controlled converter probe only: no Host, credentials or inference.
 * Pass the installed native @earendil-works/pi-ai package directory.
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { array, object, sha256 } from './lib/provider-continuation-evidence.js';

const packageDirectory = process.argv[2];
assert(packageDirectory, 'Provide the installed native pi-ai package directory');
const directory = resolve(packageDirectory), entry = join(directory, 'dist/api/openai-responses-shared.js');
const packageMetadata = object(JSON.parse(readFileSync(join(directory, 'package.json'), 'utf8')));
assert.equal(packageMetadata['name'], '@earendil-works/pi-ai');
assert.equal(packageMetadata['version'], '1.3.0', 'Review a different native converter version separately');
const module = await import(pathToFileURL(entry).href) as { convertResponsesMessages: (model: unknown, context: unknown, providers: Set<string>) => unknown };
const compound = 'call_fixture|fc_fixture';
const context = { messages: [
  { role: 'assistant', provider: 'native-route-b', api: 'openai-responses', model: 'gpt-6.2-astra', stopReason: 'toolUse', timestamp: 0,
    content: [{ type: 'thinking', thinking: '', redacted: true, thinkingSignature: JSON.stringify({ type: 'reasoning', id: 'rs_fixture', summary: [], encrypted_content: 'CONTROLLED_NOT_REAL_CIPHERTEXT' }) },
      { type: 'toolCall', id: compound, name: 'read', arguments: { file_path: 'fixture.txt' } }] },
  { role: 'toolResult', toolCallId: compound, toolName: 'read', timestamp: 1, isError: false, content: [{ type: 'text', text: 'CONTROLLED_TOOL_RESULT' }] },
] };
const model = { provider: 'native-route-b', api: 'openai-responses', id: 'gpt-6.2-astra', input: ['text'] };
const cases = [];
for (const [name, overrides] of [['same-model', {}], ['different-model', { id: 'gpt-6.2-sol' }], ['different-provider', { provider: 'native-route-c' }]] as const) {
  const input = structuredClone(context), before = JSON.stringify(input);
  const output = array(module.convertResponsesMessages({ ...model, ...overrides }, input, new Set(['openai', 'openai-codex', 'opencode']))).map(object);
  assert.equal(JSON.stringify(input), before, 'Native converter modified the source history');
  const reasoning = output.filter(item => item['type'] === 'reasoning');
  const call = output.find(item => item['type'] === 'function_call'), result = output.find(item => item['type'] === 'function_call_output');
  assert(call && result); assert.equal(call['call_id'], result['call_id']); assert.equal(result['output'], 'CONTROLLED_TOOL_RESULT');
  assert.equal(reasoning.length, name === 'same-model' ? 1 : 0);
  assert.equal(call['call_id'], name === 'same-model' ? 'call_fixture' : 'call_fixture_fc_fixture');
  cases.push({ name, reasoningItems: reasoning.length, callId: call['call_id'], outputSha256: sha256(String(result['output'])), inputUnchanged: true });
}
console.log(JSON.stringify({ scope: 'CONTROLLED fixture through installed unchanged native converter; artificial signature does not prove real ciphertext compatibility',
  nativePackage: packageMetadata['version'], moduleSha256: sha256(readFileSync(entry)),
  transformSha256: sha256(readFileSync(join(directory, 'dist/api/transform-messages.js'))), cases,
}, null, 2));
