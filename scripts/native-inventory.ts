import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import { readFile, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import ts from 'typescript';
import { SUPPORTED_CODEX_VERSIONS } from '../packages/adapters/codex/src/versions.js';
import { SUPPORTED_DSH_VERSIONS } from '../packages/adapters/dsh/src/runtime.js';

const require = createRequire(import.meta.url);
const codexPath = 'packages/adapters/codex/src/json-schema/codex_app_server_protocol.schemas.json';
const codexQuestionPath = 'packages/adapters/codex/src/schema-experimental/question-modes.schemas.json';
const codexCompatibilityPath = 'packages/adapters/codex/src/json-schema/compatibility-0.169.0.schemas.json';
const codexCompatibility172Path = 'packages/adapters/codex/src/json-schema/compatibility-0.172.0.schemas.json';
const codexCompatibility173Path = 'packages/adapters/codex/src/json-schema/compatibility-0.173.0.schemas.json';
const codexCompatibility177Path = 'packages/adapters/codex/src/json-schema/compatibility-0.177.0.schemas.json';
const dshPath = 'fixtures/dsh/host-api-catalog.json';
const dshCompatibilityPaths = ['fixtures/dsh/compatibility-0.2.2-rc.5.catalog.json', 'fixtures/dsh/compatibility-0.2.3-alpha.2.catalog.json'];
const sdkPath = join(dirname(require.resolve('@anthropic-ai/claude-agent-sdk')), 'sdk.d.ts');
const [codexText, dshText, sdkText, codexQuestionText] = await Promise.all([readFile(codexPath, 'utf8'), readFile(dshPath, 'utf8'), readFile(sdkPath, 'utf8'), readFile(codexQuestionPath, 'utf8')]);
const codexCompatibilityText = await readFile(codexCompatibilityPath, 'utf8');
const codexCompatibility172Text = await readFile(codexCompatibility172Path, 'utf8');
const codexCompatibility173Text = await readFile(codexCompatibility173Path, 'utf8');
const codexCompatibility177Text = await readFile(codexCompatibility177Path, 'utf8');
const dshCompatibilitySources = await Promise.all(dshCompatibilityPaths.map(async path => {
  const text = await readFile(path, 'utf8');
  const catalog = JSON.parse(text) as { nativeVersion: string };
  return { nativeVersion: catalog.nativeVersion, path, sha256: createHash('sha256').update(text).digest('hex') };
}));
type Entry = { agent: string; method: string; role: 'action' | 'observation' | 'internal'; capabilityId: string; reason?: string };
const entries: Entry[] = [];
const hash = (text: string): string => createHash('sha256').update(text).digest('hex');
const codex = JSON.parse(codexText) as { definitions: Record<string, { oneOf?: { properties: { method: { enum: string[] } } }[] }> };
for (const [name, role] of [['ClientRequest', 'action'], ['ServerRequest', 'action'], ['ServerNotification', 'observation']] as const) {
  for (const branch of codex.definitions[name]?.oneOf ?? []) {
    const method = branch.properties.method.enum[0];
    if (method === undefined) throw new Error(`Missing method in ${name}`);
    const internal = ['initialize', 'attestation/generate', 'account/chatgptAuthTokens/refresh'].includes(method);
    entries.push({ agent: 'codex', method, role: internal ? 'internal' : role, capabilityId: `codex.${method.split('/')[0]}`, ...(internal ? { reason: 'Transport or managed authentication helper; no separate user action.' } : {}) });
  }
}
const dsh = JSON.parse(dshText) as { endpoints: Record<string, { description?: string }> };
entries.push({ agent: 'codex', method: 'collaborationMode/list', role: 'observation', capabilityId: 'codex.collaborationMode', reason: 'Pinned --experimental export; capability negotiation enables the API, not native feature flags.' });
for (const method of Object.keys(dsh.endpoints)) entries.push({ agent: 'dsh', method, role: 'action', capabilityId: `dsh.${method.split('/')[0]}` });
const sdk = ts.createSourceFile(sdkPath, sdkText, ts.ScriptTarget.Latest, true);
for (const statement of sdk.statements) {
  const members = ts.isInterfaceDeclaration(statement) ? statement.members : ts.isTypeAliasDeclaration(statement) && ts.isTypeLiteralNode(statement.type) ? statement.type.members : undefined;
  if (members !== undefined && (ts.isInterfaceDeclaration(statement) || ts.isTypeAliasDeclaration(statement)) && ['Query', 'Options'].includes(statement.name.text)) {
    for (const member of members) {
      if (member.name === undefined || !ts.isIdentifier(member.name)) continue;
      const method = `${statement.name.text}.${member.name.text}`;
      entries.push({ agent: 'claude-code', method, role: 'action', capabilityId: `claude-code.${statement.name.text === 'Options' ? 'configuration' : member.name.text}` });
    }
  } else if (ts.isFunctionDeclaration(statement) && statement.name !== undefined && statement.modifiers?.some(modifier => modifier.kind === ts.SyntaxKind.ExportKeyword)) {
    const method = statement.name.text;
    entries.push({ agent: 'claude-code', method, role: 'action', capabilityId: `claude-code.${method}` });
  }
}
for (const agent of ['codex', 'claude-code']) entries.push({ agent, method: 'native-cli-surface', role: 'action', capabilityId: `${agent}.native-cli` });
entries.push({ agent: 'dsh', method: 'native-web-surface', role: 'action', capabilityId: 'dsh.native-web' });
const antigravityPath = 'fixtures/antigravity/acp-catalog.json';
const antigravityText = await readFile(antigravityPath, 'utf8');
const antigravity = JSON.parse(antigravityText) as { nativeVersion: string; methods: Record<string, Entry['role']> };
for (const [method, role] of Object.entries(antigravity.methods)) entries.push({ agent: 'antigravity', method, role, capabilityId: `antigravity.${method === 'session/request_permission' ? 'permissions' : method === 'session/update' ? 'updates' : 'session'}`, ...(role === 'internal' ? { reason: 'ACP protocol negotiation; no separate user action.' } : {}) });
const inventory = {
  formatVersion: 1,
  baseline: { antigravity: antigravity.nativeVersion, codex: '0.167.0', 'claude-code': '0.3.335', claudeCli: '2.1.335', dsh: '0.2.2-rc.1', os: 'linux' },
  compatibleVersions: { antigravity: [antigravity.nativeVersion], codex: SUPPORTED_CODEX_VERSIONS, dsh: SUPPORTED_DSH_VERSIONS },
  sources: { antigravity: { path: antigravityPath, sha256: hash(antigravityText) }, codex: { path: codexPath, sha256: hash(codexText) }, codexCompatibility: { nativeVersion: '0.169.0', path: codexCompatibilityPath, sha256: hash(codexCompatibilityText) }, codexCompatibility172: { nativeVersion: '0.172.0', path: codexCompatibility172Path, sha256: hash(codexCompatibility172Text) }, codexCompatibility173: { nativeVersion: '0.173.0', path: codexCompatibility173Path, sha256: hash(codexCompatibility173Text) }, codexCompatibility177: { nativeVersion: '0.177.0', path: codexCompatibility177Path, sha256: hash(codexCompatibility177Text) }, codexQuestionModes: { path: codexQuestionPath, sha256: hash(codexQuestionText) }, dsh: { path: dshPath, sha256: hash(dshText) }, dshCompatibility: dshCompatibilitySources, claude: { path: '@anthropic-ai/claude-agent-sdk/sdk.d.ts', sha256: hash(sdkText) } },
  entries: entries.sort((a, b) => `${a.agent}:${a.method}`.localeCompare(`${b.agent}:${b.method}`)),
};
const output = JSON.stringify(inventory, null, 2) + '\n';
if (process.argv.includes('--check')) {
  if (await readFile('packages/server/src/native-inventory.json', 'utf8') !== output) throw new Error('Native inventory or schema fingerprint changed; perform an explicit compatibility review.');
} else await writeFile('packages/server/src/native-inventory.json', output);
process.stdout.write(`Frozen native inventory: ${entries.length} entries\n`);
