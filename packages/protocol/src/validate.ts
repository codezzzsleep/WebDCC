/** 每种事件 kind 的数据校验（SPEC-M8 F2）：adapter 发送前、前端渲染前各校验一次 */
import type { EventData, EventKind } from './events.js';
import { isInputContent } from './input.js';
import { validNativeReasoningParts } from './codex-reasoning.js';
import { isClaudeStructuredOutput } from './claude-output.js';
import { isClaudeQueryConfiguration } from './claude-configuration.js';

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function oneOf(value: unknown, choices: readonly string[]): boolean {
  return typeof value === 'string' && choices.includes(value);
}

function arrayOf(value: unknown, valid: (item: unknown) => boolean): boolean {
  if (!Array.isArray(value)) return false;
  for (const item of value) if (!valid(item)) return false;
  return true;
}

const operationStatuses = ['running', 'completed', 'failed'];
const optionalString = (value: unknown) => value === undefined || typeof value === 'string';
const optionalBoolean = (value: unknown) => value === undefined || typeof value === 'boolean';
const nonNegative = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value) && value >= 0;
const count = (value: unknown) => nonNegative(value) && Number.isSafeInteger(value);

function isUsageData(value: unknown): boolean {
  return isRecord(value)
    && ['inputTokens', 'outputTokens', 'cacheReadInputTokens', 'cacheCreationInputTokens', 'reasoningOutputTokens']
      .every(key => value[key] === undefined || count(value[key]))
    && ['totalCostUsd', 'cacheHitRatio', 'contextRatio', 'tokensPerSecond', 'generationMs']
      .every(key => value[key] === undefined || nonNegative(value[key]))
    && (value['modelUsage'] === undefined || isRecord(value['modelUsage']))
    && (value['scope'] === undefined || oneOf(value['scope'], ['attempt', 'turn']));
}

function isFileChange(value: unknown): boolean {
  return isRecord(value) && typeof value['path'] === 'string' && value['path'] !== ''
    && oneOf(value['kind'], ['add', 'modify', 'delete']) && count(value['added']) && count(value['removed'])
    && ['previousPath', 'diffFileId', 'diff', 'note'].every(key => optionalString(value[key]));
}

function isOption(value: unknown): value is Record<string, unknown> {
  return isRecord(value) && typeof value['id'] === 'string' && value['id'] !== '' && typeof value['label'] === 'string';
}

function isDshQuestionIdentity(value: unknown): boolean {
  return isRecord(value) && ['nativeId', 'callId', 'itemId'].every(key => typeof value[key] === 'string' && value[key] !== '')
    && (value['clientId'] === undefined || typeof value['clientId'] === 'string')
    && typeof value['timed'] === 'boolean' && oneOf(value['phase'], ['open', 'continued']);
}

