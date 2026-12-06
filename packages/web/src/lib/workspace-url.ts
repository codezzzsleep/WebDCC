/** Local paths are resolved by the authenticated workspace endpoint. */
export function workspaceFileUrl(value: string | undefined, workspaceId: string | undefined, origin: string): string | undefined {
  if (value === undefined || workspaceId === undefined || value.startsWith('#')) return value;
  let path = value;
  if (value.startsWith('sandbox:/')) path = value.slice('sandbox:'.length);
  else if (value.startsWith('file://')) { try { path = new URL(value).pathname; } catch { return undefined; } }
  else if (/^https?:\/\//i.test(value)) {
    let url: URL;
    try { url = new URL(value); } catch { return undefined; }
    if (url.origin !== origin || !/^\/(root|home|tmp|opt|workspace|workspaces)\//.test(url.pathname)) return value;
    path = url.pathname;
  } else if (/^[a-z][a-z\d+.-]*:/i.test(value)) return value;
  if (/^\/(api|files|assets|s)(?:\/|$)/.test(path)) return value;
  try { path = decodeURIComponent(path); } catch { /* A literal percent sign is valid in a filename. */ }
  if (path.startsWith('//')) return value;
  return `/api/workspaces/${encodeURIComponent(workspaceId)}/raw?path=${encodeURIComponent(path)}`;
}

export function isImageUrl(value: string): boolean { return /\.(png|jpe?g|gif|webp|avif|bmp|ico|svg)(?:[?#]|$)/i.test(value); }
export function isPreviewFile(path: string): boolean { return isImageUrl(path) || /\.(html?|mmd|mermaid|md|markdown|pdf)$/i.test(path); }

export function workspacePathFromUrl(value: string | undefined, workspaceId: string | undefined): string | undefined {
  const prefix = `/api/workspaces/${encodeURIComponent(workspaceId ?? '')}/raw?`;
  if (!workspaceId || !value?.startsWith(prefix)) return;
  return new URLSearchParams(value.slice(prefix.length)).get('path') ?? undefined;
}

export function imagePreviewUrl(url: string): string {
  return `${url}${url.includes('?') ? '&' : '?'}preview=image`;
}
