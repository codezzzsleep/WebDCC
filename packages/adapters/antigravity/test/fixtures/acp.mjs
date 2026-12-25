import { createInterface } from 'node:readline';
import process from 'node:process';
import console from 'node:console';
import { setTimeout } from 'node:timers';

if (process.argv.includes('--version')) { console.log('1.5.29'); process.exit(0); }
const mode = process.env['WDCC_TEST_ACP_MODE'];
const output = frame => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...frame }) + '\n');
const result = (id, value) => output({ id, result: value });
const nativeId = `native-${process.pid}`;
let current;
let sessionId = nativeId;
let permissionId;
const update = value => output({ method: 'session/update', params: { sessionId, update: value } });
const text = value => update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: value } });
const catalog = {
  modes: { currentModeId: 'default', availableModes: [{ id: 'default', name: 'Default' }, { id: 'plan', name: 'Plan' }] },
  models: { currentModelId: 'native-default', availableModels: [{ modelId: 'native-default', name: 'Native default' }, { modelId: 'native-other', name: 'Other' }] },
  configOptions: [{ id: 'thought_level', category: 'thought_level', options: [{ value: 'low', name: 'Low' }, { value: 'high', name: 'High' }] }],
};
createInterface({ input: process.stdin }).on('line', line => {
  const frame = JSON.parse(line);
  const params = frame.params ?? {};
  switch (frame.method) {
    case 'initialize': result(frame.id, { protocolVersion: 1, agentInfo: { name: 'controlled-acp', version: '1.5.29' }, ...(mode === 'no-api-key' ? { authMethods: [{ id: 'gemini-api-key', name: 'Gemini API key' }] } : {}), agentCapabilities: { loadSession: true, sessionCapabilities: { close: {}, list: {} }, ...(mode === 'media' ? { promptCapabilities: { image: true, audio: true, embeddedContext: true } } : {}) } }); break;
    case 'authenticate':
      if (mode === 'no-api-key') { output({ id: frame.id, error: { code: -32602, message: 'GEMINI_API_KEY is not set; pass an API key in _meta.apiKey or set the GEMINI_API_KEY environment variable.' } }); break; }
      result(frame.id, {}); break;
    case 'session/new':
      if (mode === 'no-auth') { output({ id: frame.id, error: { code: -32000, message: 'Authentication required' } }); break; }
      result(frame.id, { sessionId: nativeId, ...catalog }); break;
    case 'session/list':
      result(frame.id, {
        sessions: [
          { sessionId: 'original-native', cwd: params.cwd, title: 'Antigravity 历史记录', updatedAt: '2026-12-14T18:00:00Z' },
          { sessionId: 'other-workspace-session', cwd: '/tmp/other-workspace', title: '其他目录会话', updatedAt: '2026-12-14T18:10:00Z' },
        ],
      }); break;
    case 'session/load':
      sessionId = params.sessionId;
      update({ sessionUpdate: 'user_message_chunk', content: { type: 'text', text: 'earlier input' } });
      text('earlier response');
      result(frame.id, catalog); break;
    case 'session/set_model':
    case 'session/set_mode':
    case 'session/set_config_option':
    case 'session/close': result(frame.id, {}); break;
    case 'session/prompt':
      current = frame;
      if (mode === 'hold') break;
      if (mode === 'malformed') { process.stdout.write('not-json\n'); break; }
      if (mode === 'crash') { process.exit(2); }
      if (mode === 'permission') {
        permissionId = 900;
        output({ id: permissionId, method: 'session/request_permission', params: { sessionId, toolCall: { toolCallId: 'write-1', title: 'Write file' }, options: [{ optionId: 'allow_once', name: 'Allow once', kind: 'allow_once' }, { optionId: 'reject_once', name: 'Reject once', kind: 'reject_once' }] } });
        break;
      }
      if (mode === 'steps') {
        update({
          sessionUpdate: 'tool_call',
          toolCallId: 'tool-cmd',
          name: 'run_command',
          title: 'set -euo pipefail\ncd /root/WebDCC && pnpm --filter @webdcc/adapter-antigravity typecheck && pnpm --filter @webdcc/web typecheck && pnpm lint',
          kind: 'execute',
          status: 'completed',
          rawInput: { CommandLine: 'cd /root/WebDCC && pnpm lint' },
          rawOutput: 'ok',
        });
        update({
          sessionUpdate: 'tool_call_update',
          toolCallId: 'tool-steps',
          name: 'update_steps',
          title: 'Run update_steps',
          kind: 'other',
          status: 'completed',
          rawInput: {
            steps: [
              { title: 'Inspect codebase', status: 'done' },
              { title: 'Implement fix', status: 'in_progress' },
              { title: 'Verify live', status: 'pending' },
            ],
          },
        });
        text('Steps updated.');
        result(frame.id, { stopReason: 'end_turn' }); current = undefined;
        break;
      }
      update({ sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'thinking' } });
      text('Before tool.');
      update({ sessionUpdate: 'tool_call', toolCallId: 'tool-1', title: 'Read', kind: 'read', status: 'in_progress', rawInput: { path: 'sample.txt' } });
      update({ sessionUpdate: 'tool_call_update', toolCallId: 'tool-1', status: 'completed', rawOutput: 'contents' });
      update({ sessionUpdate: 'plan', entries: [{ content: 'Review', status: 'completed', priority: 'medium' }] });
      text(params.prompt.map(p => p.text).join(''));
      update({ sessionUpdate: 'future_update', value: 'keep me' });
      result(frame.id, { stopReason: 'end_turn' }); current = undefined;
      break;
    case 'session/cancel':
      setTimeout(() => { if (current) result(current.id, { stopReason: 'cancelled' }); current = undefined; }, 30);
      break;
    default:
      if (frame.id === permissionId && frame.result) { text(JSON.stringify(frame.result)); result(current.id, { stopReason: 'end_turn' }); current = undefined; }
      else if (frame.id !== undefined) output({ id: frame.id, error: { code: -32601, message: 'Unknown method' } });
  }
});