export function isValidEventData<K extends EventKind>(kind: K, data: unknown): data is EventData[K] {
  if (!isRecord(data)) return false;
  switch (kind) {
    case 'user.message':
      return typeof data['text'] === 'string' && (data['contentParts'] === undefined || isInputContent(data['contentParts'], data['text']))
        && (data['images'] === undefined || arrayOf(data['images'], image => typeof image === 'string'))
        && optionalString(data['clientCommandId'])
        && (data['intent'] === undefined || oneOf(data['intent'], ['send', 'queue', 'steer']));
    case 'assistant.message':
      return typeof data['text'] === 'string' && optionalBoolean(data['truncated']) && optionalBoolean(data['incomplete'])
        && optionalString(data['nativePhase'])
        && (data['phase'] === undefined || oneOf(data['phase'], ['interim', 'final']));
    case 'structured.output':
      return isClaudeStructuredOutput(data);
    case 'reasoning':
      return typeof data['text'] === 'string' && optionalBoolean(data['truncated']) && optionalBoolean(data['incomplete'])
        && optionalBoolean(data['summary']) && (data['nativeContent'] === undefined || validNativeReasoningParts(data['nativeContent']));
    case 'command':
      return typeof data['command'] === 'string' && oneOf(data['status'], operationStatuses)
        && (data['exitCode'] === undefined || Number.isSafeInteger(data['exitCode']));
    case 'file.read':
      return typeof data['path'] === 'string'
        && (data['status'] === undefined || oneOf(data['status'], operationStatuses))
        && (data['error'] === undefined || typeof data['error'] === 'string');
    case 'file.change':
    case 'turn.diff':
      return arrayOf(data['changes'], isFileChange)
        && ((kind === 'turn.diff' && data['status'] === undefined) || oneOf(data['status'], operationStatuses));
    case 'tool.call':
      return typeof data['name'] === 'string' && optionalBoolean(data['incomplete'])
        && oneOf(data['status'], ['running', 'completed', 'failed', 'stopped', 'paused', 'pending', 'unknown'])
        && (data['codexItemPhase'] === undefined || data['codexItemPhase'] === 'started' || data['codexItemPhase'] === 'completed');
    case 'plan':
      return optionalString(data['text']) && optionalBoolean(data['truncated']) && optionalBoolean(data['incomplete'])
        && arrayOf(data['items'], item => isRecord(item) && typeof item['text'] === 'string'
          && oneOf(item['status'], ['pending', 'in_progress', 'completed']));
    case 'goal':
      return typeof data['objective'] === 'string'
        && oneOf(data['status'], ['active', 'completed', 'paused', 'cleared', 'blocked', 'usageLimited', 'budgetLimited', 'unknown'])
        && (data['tokenBudget'] == null || count(data['tokenBudget']))
        && (data['tokensUsed'] === undefined || count(data['tokensUsed']))
        && (data['timeUsedSeconds'] === undefined || nonNegative(data['timeUsedSeconds']));
    case 'notice':
      return typeof data['text'] === 'string' && oneOf(data['level'], ['info', 'warning'])
        && (data['details'] === undefined || typeof data['details'] === 'string')
        && (data['contextReset'] === undefined || isRecord(data['contextReset'])
          && typeof data['contextReset']['id'] === 'string' && data['contextReset']['id'] !== ''
          && typeof data['contextReset']['uuid'] === 'string' && data['contextReset']['uuid'] !== '');
    case 'approval.request':
      return typeof data['approvalId'] === 'string' && typeof data['title'] === 'string' && optionalString(data['detail'])
        && arrayOf(data['options'], isOption)
        && (data['submission'] === undefined || oneOf(data['submission'], ['sent', 'uncertain', 'collected']));
    case 'approval.resolved':
      return typeof data['approvalId'] === 'string' && typeof data['optionId'] === 'string'
        && oneOf(data['by'], ['user', 'agent', 'system', 'other', 'unknown']);
    case 'question':
      return typeof data['questionId'] === 'string' && typeof data['prompt'] === 'string' && optionalBoolean(data['isBlocking'])
        && (data['options'] === undefined || arrayOf(data['options'], item => isOption(item) && optionalString(item['description'])))
        && (data['outcome'] === undefined || oneOf(data['outcome'], ['accept', 'decline', 'cancel']))
        && (data['status'] === undefined || oneOf(data['status'], ['pending', 'answered', 'skipped']))
        && (data['resolution'] === undefined || oneOf(data['resolution'], ['native-acknowledged', 'native-resolved', 'external', 'outcome-unknown']))
        && (data['submission'] === undefined || oneOf(data['submission'], ['sent', 'uncertain', 'collected', 'queued', 'failed']))
        && (data['dshQuestion'] === undefined || isDshQuestionIdentity(data['dshQuestion']));
    case 'turn.started':
      return true;
    case 'turn.completed':
      return oneOf(data['status'], ['completed', 'interrupted', 'failed']) && nonNegative(data['durationMs'])
        && (data['answerItemKeys'] === undefined || arrayOf(data['answerItemKeys'], key => typeof key === 'string'))
        && (data['usage'] === undefined || isUsageData(data['usage'])) && optionalString(data['reason']);
    case 'usage':
      return isUsageData(data);
    case 'error':
      return typeof data['message'] === 'string';
    case 'unknown':
      return typeof data['nativeType'] === 'string';
    case 'internal':
      return typeof data['nativeType'] === 'string' && (data['claudeConfiguration'] === undefined || isClaudeQueryConfiguration(data['claudeConfiguration']));
    default:
      return false;
  }
}
