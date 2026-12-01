import { extname } from 'node:path';
import type { FilePreview } from '@webdcc/protocol';
import type { FileStore } from './files.js';
import { rasterMime } from './file-response.js';
import { MAX_EDIT_BYTES } from './workspace-files.js';

export async function readFilePreview(files: FileStore, id: string): Promise<FilePreview> {
  const found = await files.readPrefix(id, MAX_EDIT_BYTES);
  if (!found) throw Object.assign(new Error('上传文件不存在'), { statusCode: 404 });
  const { file, buffer } = found;
  const extension = extname(file.name).toLowerCase();
  const base = { file, truncated: file.size > buffer.length };
  if (rasterMime(buffer) || extension === '.svg') return { ...base, kind: 'image', truncated: false };
  if (buffer.subarray(0, 5).toString('ascii') === '%PDF-') return { ...base, kind: 'pdf', truncated: false };
  let content: string;
  try {
    if (buffer.includes(0)) throw new Error('binary');
    content = new TextDecoder('utf-8', { fatal: true }).decode(buffer, { stream: base.truncated });
  } catch { return { ...base, kind: 'unsupported', reason: '此文件暂不支持页内预览，可下载原件查看。' }; }
  const kind = ['.html', '.htm'].includes(extension) || file.mime === 'text/html' ? 'html'
    : ['.md', '.markdown'].includes(extension) ? 'markdown'
    : ['.mmd', '.mermaid'].includes(extension) ? 'mermaid' : 'text';
  return { ...base, kind, content };
}
