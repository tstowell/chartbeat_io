// Turns a request body into stored images: uploads are checked and re-encoded,
// Markdown, HTML and SVG are rendered once per screen size and theme among the target rooms.
import sharp from 'sharp';
import type { Deps, Item } from '../lib/types.ts';
import { HttpError, badRequest } from '../lib/errors.ts';
import { connections, screenRows } from './screens.ts';
import { targets, type Rooms } from './rows.ts';

export const MAX_UPLOAD = 4 * 1024 * 1024;
export const MAX_MARKUP = 20 * 1024;
// The render function is invoked with the SVG inside JSON, which at worst doubles it, and a request can be 6 MB.
export const MAX_SVG = 2 * 1024 * 1024;
export const MAX_INLINE_IMAGES = 5;
export const MAX_INLINE_BYTES = 3 * 1024 * 1024;
export const MAX_RENDERS = 3;
const MAX_PIXELS = 50_000_000;

export type Kind = 'image' | Drawn;
/** The kinds the render function draws for each screen's size. */
export type Drawn = 'markdown' | 'html' | 'svg';
export type Theme = 'light' | 'dark' | 'auto';
export interface Content { kind: Kind; body: Buffer }
export interface Stored { images: Record<string, string>; sourceKey?: string; truncated: boolean; warnings: string[]; kind: Kind }

export function kindFromType(contentType: string | undefined, body: Buffer): Content {
  const ct = (contentType ?? '').split(';')[0].trim().toLowerCase();
  if (body.length === 0) throw badRequest('The body is empty');
  if (ct === 'image/png' || ct === 'image/jpeg' || ct === 'image/jpg') return { kind: 'image', body };
  if (ct === 'text/markdown' || ct === 'text/x-markdown' || ct === 'text/plain') return { kind: 'markdown', body };
  if (ct === 'text/html') return { kind: 'html', body };
  if (ct === 'image/svg+xml') return { kind: 'svg', body };
  if (ct === '' || ct === 'application/octet-stream') {
    if (isPng(body) || isJpeg(body)) return { kind: 'image', body };
    if (isSvg(body)) return { kind: 'svg', body };
  }
  throw new HttpError(415, 'unsupported_type', 'Send image/png, image/jpeg, image/svg+xml, text/markdown or text/html');
}

const isPng = (b: Buffer) => b.length > 8 && b.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
const isJpeg = (b: Buffer) => b.length > 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff;
/** True when the first element is <svg>, after nothing but an XML declaration, a DOCTYPE and comments. */
function isSvg(b: Buffer) {
  let s = b.subarray(0, 16 * 1024).toString('utf8').replace(/^\ufeff/, '').trimStart();
  for (;;) {
    const end = s.startsWith('<!--') ? '-->' : /^<[?!]/.test(s) ? '>' : undefined;
    if (!end) return /^<(?:[\w-]+:)?svg[\s>\/]/.test(s);
    const at = s.indexOf(end);
    if (at < 0) return false;
    s = s.slice(at + end.length).trimStart();
  }
}

/** The checked size and text of Markdown, HTML or SVG, before it goes to the renderer. */
export function drawnText(kind: Drawn, body: Buffer): string {
  if (kind !== 'svg') {
    if (body.length > MAX_MARKUP) throw new HttpError(413, 'too_large', 'Markdown and HTML can be up to 20 KB');
    return body.toString('utf8');
  }
  if (body.length > MAX_SVG) throw new HttpError(413, 'too_large', 'SVG files can be up to 2 MB');
  if (body[0] === 0x1f && body[1] === 0x8b) throw new HttpError(415, 'unsupported_type', 'This SVG is compressed (svgz); send it uncompressed');
  let text: string;
  try { text = new TextDecoder('utf-8', { fatal: true }).decode(body); } catch { throw new HttpError(422, 'bad_svg', 'The SVG must be saved as UTF-8'); }
  if (/[\0-\x08\x0b\x0c\x0e-\x1f]/.test(text)) throw new HttpError(422, 'bad_svg', 'The SVG has control characters that XML does not allow');
  return text;
}

