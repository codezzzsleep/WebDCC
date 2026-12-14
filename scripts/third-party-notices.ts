import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import { readFile, readdir, realpath, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';

interface PackageInfo {
  name: string; version: string; private?: boolean;
  license?: unknown; licenses?: unknown; repository?: unknown;
  dependencies?: Record<string, string>; devDependencies?: Record<string, string>;
  optionalDependencies?: Record<string, string>; peerDependencies?: Record<string, string>;
}
interface Notice { name: string; version: string; license: string; documents: { name: string; text: string }[] }

const root = process.cwd();
const notices = new Map<string, Notice>();
const visited = new Set<string>();
const unavailable = new Set<string>();

async function packageFile(name: string, from: string): Promise<string | undefined> {
  // A package named like a Node builtin still needs filesystem lookup.
  const paths = createRequire(join(from, 'package.json')).resolve.paths(`${name}/package.json`) ?? [];
  for (const path of paths) {
    const candidate = join(path, name, 'package.json');
    try { return await realpath(candidate); } catch { /* Try the next Node package lookup directory. */ }
  }
  return undefined;
}

async function visit(file: string, includeDevelopment = false): Promise<void> {
  const canonical = await realpath(file);
  if (visited.has(canonical)) return;
  visited.add(canonical);
  const directory = dirname(canonical);
  const info = JSON.parse(await readFile(canonical, 'utf8')) as PackageInfo;
  const workspace = info.name === 'webdcc' || info.name.startsWith('@webdcc/');
  if (!workspace) {
    const license = typeof info.license === 'string' ? info.license : JSON.stringify(info.license ?? info.licenses ?? 'Not declared');
    const referenced = /SEE LICENSE IN (.+)/i.exec(license)?.[1]?.trim();
    const documents: Notice['documents'] = [];
    for (const entry of (await readdir(directory, { withFileTypes: true })).sort((a, b) => a.name.localeCompare(b.name, 'en'))) {
      if (!entry.isFile() || !/^(?:licen[cs]e|notice|copying|copyright)(?:$|[.\-_])/i.test(entry.name) && entry.name !== referenced) continue;
      documents.push({ name: entry.name, text: (await readFile(join(directory, entry.name), 'utf8')).trimEnd() });
    }
    notices.set(`${info.name}@${info.version}`, { name: info.name, version: info.version, license, documents });
  }
  const optional = info.optionalDependencies ?? {};
  const dependencies = { ...info.dependencies, ...(includeDevelopment || workspace ? info.devDependencies : {}), ...optional };
  for (const name of Object.keys(dependencies).sort()) {
    const dependency = await packageFile(name, directory);
    if (dependency === undefined) {
      if (!(name in optional)) throw new Error(`Install locked dependencies before generating notices: ${info.name} requires ${name}`);
      unavailable.add(`${info.name}@${info.version} → ${name}@${dependencies[name]}`);
    } else await visit(dependency);
  }
  for (const name of Object.keys(info.peerDependencies ?? {}).sort()) {
    const dependency = await packageFile(name, directory);
    if (dependency !== undefined) await visit(dependency);
  }
}

await visit(resolve(root, 'package.json'), true);
for (const family of ['packages', 'packages/adapters', 'packages/testing']) {
  for (const entry of await readdir(join(root, family), { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const file = join(root, family, entry.name, 'package.json');
    try { await realpath(file); } catch { continue; }
    await visit(file, true);
  }
}

const lockHash = createHash('sha256').update(await readFile(join(root, 'pnpm-lock.yaml'))).digest('hex');
const entries = [...notices.values()].sort((a, b) => `${a.name}@${a.version}`.localeCompare(`${b.name}@${b.version}`, 'en'));
const output = [
  '# Third-party notices', '',
  'Generated with `pnpm licenses:generate` from the installed locked dependencies. Do not edit package license texts by hand.', '',
  `Lockfile SHA-256: \`${lockHash}\`. Generator platform: \`${process.platform}/${process.arch}\`.`, '',
  'Scope: installed workspace dependencies, development dependencies and their installed transitive/peer/optional dependencies. The release script copies node_modules, so this inventory conservatively includes build and test packages as well as browser/server runtime packages. It does not describe a separately developed Android APK, a separately installed Agent, or an uninstalled platform binary.', '',
  'Package declarations are reported as supplied. Their license/notice documents are reproduced below. Missing declarations/documents require review; this inventory does not supply a project license or replace component-specific distribution terms.', '',
  '## Package inventory', '', '| Package | Declared license | Documents |', '| --- | --- | --- |',
];
const cell = (value: string): string => value.replaceAll('|', '\\|').replaceAll('\n', ' ');
const documents = new Map<string, { text: string; sources: string[] }>();
for (const entry of entries) {
  const links: string[] = [];
  for (const document of entry.documents) {
    const digest = createHash('sha256').update(document.text).digest('hex');
    const grouped = documents.get(digest) ?? { text: document.text, sources: [] };
    grouped.sources.push(`${entry.name}@${entry.version}: ${document.name}`); documents.set(digest, grouped);
    links.push(`[${cell(document.name)}](#document-${digest})`);
  }
  output.push(`| ${cell(`${entry.name}@${entry.version}`)} | ${cell(entry.license)} | ${links.join(', ') || 'Not supplied at package root'} |`);
}
output.push('', '## License and notice documents', '');
for (const [digest, document] of documents) {
  const longest = Math.max(2, ...[...document.text.matchAll(/`+/g)].map(match => match[0].length));
  const fence = '`'.repeat(longest + 1);
  output.push(`### Document ${digest}`, '', 'Supplied by:', '', ...document.sources.map(source => `- ${source}`), '', `${fence}text`, document.text, fence, '');
}
const harnessIcons = await readFile(join(root, 'packages/web/src/assets/harness/LICENSE.txt'), 'utf8');
const font = await readFile(join(root, 'packages/web/public/fonts/Montserrat-OFL.txt'), 'utf8');
output.push('## Montserrat font', '', 'Source document: packages/web/public/fonts/Montserrat-OFL.txt', '', '```text', font.trimEnd(), '```', '');
output.push('## Harness icons', '', 'Source [Lobe Icons](https://github.com/lobehub/lobe-icons), @lobehub/icons-static-svg 1.107.0. Brand marks belong to their respective owners.', '', '```text', harnessIcons.trimEnd(), '```', '');
output.push('## Optional packages not installed on this generator platform', '', 'These packages were not read and their license texts are not represented above. Regenerate for a distribution that includes them.', '');
for (const dependency of [...unavailable].sort()) output.push(`- ${dependency}`);
await writeFile(join(root, 'THIRD_PARTY_NOTICES.md'), output.join('\n') + '\n');
process.stdout.write(`Wrote notices for ${entries.length} installed third-party package versions.\n`);
