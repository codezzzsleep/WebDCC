import { readFile } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';
import type { SessionContextBudget } from '@webdcc/protocol';
import catalogs from './context-models.json' with { type: 'json' };
import { nativeRequest } from './controls.js';
import type { JsonRpcStdio } from './rpc.js';

type RecordValue = Record<string, unknown>;
const record = (value: unknown): RecordValue => value !== null && typeof value === 'object' && !Array.isArray(value) ? value as RecordValue : {};
const positive = (value: unknown): number | undefined => typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value : undefined;

interface Catalog {
  defaultEffectivePercent: number;
  models: Record<string, RecordValue>;
}

/** No model-name heuristics: an unknown version or an unknown exact model stays unknown. */
export function resolveContextBudget(model: string, nativeVersion: string, config: RecordValue,
  catalog: Catalog | undefined, catalogSource: SessionContextBudget['catalogSource']): SessionContextBudget | undefined {
  if (catalog === undefined) return undefined;
  const info = Object.hasOwn(catalog.models, model) ? catalog.models[model] : undefined;
  if (info === undefined) return undefined;
  const configuredWindow = positive(config['model_context_window']);
  const maximum = positive(info['max_context_window']);
  const window = configuredWindow === undefined ? positive(info['context_window']) ?? maximum
    : maximum === undefined ? configuredWindow : Math.min(configuredWindow, maximum);
  const percent = positive(info['effective_context_window_percent']) ?? catalog.defaultEffectivePercent;
  if (window === undefined || percent > 100) return undefined;
  const usable = Number(BigInt(window) * BigInt(percent) / 100n);
  if (!Number.isSafeInteger(usable) || usable <= 0) return undefined;
  const configuredCompact = positive(config['model_auto_compact_token_limit']);
  const scope = config['model_auto_compact_token_limit_scope'] ?? 'total';
  // These defaults are frozen only for versions whose native 90% rule was reviewed.
  const defaultCompact = Number(BigInt(window) * 9n / 10n);
  const compact = configuredCompact ?? positive(info['auto_compact_token_limit']) ?? defaultCompact;
  const compactLimit = scope === 'body_after_prefix' && configuredCompact !== undefined ? compact : Math.min(compact, defaultCompact);
  return { model, nativeVersion, modelWindowTokens: window, usableBudgetTokens: usable,
    ...(scope === 'total' || scope === 'body_after_prefix' ? { autoCompactTokens: compactLimit, autoCompactScope: scope } : {}),
    catalogSource, windowConfigured: configuredWindow !== undefined, compactionConfigured: configuredCompact !== undefined };
}

export async function readContextBudget(rpc: JsonRpcStdio, options: {
  model: string; nativeVersion: string; cwd: string; codexHome: string; configuredCatalog?: string;
}): Promise<SessionContextBudget | undefined> {
  const frozen = (catalogs as Record<string, Catalog>)[options.nativeVersion];
  if (frozen === undefined) return undefined;
  // Use the running app-server's resolved layers; never read a different user's config.toml.
  const response = await nativeRequest(rpc, 'config/read', { cwd: options.cwd, includeLayers: false }, 2000);
  const config = response.config as RecordValue;
  const configuredCatalog = config['model_catalog_json'] ?? options.configuredCatalog;
  let catalog = frozen;
  let source: SessionContextBudget['catalogSource'] = 'bundled-native';
  const load = async (path: string, cache: boolean): Promise<Catalog | undefined> => {
    const data = record(JSON.parse(await readFile(path, 'utf8')));
    // A stale cache is not evidence about the currently running native version.
    if (cache && data['client_version'] !== options.nativeVersion) return undefined;
    if (!Array.isArray(data['models'])) return undefined;
    const models: Record<string, RecordValue> = Object.create(null) as Record<string, RecordValue>;
    for (const raw of data['models']) { const item = record(raw); if (typeof item['slug'] === 'string') models[item['slug']] = item; }
    return { defaultEffectivePercent: frozen.defaultEffectivePercent, models };
  };
  if (configuredCatalog !== undefined && configuredCatalog !== null) {
    if (typeof configuredCatalog !== 'string' || !isAbsolute(configuredCatalog)) return undefined;
    const loaded = await load(configuredCatalog, false);
    if (loaded === undefined) return undefined;
    catalog = loaded; source = 'configured-catalog';
  } else {
    try {
      const loaded = await load(join(options.codexHome, 'models_cache.json'), true);
      if (loaded === undefined) return undefined;
      catalog = loaded; source = 'native-cache';
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') return undefined;
    }
  }
  return resolveContextBudget(options.model, options.nativeVersion, config, catalog, source);
}