/**
 * `auto` follows each screen for text. An SVG with no background was almost always drawn for a white page,
 * and its black lines would disappear on a dark one, so for those `auto` means light.
 */
export const drawnTheme = (kind: Kind, theme: Theme): Theme => (kind === 'svg' && theme === 'auto' ? 'light' : theme);

/** Magic bytes, full decode with a pixel cap, metadata stripped, fit to 3840x2160, re-encoded as JPEG. */
export async function cleanImage(body: Buffer): Promise<Buffer> {
  if (body.length > MAX_UPLOAD) throw new HttpError(413, 'too_large', 'Images can be up to 4 MB');
  if (!isPng(body) && !isJpeg(body)) throw new HttpError(415, 'unsupported_type', 'Only PNG and JPEG images are accepted');
  try {
    return await sharp(body, { limitInputPixels: MAX_PIXELS, failOn: 'error' })
      .rotate()
      .resize(3840, 2160, { fit: 'inside', withoutEnlargement: true })
      .flatten({ background: '#000000' })
      .jpeg({ quality: 86, mozjpeg: false })
      .toBuffer();
  } catch (e) {
    throw new HttpError(422, 'bad_image', `The image could not be decoded: ${(e as Error).message}`);
  }
}

export interface Target { width: number; height: number; theme: 'light' | 'dark' }
export const sizeKey = (t: Target) => `${t.width}x${t.height}-${t.theme}`;

/** Distinct size and theme among paired screens in the rooms, most common first, at most MAX_RENDERS. */
export async function renderTargets(d: Deps, rooms: Rooms, theme: Theme): Promise<Target[]> {
  const screens = (await screenRows(d)).filter((s) => s.tokenHash && targets(rooms, s.room) && s.width && s.height);
  const counts = new Map<string, { t: Target; n: number }>();
  for (const s of screens) {
    const t: Target = { width: s.width, height: s.height, theme: theme === 'auto' ? (s.theme ?? 'dark') : theme };
    const k = sizeKey(t);
    counts.set(k, { t, n: (counts.get(k)?.n ?? 0) + 1 });
  }
  const list = [...counts.values()].sort((a, b) => b.n - a.n).map((c) => c.t).slice(0, MAX_RENDERS);
  return list.length ? list : [{ width: 1920, height: 1080, theme: theme === 'auto' ? 'dark' : theme }];
}

/** img:ID references become data: URIs of that push's stored image. Web addresses are left for the renderer to drop. */
export async function resolveImageRefs(d: Deps, text: string): Promise<string> {
  const ids = [...new Set([...text.matchAll(/img:(p_[A-Za-z0-9]{1,20})/g)].map((m) => m[1]))];
  const dataUris = [...text.matchAll(/data:image\/(?:png|jpeg);base64,[A-Za-z0-9+/=]+/g)].map((m) => m[0]);
  if (ids.length + dataUris.length > MAX_INLINE_IMAGES) throw new HttpError(413, 'too_many_images', `Up to ${MAX_INLINE_IMAGES} pictures`);
  let total = dataUris.reduce((n, u) => n + Math.floor(u.length * 0.75), 0);
  let out = text;
  for (const id of ids) {
    const row = await d.table.get(`PUSH#${id}`, 'META');
    const key = row?.images?.['*'] ?? (row ? Object.values(row.images ?? {})[0] : undefined);
    if (!key) throw badRequest(`There is no image with id ${id}`);
    const bytes = await d.store.get(String(key));
    total += bytes.length;
    if (total > MAX_INLINE_BYTES) throw new HttpError(413, 'too_large', 'Pictures in Markdown can total up to 3 MB');
    const mime = isPng(bytes) ? 'image/png' : 'image/jpeg';
    out = out.split(`img:${id}`).join(`data:${mime};base64,${bytes.toString('base64')}`);
  }
  if (total > MAX_INLINE_BYTES) throw new HttpError(413, 'too_large', 'Pictures in Markdown can total up to 3 MB');
  return out;
}

