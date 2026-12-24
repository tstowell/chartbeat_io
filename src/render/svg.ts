// SVG -> PNG at a screen's exact pixel size, with resvg.
// An SVG is untrusted input, and resvg would read pictures from the local disk if a file named them. So the file is
// never passed on as sent: it is read with a small strict parser and written out again with only what may be drawn.
import { Resvg } from '@resvg/resvg-js';
import { RenderError } from './errors.ts';
import { ttfFonts } from './fonts.ts';
import { decodeEntities, monoFamily } from './html.ts';
import { parseDataUri } from './images.ts';

/** Pictures embedded in one SVG: how many, and their pixels in total (they are unpacked in memory). */
export const SVG_LIMITS = { maxImages: 20, maxImagePixels: 50_000_000 };

const SVG_NS = 'http://www.w3.org/2000/svg';
// Dropped with everything inside them: scripts, HTML, media, and animation (a picture shows one moment).
const DROP = new Set(['script', 'foreignObject', 'iframe', 'audio', 'video', 'canvas', 'metadata', 'animate', 'animateMotion', 'animateTransform', 'animateColor', 'set']);
const TEXT = new Set(['text', 'tspan', 'textPath']);

export interface CleanSvg {
  /** The root element's attributes, checked. */
  attrs: Map<string, string>;
  /** Everything inside the root element, checked and written out again. */
  body: string;
  /** The drawing's own size in CSS pixels; only the ratio matters when it fills a screen. */
  width: number;
  height: number;
  /** True when the file gives a viewBox but no width or height, so it has no size of its own. */
  sizeless: boolean;
  /** The page color the root element's style asks for, if any. */
  background?: string;
  /** What the sender should know was left out. */
  warnings: string[];
}

const bad = (why: string) => new RenderError('bad_svg', `The SVG could not be read: ${why}`);
const escape = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
// Characters XML doesn't allow, which a numeric reference such as &#1; could still spell.
const xmlChars = (s: string) => s.replace(/[^\t\n\r\u0020-\ud7ff\ue000-\ufffd\u{10000}-\u{10ffff}]/gu, '');
const decode = (s: string) => xmlChars(decodeEntities(s));

/** resvg ignores the `font` shorthand, which many charting tools write, so it becomes the separate properties. */
function longFont(all: string, before: string, value: string) {
  const m = /^(.*?)(\d*\.?\d+(?:px|pt|pc|mm|cm|in|r?em|ex|%))(?:\s*\/\s*[\w.%]+)?\s+(\S.*)$/is.exec(value.trim());
  if (!m) return all;
  const weight = /\b(bold|bolder|lighter|[1-9]00)\b/i.exec(m[1])?.[1] ?? 'normal';
  const style = /\b(italic|oblique)\b/i.exec(m[1])?.[1] ?? 'normal';
  return `${before}font-style:${style};font-weight:${weight};font-size:${m[2]};font-family:${m[3]}`;
}

