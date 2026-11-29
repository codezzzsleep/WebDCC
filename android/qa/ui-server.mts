import { mkdir, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { existsSync, readFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { ScenarioAdapter } from './scenario-adapter.mts';
import { ProviderRegistry } from '../../packages/server/src/providers.ts';
import { start } from '../../packages/server/src/main.ts';
const root = resolve(process.argv[2]);
const port = Number(process.env.WEBDCC_QA_PORT || 8927);
const token = process.env.WEBDCC_QA_TOKEN || 'mobile-qa-token';
const projectName = process.env.WEBDCC_QA_PROJECT || 'Orbit Notes';
const workspace=resolve(root,'sample-app');
await mkdir(resolve(workspace,'src'),{recursive:true});
if (!existsSync(resolve(workspace,'README.md'))) await writeFile(resolve(workspace,'README.md'),'# Orbit Notes\n\nA notes app for the mobile interaction acceptance test.\n');
if (!existsSync(resolve(workspace,'src/theme.ts'))) await writeFile(resolve(workspace,'src/theme.ts'),'export const palette = {\n  accent: "#657185",\n  surface: "#FCFCFD",\n};\n');
await mkdir(resolve(workspace,'src/features/account/preferences'),{recursive:true});
await mkdir(resolve(workspace,'config'),{recursive:true});
await mkdir(resolve(workspace,'docs'),{recursive:true});
const seedFiles: Record<string,string> = {
 'src/features/account/preferences/user-preferences-controller.ts': 'export async function loadPreferences(userId: string) {\n  const response = await fetch("https://api.example.test/v1/users/" + encodeURIComponent(userId) + "/preferences?include=notifications,privacy,appearance,security,language,timeZone,accessibility");\n  return response.json();\n}\n',
 'config/preferences.json': '{\n  "theme": "system",\n  "reduceMotion": false\n}\n',
 'docs/old-guide.md': '# Old preferences guide\n\nThis guide has moved.\n'
};
for (const [name,text] of Object.entries(seedFiles)) if(!existsSync(resolve(workspace,name)))await writeFile(resolve(workspace,name),text);
if (!existsSync(resolve(workspace,'.git'))) { execFileSync('git',['init','-q'],{cwd:workspace});execFileSync('git',['add','.'],{cwd:workspace});execFileSync('git',['-c','user.name=QA','-c','user.email=qa@localhost','commit','-qm','Sample'],{cwd:workspace}); }
ProviderRegistry.prototype.scanLocal=async()=>({imported:0,skipped:0});
const server=await start({host:'127.0.0.1',port,token,dataDir:resolve(root,'server'),dshPort:port-5836,idleDisposeMin:30,version:'mobile-ui-qa'},{adapters:[new ScenarioAdapter('codex',workspace,root),new ScenarioAdapter('claude-code',workspace,root),new ScenarioAdapter('dsh',workspace,root)]});
const project=server.store.listWorkspaces().find(w=>w.path===workspace) ?? server.store.createWorkspace(projectName,workspace);
const originalSnapshot = server.manager.hotSnapshot.bind(server.manager);
server.manager.hotSnapshot = ((id: string) => {
  const current=originalSnapshot(id), marker=resolve(root,'large-metadata-id');
  if (!existsSync(marker) || readFileSync(marker,'utf8').trim()!==id) return current;
  const text='metadata-body-marker:'+'x'.repeat(384*1024);
  const items=[{itemKey:'metadata-test',kind:'assistant.message',turnId:'metadata-test',data:{text}}];
  return {...current,items,recovery:{text},completed:items,completedRecovery:{text}};
}) as typeof server.manager.hotSnapshot;
// Rotate only this isolated instance's HTTP credential for native auth-isolation checks.
setInterval(() => { server.config.token = existsSync(resolve(root,'reject-auth')) ? token+'-rotated' : token; }, 100).unref();
const send=server.manager.send.bind(server.manager);
let rejected=false;
server.manager.send=async (...args)=>{if(args[1].text.startsWith('fail-once')&&!rejected){rejected=true;throw new Error('测试连接拒绝了一次发送，请点击重试。');}return send(...args);};
await writeFile(resolve(root,'ready.json'),JSON.stringify({port,projectId:project.id,workspace}));console.log('MOBILE_QA_READY');
process.on('SIGTERM',()=>{void server.close().then(()=>process.exit(0));});
