import type { AgentId, NativeResourceInventory } from '@webdcc/protocol';

const object = (value: unknown): Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
const text = (value: unknown): value is string => typeof value === 'string' && value.length > 0 && value.length <= 8192 && ![...value].some(char => char.charCodeAt(0) < 32 || char.charCodeAt(0) === 127);

/** Allowlist metadata. Transport configuration, tool schemas/arguments, memory
 * bodies, credentials and native error text never enter this projection. */
export function resourceInventory(value: unknown, complete = true, limit = 200): NativeResourceInventory | undefined {
  if (!Array.isArray(value)) return undefined;
  const entries = new Map<string, NativeResourceInventory['entries'][number]>();
  for (const raw of value) {
    const row = object(raw), name = row['name'];
    if (!text(name)) { complete = false; continue; }
    const path = text(row['path']) ? row['path'] : undefined;
    const status = text(row['status']) ? row['status'] : undefined;
    const tools = row['tools'];
    entries.set(JSON.stringify([name, path]), { name, ...(path === undefined ? {} : { path }), ...(status === undefined ? {} : { status }),
      ...(tools !== null && typeof tools === 'object' ? { toolCount: Array.isArray(tools) ? tools.length : Object.keys(tools).length } : {}) });
  }
  return { total: entries.size, complete, entries: [...entries.values()].slice(0, limit) };
}

/** A read of an already connected runtime. Unknown and partial are intentional;
 * a Host-level MCP manager or slash commands are not a session catalog. */
export function nativeResourceCatalog(agent: AgentId, catalog: unknown, cwd: string): { skills?: NativeResourceInventory; mcp?: NativeResourceInventory } {
  const root = object(catalog);
  if (agent === 'claude-code') {
    const mcp = resourceInventory(root['mcp']);
    return mcp === undefined ? {} : { mcp };
  }
  if (agent === 'dsh') {
    const raw = object(root['skills']);
    const skills = resourceInventory(Array.isArray(raw['skills']) ? raw['skills'].map(entry => {
      const row = object(entry);
      return { name: row['name'], path: row['path'], status: row['modelInvocable'] === true ? 'model-invocable' : row['modelInvocable'] === false ? 'user-invocable' : undefined };
    }) : undefined);
    return skills === undefined ? {} : { skills };
  }
  const skillResponse = object(root['skills']), mcpResponse = object(root['mcp']);
  const skillsValue = object(skillResponse['value']), mcpValue = object(mcpResponse['value']);
  const data = skillsValue['data'];
  const scopes = Array.isArray(data) ? data.map(object).filter(row => row['cwd'] === cwd) : [];
  const skillRows = scopes.flatMap(row => Array.isArray(row['skills']) ? row['skills'] : []);
  const skills = skillResponse['available'] === true && scopes.length > 0 ? resourceInventory(skillRows.map(entry => {
    const row = object(entry);
    return { name: row['name'], path: row['path'], status: row['enabled'] === true ? 'enabled' : row['enabled'] === false ? 'disabled' : undefined };
  }), scopes.every(row => Array.isArray(row['skills']) && Array.isArray(row['errors']) && row['errors'].length === 0)) : undefined;
  const mcp = mcpResponse['available'] === true ? resourceInventory(Array.isArray(mcpValue['data']) ? mcpValue['data'].map(entry => {
    const row = object(entry);
    return { name: row['name'], status: row['authStatus'], tools: row['tools'] };
  }) : undefined, mcpValue['nextCursor'] === null) : undefined;
  return { ...(skills === undefined ? {} : { skills }), ...(mcp === undefined ? {} : { mcp }) };
}