/** Stores content under `base` (push/<id> or dash/<name>/<version>) and returns the images map. */
export async function storeContent(d: Deps, c: Content, base: string, rooms: Rooms, theme: Theme): Promise<Stored> {
  if (c.kind === 'image') {
    const jpeg = await cleanImage(c.body);
    const key = `${base}.jpg`;
    await d.store.put(key, jpeg, 'image/jpeg');
    return { images: { '*': key }, truncated: false, warnings: [], kind: 'image' };
  }
  const text = drawnText(c.kind, c.body);
  const resolved = c.kind === 'svg' ? text : await resolveImageRefs(d, text);
  return storeRendered(d, c.kind, resolved, base, rooms, theme);
}

const SOURCE = {
  markdown: { ext: 'md', type: 'text/markdown; charset=utf-8' },
  html: { ext: 'html', type: 'text/html; charset=utf-8' },
  svg: { ext: 'svg', type: 'image/svg+xml' },
};

/**
 * Renders Markdown or HTML whose img: references are already resolved, or an SVG, and saves that resolved source.
 * Keeping the pictures inside the saved source means a dashboard item can be rendered again later
 * (a theme or room change), after the pushes it borrowed pictures from have expired.
 */
export async function storeRendered(d: Deps, kind: Drawn, resolved: string, base: string, rooms: Rooms, theme: Theme): Promise<Stored> {
  const { ext, type } = SOURCE[kind];
  const sourceKey = `${base}.${ext}`;
  await d.store.put(sourceKey, Buffer.from(resolved), type);
  const images: Record<string, string> = {};
  let truncated = false;
  const warnings = new Set<string>();
  for (const t of await renderTargets(d, rooms, drawnTheme(kind, theme))) {
    const out = await d.renderer.render({ [kind]: resolved, width: t.width, height: t.height, theme: t.theme } as any);
    const key = `${base}-${t.width}x${t.height}-${t.theme}.png`;
    await d.store.put(key, out.png, 'image/png');
    images[sizeKey(t)] = key;
    truncated ||= out.truncated;
    for (const w of out.warnings ?? []) warnings.add(w);
  }
  return { images, sourceKey, truncated, warnings: [...warnings], kind };
}

/** The best stored image for one screen: an upload fits all, else the exact size (same theme first), else the nearest size (same theme first). */
export function pickImage(images: Record<string, string> | undefined, conn: { width?: number; height?: number; theme?: string }): string | undefined {
  if (!images) return undefined;
  if (images['*']) return images['*'];
  const w = conn.width ?? 1920, h = conn.height ?? 1080, theme = conn.theme ?? 'dark';
  // The exact size in the other theme (an SVG on white, on a dark screen) beats another shape in this one.
  const exact = images[`${w}x${h}-${theme}`] ?? images[`${w}x${h}-light`] ?? images[`${w}x${h}-dark`];
  if (exact) return exact;
  const parsed = Object.entries(images).map(([k, v]) => {
    const m = /^(\d+)x(\d+)-(light|dark)$/.exec(k);
    return m ? { w: +m[1], h: +m[2], theme: m[3], key: v } : null;
  }).filter((x): x is { w: number; h: number; theme: string; key: string } => !!x);
  const pool = parsed.some((p) => p.theme === theme) ? parsed.filter((p) => p.theme === theme) : parsed;
  pool.sort((a, b) => Math.abs(a.w * a.h - w * h) - Math.abs(b.w * b.h - w * h));
  return pool[0]?.key;
}

export async function urlFor(d: Deps, images: Record<string, string> | undefined, conn: Item): Promise<string | null> {
  const key = pickImage(images, conn);
  return key ? d.store.presign(key, 900) : null;
}

/** Marks old images superseded so the bucket's lifecycle rule deletes them after 7 days. */
export async function supersede(d: Deps, row: Item | undefined) {
  if (!row) return;
  const keys = [...Object.values(row.images ?? {}), ...(row.sourceKey ? [row.sourceKey] : [])] as string[];
  await Promise.all(keys.map((k) => d.store.tag(k, { superseded: 'true' }).catch((e) => d.log('tag failed', { key: k, error: String(e) }))));
}

