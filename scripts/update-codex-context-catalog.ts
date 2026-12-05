/** Refresh reviewed native metadata explicitly; the running server never downloads model defaults. */
import { createHash } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import inventory from '../packages/server/src/native-inventory.json' with { type: 'json' };

const versions = [inventory.baseline.codex, ...inventory.compatibleVersions.codex];
const entries = await Promise.all([...new Set(versions)].sort().map(async version => {
  const base = `https://raw.githubusercontent.com/openai/codex/rust-v${version}/`;
  const get = async (path: string): Promise<string> => {
    const response = await fetch(base + path);
    if (!response.ok) throw new Error(`Native ${version}: ${response.status} ${path}`);
    return response.text();
  };
  const [catalog, protocol] = await Promise.all([
    get('codex-rs/models-manager/models.json'), get('codex-rs/protocol/src/openai_models.rs'),
  ]);
  const percent = /fn default_effective_context_window_percent\(\) -> i64\s*\{\s*(\d+)/.exec(protocol)?.[1];
  if (percent === undefined || !protocol.includes('(context_window * 9) / 10')) throw new Error(`Review changed native budget rules for ${version}`);
  const rows = (JSON.parse(catalog) as { models: Record<string, unknown>[] }).models;
  const models = Object.fromEntries(rows.flatMap(row => {
    if (typeof row['slug'] !== 'string') throw new Error('Missing exact native model id');
    const values = Object.fromEntries(['context_window', 'max_context_window', 'auto_compact_token_limit', 'effective_context_window_percent']
      .filter(key => row[key] !== undefined && row[key] !== null).map(key => [key, row[key]]));
    return Object.keys(values).length ? [[row['slug'], values]] : [];
  }));
  return [version, { source: base + 'codex-rs/models-manager/models.json', sha256: createHash('sha256').update(catalog).digest('hex'),
    defaultEffectivePercent: Number(percent), models }];
}));
await writeFile('packages/adapters/codex/src/context-models.json', JSON.stringify(Object.fromEntries(entries), null, 2) + '\n');
