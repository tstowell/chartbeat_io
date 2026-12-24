// The bundled fonts, in the two forms the renderer needs: WOFF bytes for Satori, and TrueType files for resvg,
// which draws the text inside SVG files itself and can't read WOFF.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { inflateSync } from 'node:zlib';

export interface Font { name: 'Inter' | 'JetBrains Mono'; data: Buffer; weight: 400 | 600 | 700; style: 'normal' | 'italic' }

export function fontDir(): string {
  if (process.env.FONT_DIR) return process.env.FONT_DIR;
  if (process.env.LAMBDA_TASK_ROOT) return path.join(process.env.LAMBDA_TASK_ROOT, 'fonts');
  return path.resolve('node_modules/@fontsource');
}

let fontCache: Font[] | undefined;
export function fonts(): Font[] {
  if (fontCache) return fontCache;
  const dir = fontDir();
  const find = (file: string) => {
    for (const p of [path.join(dir, file), path.join(dir, 'inter/files', file), path.join(dir, 'jetbrains-mono/files', file)]) if (fs.existsSync(p)) return fs.readFileSync(p);
    throw new Error(`Font ${file} not found under ${dir}`);
  };
  fontCache = [];
  for (const weight of [400, 600, 700] as const) {
    for (const style of ['normal', 'italic'] as const) fontCache.push({ name: 'Inter', data: find(`inter-latin-${weight}-${style}.woff`), weight, style });
  }
  fontCache.push({ name: 'JetBrains Mono', data: find('jetbrains-mono-latin-400-normal.woff'), weight: 400, style: 'normal' });
  return fontCache;
}

/** Unpacks a WOFF 1 file into the TrueType file inside it: the same tables, each one inflated. */
export function woffToTtf(woff: Buffer): Buffer {
  const count = woff.readUInt16BE(12);
  const log2 = Math.floor(Math.log2(count));
  const head = Buffer.alloc(12 + 16 * count);
  head.writeUInt32BE(woff.readUInt32BE(4), 0);
  head.writeUInt16BE(count, 4);
  head.writeUInt16BE(16 * 2 ** log2, 6);
  head.writeUInt16BE(log2, 8);
  head.writeUInt16BE(16 * (count - 2 ** log2), 10);
  const parts = [head];
  let pos = head.length;
  for (let i = 0; i < count; i++) {
    const from = 44 + 20 * i, to = 12 + 16 * i;
    const offset = woff.readUInt32BE(from + 4), packed = woff.readUInt32BE(from + 8), length = woff.readUInt32BE(from + 12);
    const raw = woff.subarray(offset, offset + packed);
    const table = Buffer.alloc(Math.ceil(length / 4) * 4); // tables start on 4-byte boundaries
    (packed < length ? inflateSync(raw) : raw).copy(table);
    woff.copy(head, to, from, from + 4); // tag
    woff.copy(head, to + 4, from + 16, from + 20); // checksum
    head.writeUInt32BE(pos, to + 8);
    head.writeUInt32BE(length, to + 12);
    parts.push(table);
    pos += table.length;
  }
  return Buffer.concat(parts);
}

let ttfCache: { files: string[]; chars: Set<number> } | undefined;
/** The fonts as TrueType files in a private temporary folder (resvg takes paths, not bytes), and the characters Inter can draw. */
export function ttfFonts() {
  if (ttfCache) return ttfCache;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'chartbeat-fonts-'));
  const ttfs = fonts().map((f) => woffToTtf(f.data));
  const files = ttfs.map((data, i) => {
    const file = path.join(dir, `${i}.ttf`);
    fs.writeFileSync(file, data);
    return file;
  });
  return (ttfCache = { files, chars: charsIn(ttfs[0]) });
}

/** The code points in a TrueType font's character map (format 4, which covers everything the bundled fonts have). */
export function charsIn(ttf: Buffer): Set<number> {
  const chars = new Set<number>();
  for (let i = 0; i < ttf.readUInt16BE(4); i++) {
    if (ttf.toString('latin1', 12 + 16 * i, 16 + 16 * i) !== 'cmap') continue;
    const cmap = ttf.readUInt32BE(20 + 16 * i);
    for (let j = 0; j < ttf.readUInt16BE(cmap + 2); j++) {
      const t = cmap + ttf.readUInt32BE(cmap + 8 + 8 * j);
      if (ttf.readUInt16BE(t) !== 4) continue;
      const bytes = ttf.readUInt16BE(t + 6); // twice the number of segments
      for (let k = 0; k < bytes; k += 2) {
        const end = ttf.readUInt16BE(t + 14 + k), start = ttf.readUInt16BE(t + 16 + bytes + k);
        for (let c = start; c <= end && c < 0xffff; c++) chars.add(c);
      }
    }
  }
  return chars;
}
