// Reads the pixel size of a PNG or JPEG from its header, so Satori can lay out data: URI images.
export function imageSize(buf: Buffer): { width: number; height: number; type: 'png' | 'jpeg' } | undefined {
  if (buf.length > 24 && buf.readUInt32BE(0) === 0x89504e47 && buf.toString('ascii', 12, 16) === 'IHDR') {
    return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20), type: 'png' };
  }
  if (buf.length > 4 && buf[0] === 0xff && buf[1] === 0xd8) {
    let i = 2;
    while (i + 9 < buf.length) {
      if (buf[i] !== 0xff) { i++; continue; }
      const marker = buf[i + 1];
      if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) { i += 2; continue; }
      const len = buf.readUInt16BE(i + 2);
      // SOF0..SOF15 except DHT (C4), JPG (C8) and DAC (CC)
      if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
        return { height: buf.readUInt16BE(i + 5), width: buf.readUInt16BE(i + 7), type: 'jpeg' };
      }
      i += 2 + len;
    }
  }
  return undefined;
}

export interface DataImage { src: string; width: number; height: number; bytes: number }

/** Accepts only data:image/png or data:image/jpeg URIs; anything else (web addresses included) is refused. */
export function parseDataUri(src: string): DataImage | undefined {
  const m = /^data:image\/(png|jpe?g);base64,([A-Za-z0-9+/=\s]+)$/.exec(src.trim());
  if (!m) return undefined;
  const buf = Buffer.from(m[2].replace(/\s+/g, ''), 'base64');
  const size = imageSize(buf);
  if (!size) return undefined;
  return { src: `data:image/${size.type};base64,${buf.toString('base64')}`, width: size.width, height: size.height, bytes: buf.length };
}

/** The text of a data:image/svg+xml URI, base64 or percent-encoded. */
export function parseSvgUri(src: string): string | undefined {
  const m = /^data:image\/svg\+xml((?:;[\w=-]+)*),([\s\S]*)$/i.exec(src.trim());
  if (!m) return undefined;
  if (/;base64$/i.test(m[1])) return Buffer.from(m[2], 'base64').toString('utf8');
  try { return decodeURIComponent(m[2]); } catch { return m[2]; } // a bare % is common in hand-written ones
}

const PNG_START = Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex');
/** Just enough of a PNG to give Satori a size, with a number in the unused bytes after it to tell stand-ins apart. */
export function pngHeader(width: number, height: number, id: number): Buffer {
  const b = Buffer.alloc(PNG_START.length + 16);
  PNG_START.copy(b);
  b.writeUInt32BE(width, 16);
  b.writeUInt32BE(height, 20);
  b.write('svg!', 24, 'latin1');
  b.writeUInt32BE(id, 28);
  return b;
}
export const pngHeaderId = (b: Buffer): number | undefined =>
  (b.length === PNG_START.length + 16 && b.toString('latin1', 24, 28) === 'svg!' ? b.readUInt32BE(28) : undefined);