/** CSS from a style attribute or element: no outside files, and only the bundled fonts. */
const cleanCss = (css: string) => css
  .replace(/@import[^;]*;?/gi, '')
  .replace(/url\(([^()]*)\)/gi, (all, target: string) => (/^\s*["']?\s*#/.test(target) ? all : 'none'))
  .replace(/(^|[;{\s])font\s*:([^;{}]{1,500})/gi, longFont)
  .replace(/(font-family\s*:\s*)([^;}]+)/gi, (_, prop: string, value: string) => `${prop}'${monoFamily(value)}'`);

const UNITS: Record<string, number> = { '': 1, px: 1, pt: 4 / 3, pc: 16, in: 96, cm: 96 / 2.54, mm: 96 / 25.4, em: 16, rem: 16 };
/** A length in CSS pixels, or undefined for a percentage or anything else that needs a page to measure against. */
export function cssLength(s: string | undefined): number | undefined {
  const m = /^\s*\+?(\d*\.?\d+(?:e[+-]?\d+)?)\s*([a-z]*)\s*$/i.exec(s ?? '');
  const n = m ? Number(m[1]) * (UNITS[m[2].toLowerCase()] ?? NaN) : NaN;
  return n > 0 && Number.isFinite(n) ? n : undefined;
}

const TOKEN = /<!--[\s\S]*?-->|<\?[\s\S]*?\?>|<!\[CDATA\[([\s\S]*?)\]\]>|<!DOCTYPE[^<>[]*(\[|>)|<\/([^\s"'<>\/=]+)\s*>|<([^\s"'<>\/=!?]+)((?:\s+[^\s"'<>\/=]+\s*=\s*(?:"[^"<]*"|'[^'<]*'))*)\s*(\/?)>|([^<]+)/iy;

export function cleanSvg(source: string): CleanSvg {
  const out: string[] = [];
  const warnings = new Set<string>();
  const missing = new Set<string>();
  const { chars } = ttfFonts();
  let root: Map<string, string> | undefined;
  let prefix = ''; // "svg:" in files that write <svg:rect>
  const open: { name: string; tag: string }[] = [];
  let dropFrom = 0; // the depth at which a dropped element started, or 0
  let images = 0, pixels = 0, linked = 0;

  const text = (s: string) => {
    if (!open.length) { if (s.trim()) throw bad('there is text outside the drawing'); return; }
    if (dropFrom) return;
    const { tag } = open[open.length - 1];
    if (tag === 'style') { out.push(escape(cleanCss(s))); return; }
    if (TEXT.has(tag)) for (const ch of s) if (!/[\s\p{C}\p{M}]/u.test(ch) && !chars.has(ch.codePointAt(0)!)) missing.add(ch);
    out.push(escape(s));
  };

  const attributes = (tag: string, raw: string) => {
    const attrs = new Map<string, string>();
    for (const m of raw.matchAll(/([^\s"'<>\/=]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g)) {
      const name = m[1];
      const value = decode(m[2] ?? m[3] ?? '');
      if (name === 'href' || name.endsWith(':href')) {
        if (attrs.has('href') && name !== 'href') continue; // href wins over the older xlink:href
        if (tag === 'image' || tag === 'feImage') {
          const img = parseDataUri(value);
          if (!img) { linked++; continue; }
          pixels += img.width * img.height;
          if (++images > SVG_LIMITS.maxImages) throw new RenderError('too_many_images', `Up to ${SVG_LIMITS.maxImages} pictures inside an SVG`);
          if (pixels > SVG_LIMITS.maxImagePixels) throw new RenderError('images_too_large', 'The pictures inside the SVG can total up to 50 megapixels');
          attrs.set('href', img.src);
        } else if (value.trim().startsWith('#')) attrs.set('href', value.trim());
        continue;
      }
      if (/^on/i.test(name) || name === 'xmlns' || (name.includes(':') && name !== 'xml:space' && name !== 'xml:lang')) continue;
      attrs.set(name, name === 'style' ? cleanCss(value) : name === 'font-family' ? monoFamily(value) : value);
    }
    return attrs;
  };

  const src = source.replace(/^\ufeff/, '');
  TOKEN.lastIndex = 0;
  let at = 0;
  while (at < src.length) {
    TOKEN.lastIndex = at;
    const m = TOKEN.exec(src);
    if (!m) throw bad(`it isn't well-formed near line ${src.slice(0, at).split('\n').length}`);
    at = TOKEN.lastIndex;
    const [, cdata, doctype, close, name, rawAttrs, selfClose, chunk] = m;
    if (doctype === '[') throw bad('a DOCTYPE with its own definitions (entities) isn\'t accepted; save it as plain SVG');
    if (cdata !== undefined) { text(xmlChars(cdata)); continue; }
    if (chunk !== undefined) { text(decode(chunk)); continue; }
    if (close !== undefined) {
      const top = open.pop();
      if (top?.name !== close) throw bad(`</${close}> closes ${top ? `<${top.name}>` : 'nothing'}`);
      if (dropFrom) { if (open.length < dropFrom) dropFrom = 0; } else if (open.length) out.push(`</${top.tag}>`);
      continue;
    }
    if (name === undefined) continue; // a comment, a processing instruction or a plain DOCTYPE

    if (!open.length) {
      if (root) throw bad('it has more than one root element');
      const p = /^(?:([^:]+):)?svg$/.exec(name);
      if (!p) throw bad(`it starts with <${name}>, not <svg>`);
      prefix = p[1] ? `${p[1]}:` : '';
    }
    // Written out without prefixes, so every element that is kept is an SVG one.
    const own = name.startsWith(prefix) && !name.slice(prefix.length).includes(':');
    const tag = own ? name.slice(prefix.length) : name;
    const ns = /\sxmlns\s*=\s*["']([^"']*)["']/.exec(rawAttrs)?.[1];
    if (!dropFrom && (!own || DROP.has(tag) || (!prefix && ns !== undefined && ns !== SVG_NS))) {
      if (!open.length) throw bad(`its root element isn't in the SVG namespace (xmlns="${SVG_NS}")`);
      // Inside <switch>, foreignObject comes with a plain SVG fallback, which is drawn instead.
      if (tag === 'foreignObject' && open[open.length - 1].tag !== 'switch') warnings.add('Left out HTML inside the SVG (foreignObject), which can\'t be drawn; export the labels as SVG text');
      if (!selfClose) { open.push({ name, tag }); dropFrom = open.length; }
      continue;
    }
    if (!dropFrom) {
      const attrs = attributes(tag, rawAttrs);
      if (!open.length) root = attrs;
      else out.push(`<${tag}${write(attrs)}${selfClose ? '/' : ''}>`);
    }
    if (!selfClose) open.push({ name, tag });
  }
  if (open.length) throw bad(`<${open[open.length - 1].name}> is never closed`);
  if (!root) throw bad('it has no <svg> element');

  if (linked) warnings.add(`Left out ${linked} picture${linked > 1 ? 's' : ''} in the SVG: only PNG and JPEG pictures embedded as data: URIs are drawn, never links or files`);
  if (missing.size) {
    const list = [...missing].slice(0, 10).map((ch) => `${ch} (U+${ch.codePointAt(0)!.toString(16).toUpperCase().padStart(4, '0')})`);
    warnings.add(`The built-in fonts don't have ${list.join(', ')}${missing.size > 10 ? ` and ${missing.size - 10} more` : ''}; convert that text to paths to show it`);
  }

  const box = (root.get('viewBox') ?? '').trim().split(/[\s,]+/).map(Number);
  const hasBox = box.length === 4 && box.every(Number.isFinite) && box[2] > 0 && box[3] > 0;
  if (!hasBox) root.delete('viewBox');
  const ratio = hasBox ? box[2] / box[3] : undefined;
  const w = cssLength(root.get('width')), h = cssLength(root.get('height'));
  const width = w ?? (h && ratio ? h * ratio : hasBox ? box[2] : undefined);
  const height = h ?? (w && ratio ? w / ratio : hasBox ? box[3] : undefined);
  if (!width || !height) throw bad('it needs a viewBox, or a width and a height');
  const background = /(?:^|;)\s*background(?:-color)?\s*:\s*(#[0-9a-f]{3,8}|[a-z]+|rgba?\([\d\s.,%\/]+\))\s*(?:;|$)/i.exec(root.get('style') ?? '')?.[1];
  return {
    attrs: root, body: out.join(''), width, height, sizeless: !w && !h, warnings: [...warnings],
    background: background && isColor(background) ? background : undefined,
  };
}

/** Whether resvg can paint this color: a made-up name would otherwise fail the whole drawing. */
function isColor(color: string) {
  if (/^(none|transparent|inherit|initial|unset)$/i.test(color)) return false;
  try { new Resvg(`<svg xmlns="${SVG_NS}" width="1" height="1"/>`, { background: color, font: { loadSystemFonts: false } }).render(); return true; } catch { return false; }
}

const write = (attrs: Map<string, string>) => [...attrs].map(([k, v]) => ` ${k}="${escape(v)}"`).join('');

/** The drawing scaled to fit and centered on a width x height canvas, as an SVG of its own. */
function placed(svg: CleanSvg, width: number, height: number, color: string) {
  const k = Math.min(width / svg.width, height / svg.height);
  const w = Math.max(1, Math.round(svg.width * k)), h = Math.max(1, Math.round(svg.height * k));
  const attrs = new Map(svg.attrs);
  if (!attrs.has('viewBox')) attrs.set('viewBox', `0 0 ${svg.width} ${svg.height}`);
  for (const [key, v] of Object.entries({ x: Math.round((width - w) / 2), y: Math.round((height - h) / 2), width: w, height: h })) attrs.set(key, String(v));
  // The size above replaces the file's own, wherever the file gave it.
  if (attrs.has('style')) attrs.set('style', attrs.get('style')!.replace(/(^|;)\s*(?:(?:min-|max-)?(?:width|height)|x|y|overflow)\s*:[^;]*/gi, '$1'));
  return { full: w >= width - 1 && h >= height - 1, xml: `<svg xmlns="${SVG_NS}" width="${width}" height="${height}" color="${color}"><svg${write(attrs)}>${svg.body}</svg></svg>` };
}

function draw(xml: string, background?: string) {
  try {
    return new Resvg(xml, { background, font: { loadSystemFonts: false, fontFiles: ttfFonts().files, defaultFontFamily: 'Inter' } }).render();
  } catch (e) {
    throw bad(String((e as Error).message).replace(/^SVG data parsing failed cause /, ''));
  }
}

/** The color in all four corners, if the drawing paints its own background there. */
function cornerColor(svg: CleanSvg): string | undefined {
  const k = 64 / Math.max(svg.width, svg.height);
  const w = Math.max(4, Math.round(svg.width * k)), h = Math.max(4, Math.round(svg.height * k));
  const px = draw(placed(svg, w, h, '#000000').xml).pixels;
  const at = (x: number, y: number) => [...px.subarray(4 * (y * w + x), 4 * (y * w + x) + 4)];
  const corners = [at(1, 1), at(w - 2, 1), at(1, h - 2), at(w - 2, h - 2)];
  const [first] = corners;
  return corners.every((c) => c[3] === 255 && c.every((v, i) => Math.abs(v - first[i]) <= 2)) ? `rgb(${first.slice(0, 3).join(',')})` : undefined;
}

/**
 * Draws the SVG as large as fits. `page` is the color behind a drawing with no background of its own; when the drawing
 * has one and doesn't fill the canvas, that color carries on into the bars beside it. Without `page`, they stay clear.
 */
export function drawSvg(svg: CleanSvg, width: number, height: number, color: string, page?: string): Buffer {
  const p = placed(svg, width, height, color);
  const background = svg.background ?? (page && !p.full ? cornerColor(svg) : undefined) ?? page;
  return Buffer.from(draw(p.xml, background).asPng());
}
