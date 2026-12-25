import type { FastifyReply } from 'fastify';

export interface SingleByteRange {
  start: number;
  end: number;
}

export interface UnsatisfiableByteRange {
  unsatisfiable: true;
}

/** Parse one RFC 9110 byte range. `undefined` means this is not a byte-range
 * header, while the explicit sentinel means the header names an unsatisfiable
 * range and must be answered with 416. */
export function parseSingleRange(header: string | undefined, size: number): SingleByteRange | UnsatisfiableByteRange | undefined {
  if (header === undefined || !/^bytes=/i.test(header)) return undefined;
  if (!Number.isSafeInteger(size) || size < 0) return { unsatisfiable: true };
  const value = header.slice(header.indexOf('=') + 1).trim();
  if (value.includes(',')) return { unsatisfiable: true };
  const match = /^(\d*)-(\d*)$/.exec(value);
  if (match === null || size === 0 || (match[1] === '' && match[2] === '')) return { unsatisfiable: true };

  if (match[1] === '') {
    const suffix = BigInt(match[2]!);
    if (suffix <= 0n) return { unsatisfiable: true };
    return { start: suffix >= BigInt(size) ? 0 : size - Number(suffix), end: size - 1 };
  }

  const startValue = BigInt(match[1]!);
  if (startValue >= BigInt(size)) return { unsatisfiable: true };
  const start = Number(startValue);
  if (match[2] === '') return { start, end: size - 1 };
  const endValue = BigInt(match[2]!);
  if (endValue < startValue) return { unsatisfiable: true };
  return { start, end: endValue >= BigInt(size) ? size - 1 : Number(endValue) };
}

/** Browser-safe raster types are identified from bytes, not upload MIME or suffix. */
export function rasterMime(bytes: Buffer): string | undefined {
  if (bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) return 'image/png';
  if (bytes.length >= 3 && bytes[0] === 255 && bytes[1] === 216 && bytes[2] === 255) return 'image/jpeg';
  if (['GIF87a', 'GIF89a'].includes(bytes.subarray(0, 6).toString('ascii'))) return 'image/gif';
  if (bytes.subarray(0, 4).toString('ascii') === 'RIFF' && bytes.subarray(8, 12).toString('ascii') === 'WEBP') return 'image/webp';
  if (bytes.subarray(4, 8).toString('ascii') === 'ftyp' && ['avif', 'avis'].includes(bytes.subarray(8, 12).toString('ascii'))) return 'image/avif';
  if (bytes.length >= 14 && bytes.subarray(0, 2).toString('ascii') === 'BM') return 'image/bmp';
  if (bytes.length >= 6 && bytes.subarray(0, 4).equals(Buffer.from([0, 0, 1, 0]))) return 'image/x-icon';
  return undefined;
}

export function fileResponseHeaders(reply: FastifyReply, name: string, head: Buffer, preview?: string): void {
  const svg = preview === 'image' && /\.svg$/i.test(name);
  const pdf = preview === 'pdf' && head.subarray(0, 5).toString('ascii') === '%PDF-';
  const mime = rasterMime(head) ?? (svg ? 'image/svg+xml' : pdf ? 'application/pdf' : undefined);
  reply.header('content-type', mime ?? 'application/octet-stream');
  reply.header('x-content-type-options', 'nosniff');
  reply.header('content-security-policy', pdf ? "default-src 'none'; frame-ancestors 'self'" : "sandbox; default-src 'none'");
  if (mime === undefined) reply.header('content-disposition', `attachment; filename*=UTF-8''${encodeURIComponent(Buffer.from(name.replace(/[\r\n]/g, ''), 'utf8').toString('utf8'))}`);
}
