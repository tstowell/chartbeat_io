// Markdown (or limited HTML) -> Satori element tree -> SVG -> PNG with resvg. An SVG goes to svg.ts instead.
// Sized for reading across a room: body text at 1/30 of the screen height, margins of 5% of the width,
// text lines capped near 60 characters. If it doesn't fit, it shrinks to 85%, 70%, then 60%, then cuts with a "more" marker.
import { Lexer, type Token, type Tokens } from 'marked';
import satori from 'satori';
import { Resvg } from '@resvg/resvg-js';
import { RenderError } from './errors.ts';
import { fonts } from './fonts.ts';
import { parseDataUri, parseSvgUri, pngHeader, pngHeaderId } from './images.ts';
import { parseHtml, parseStyle, type HNode } from './html.ts';
import { cleanSvg, drawSvg, type CleanSvg } from './svg.ts';

export { RenderError };

export const LIMITS = { maxImages: 5, maxSvgs: 40, maxImageBytes: 3 * 1024 * 1024, maxPng: 4 * 1024 * 1024, maxInput: 4.5 * 1024 * 1024, minSide: 100, maxSide: 7680 };
export const SCALES = [1, 0.85, 0.7, 0.6];

type El = { type: string; props: Record<string, any> };
type Child = El | string | null;
const el = (type: string, style: Record<string, any>, children?: Child | Child[], extra: Record<string, any> = {}): El =>
  ({ type, props: { style, children: Array.isArray(children) ? children.filter((c) => c !== null && c !== '') : children, ...extra } });

export const THEMES = {
  light: { bg: '#f7f6f2', fg: '#16181d', muted: '#5a606b', border: '#cfd3d9', codeBg: '#ebeae4', accent: '#0b57c2', headBg: '#ebeae4' },
  dark: { bg: '#0f1115', fg: '#f2f1ec', muted: '#a2a8b3', border: '#3a404a', codeBg: '#1a1e25', accent: '#6ea8ff', headBg: '#1a1e25' },
};
type Theme = (typeof THEMES)['dark'];

// ---------- layout context ----------

interface Ctx { t: Theme; f: number; width: number; height: number; col: number; images: { count: number; bytes: number }; svgs: CleanSvg[] }

/**
 * Lays out an SVG inside Markdown or HTML. Satori only needs its size, so it gets an empty stand-in picture;
 * drawSvgs() swaps in the drawing once the layout has settled how large it ends up.
 */
function svgImage(source: string, c: Ctx, maxW: number, attrs: Record<string, string> = {}): El {
  if (c.svgs.length >= LIMITS.maxSvgs) throw new RenderError('too_many_images', `Up to ${LIMITS.maxSvgs} SVG drawings per render`);
  const svg = cleanSvg(source);
  c.svgs.push(svg);
  // Like a picture, it only shrinks to fit. One with no size of its own (just a viewBox) grows to fit too.
  const fit = Math.min(maxW / svg.width, (c.height * 0.6) / svg.height);
  const k = svg.sizeless ? fit : Math.min(1, fit);
  const w = Math.max(1, Math.round(svg.width * k)), h = Math.max(1, Math.round(svg.height * k));
  const style = parseStyle(attrs.style);
  // Satori's own rules for a picture with only one side given distort it, so the other side follows the drawing's shape.
  const relative = (v: string | undefined) => (/^[\d.]+(em|%)$/.test(v ?? '') ? v : undefined);
  const width = style.width ?? relative(attrs.width), height = style.height ?? relative(attrs.height);
  const ratio = svg.width / svg.height;
  const other = (v: string | number | undefined, by: number) => (typeof v === 'string' && !v.endsWith('%') ? v.replace(/^[\d.]+/, (n) => String(Number(n) * by)) : undefined);
  const size = width !== undefined || height !== undefined
    ? { width: width ?? other(height, ratio) ?? 'auto', height: height ?? other(width, 1 / ratio) ?? 'auto' }
    : { width: w, height: h };
  const src = `data:image/png;base64,${pngHeader(w, h, c.svgs.length - 1).toString('base64')}`;
  return el('img', { ...style, ...size }, undefined, { src });
}

/** Replaces each stand-in with its drawing, at the exact size the layout gave it. */
function drawSvgs(svg: string, c: Ctx): string {
  if (!c.svgs.length) return svg;
  return svg.replace(/<image\b[^>]*>/g, (tag) => {
    const src = /href="data:image\/png;base64,([^"]{1,80})"/.exec(tag);
    const n = src ? pngHeaderId(Buffer.from(src[1], 'base64')) : undefined;
    if (!src || n === undefined || !c.svgs[n]) return tag;
    const side = (name: string, max: number) => Math.max(1, Math.min(max, Math.round(Number(new RegExp(`\\s${name}="([\\d.]+)"`).exec(tag)?.[1]) || 1)));
    const png = drawSvg(c.svgs[n], side('width', c.width * 2), side('height', c.height * 2), c.t.fg);
    return tag.replace(src[1], () => png.toString('base64'));
  });
}

function image(src: string, alt: string, c: Ctx, maxW: number, attrs?: Record<string, string>): El {
  const svg = parseSvgUri(src);
  if (svg !== undefined) return svgImage(svg, c, maxW, attrs);
  const img = parseDataUri(src);
  if (!img) return el('span', { color: c.t.muted }, `[${alt || 'image'}]`); // web addresses and chartbeat ids that didn't resolve aren't fetched
  c.images.count++;
  c.images.bytes += img.bytes;
  if (c.images.count > LIMITS.maxImages) throw new RenderError('too_many_images', `Up to ${LIMITS.maxImages} images per render`);
  if (c.images.bytes > LIMITS.maxImageBytes) throw new RenderError('images_too_large', 'Images can total up to 3 MB per render');
  const k = Math.min(1, maxW / img.width, (c.height * 0.6) / img.height);
  return el('img', { borderRadius: c.f * 0.15 }, undefined, { src: img.src, width: Math.max(1, Math.round(img.width * k)), height: Math.max(1, Math.round(img.height * k)) });
}

// ---------- Markdown ----------

function inline(tokens: Token[] | undefined, c: Ctx): Child[] {
  const out: Child[] = [];
  for (const tok of tokens ?? []) {
    const t = tok as any;
    switch (tok.type) {
      case 'strong': out.push(el('span', { fontWeight: 700 }, inline(t.tokens, c))); break;
      case 'em': out.push(el('span', { fontStyle: 'italic' }, inline(t.tokens, c))); break;
      case 'del': out.push(el('span', { textDecoration: 'line-through' }, inline(t.tokens, c))); break;
      case 'codespan':
        out.push(el('span', { fontFamily: 'JetBrains Mono', fontSize: '0.88em', background: c.t.codeBg, padding: `0 ${0.2 * c.f}px`, borderRadius: 0.15 * c.f }, t.text));
        break;
      case 'link': out.push(el('span', { color: c.t.accent, textDecoration: 'underline' }, inline(t.tokens, c))); break;
      case 'image': out.push(image(t.href, t.text, c, c.width * 0.9)); break;
      case 'br': out.push(el('div', { width: '100%', height: 0 }, '')); break;
      case 'html': break; // raw HTML inside Markdown is dropped
      case 'checkbox': break;
      case 'text': case 'escape':
        out.push(...(t.tokens ? inline(t.tokens, c) : [String(t.text ?? '')]));
        break;
      default: if (t.text ?? t.raw) out.push(String(t.text ?? t.raw));
    }
  }
  return out;
}

const textRow = (children: Child[], style: Record<string, any> = {}) =>
  el('div', { display: 'flex', flexWrap: 'wrap', alignItems: 'baseline', whiteSpace: 'pre-wrap', ...style }, children.length ? children : ' ');

function block(tok: Token, c: Ctx, depth = 0): El | null {
  const gap = 0.45 * c.f;
  const t = tok as any;
  switch (tok.type) {
    case 'heading': {
      const size = [0, 2, 1.6, 1.35, 1.25, 1.25, 1.25][t.depth] * c.f;
      return textRow(inline(t.tokens, c), {
        fontSize: size, fontWeight: 700, lineHeight: 1.2, marginTop: t.depth <= 2 ? 0.2 * c.f : 0, marginBottom: gap, maxWidth: c.col * 1.4,
        paddingBottom: t.depth <= 2 ? 0.25 * c.f : 0, borderBottom: t.depth <= 2 ? `${Math.max(1, c.f / 18)}px solid ${c.t.border}` : 'none',
        ...(t.depth <= 2 ? { maxWidth: '100%' } : {}),
      });
    }
    case 'paragraph': return textRow(inline(t.tokens, c), { marginBottom: gap, maxWidth: c.col });
    case 'list': {
      const l = tok as Tokens.List;
      return el('div', { display: 'flex', flexDirection: 'column', marginBottom: depth ? 0 : gap, maxWidth: c.col }, l.items.map((it, i) => {
        const box = Math.round(c.f * 0.62);
        const bullet: Child = it.task
          ? el('div', { display: 'flex', width: box, height: box, marginTop: Math.round(c.f * 0.33), borderRadius: Math.max(2, box / 6), border: `${Math.max(2, Math.round(c.f / 14))}px solid ${it.checked ? c.t.accent : c.t.muted}`, background: it.checked ? c.t.accent : 'transparent' }, '')
          : l.ordered ? `${Number(l.start || 1) + i}.` : depth ? '\u2013' : '\u2022';
        const body = it.tokens.map((b) => {
          if (b.type === 'text') return textRow(inline((b as any).tokens ?? [{ type: 'text', text: (b as any).text } as Token], c), it.task && it.checked ? { color: c.t.muted, textDecoration: 'line-through' } : {});
          if (b.type === 'checkbox') return null;
          return block(b, c, depth + 1);
        });
        return el('div', { display: 'flex', marginBottom: 0.15 * c.f }, [
          el('div', { display: 'flex', width: (l.ordered ? 1.4 : l.items.some((x) => x.task) ? 1.15 : 1) * c.f, flexShrink: 0, color: c.t.muted }, bullet),
          el('div', { display: 'flex', flexDirection: 'column', flex: 1 }, body),
        ]);
      }));
    }
    case 'code':
      return el('div', {
        display: 'flex', flexDirection: 'column', fontFamily: 'JetBrains Mono', fontSize: '0.8em', lineHeight: 1.35, background: c.t.codeBg,
        border: `${Math.max(1, c.f / 30)}px solid ${c.t.border}`, borderRadius: 0.2 * c.f, padding: `${0.45 * c.f}px ${0.6 * c.f}px`, marginBottom: gap, whiteSpace: 'pre',
      }, String(t.text).split('\n').map((line: string) => el('div', { display: 'flex', minHeight: '1.35em' }, line || ' ')));
    case 'blockquote':
      return el('div', { display: 'flex', flexDirection: 'column', borderLeft: `${Math.max(2, c.f / 7)}px solid ${c.t.border}`, paddingLeft: 0.6 * c.f, color: c.t.muted, marginBottom: gap, maxWidth: c.col },
        (t.tokens as Token[]).map((b) => block(b, c, depth)).filter(Boolean) as El[]);
    case 'table': {
      const tb = tok as Tokens.Table;
      const line = `${Math.max(1, c.f / 30)}px solid ${c.t.border}`;
      const n = tb.header.length;
      const cell = (cl: Tokens.TableCell, align: string | null, head: boolean, last: boolean) => el('div', {
        display: 'flex', flex: 1, flexWrap: 'wrap', alignItems: 'baseline', whiteSpace: 'pre-wrap', padding: `${0.25 * c.f}px ${0.4 * c.f}px`,
        borderRight: last ? 'none' : line, fontWeight: head ? 600 : 400,
        justifyContent: align === 'right' ? 'flex-end' : align === 'center' ? 'center' : 'flex-start',
      }, inline(cl.tokens, c));
      const hdr = el('div', { display: 'flex', background: c.t.headBg, borderBottom: line }, tb.header.map((h, i) => cell(h, tb.align[i], true, i === n - 1)));
      const rows = tb.rows.map((r, ri) => el('div', { display: 'flex', borderBottom: ri === tb.rows.length - 1 ? 'none' : line }, r.map((h, i) => cell(h, tb.align[i], false, i === n - 1))));
      return el('div', { display: 'flex', flexDirection: 'column', border: line, borderRadius: 0.2 * c.f, marginBottom: gap, overflow: 'hidden', fontSize: '0.9em' }, [hdr, ...rows]);
    }
    case 'hr': return el('div', { height: Math.max(2, c.f / 15), background: c.t.border, marginTop: 0.2 * c.f, marginBottom: gap + 0.2 * c.f }, '');
    case 'html': return null; // raw HTML blocks are dropped
    case 'space': return null;
    case 'def': return null;
    case 'text': return textRow(inline(t.tokens ?? [{ type: 'text', text: t.text } as Token], c), { marginBottom: gap, maxWidth: c.col });
    default: return t.raw?.trim() ? textRow([String(t.raw)], { marginBottom: gap }) : null;
  }
}

function markdownBlocks(md: string, c: Ctx): El[] {
  const tokens = new Lexer({ gfm: true }).lex(md);
  return tokens.map((t) => block(t, c)).filter((b): b is El => !!b);
}

// ---------- HTML ----------

const INLINE = new Set(['span', 'b', 'strong', 'i', 'em', 'code', 'a', 'u', 's', 'del', 'strike', 'small', 'mark', 'sub', 'sup', 'label', 'time', 'abbr', 'kbd', 'q', 'cite', 'var', 'samp', 'font']);

function htmlNode(n: HNode | string, c: Ctx, pre = false): Child {
  if (typeof n === 'string') {
    const s = pre ? n : n.replace(/\s+/g, ' ');
    return s;
  }
  const tag = n.tag;
  const base: Record<string, any> = {};
  if (/^h[1-6]$/.test(tag)) Object.assign(base, { fontSize: [0, 2, 1.6, 1.35, 1.25, 1.25, 1.25][+tag[1]] * c.f, fontWeight: 700, lineHeight: 1.2, marginBottom: 0.45 * c.f });
  if (tag === 'p') base.marginBottom = 0.45 * c.f;
  if (tag === 'b' || tag === 'strong' || tag === 'th') base.fontWeight = tag === 'th' ? 600 : 700;
  if (tag === 'i' || tag === 'em' || tag === 'cite') base.fontStyle = 'italic';
  if (tag === 'u' || tag === 'a') base.textDecoration = 'underline';
  if (tag === 'a') base.color = c.t.accent;
  if (tag === 's' || tag === 'del' || tag === 'strike') base.textDecoration = 'line-through';
  if (tag === 'small') base.fontSize = '0.8em';
  if (tag === 'code' || tag === 'kbd' || tag === 'samp' || tag === 'pre') Object.assign(base, { fontFamily: 'JetBrains Mono', fontSize: '0.88em' });
  if (tag === 'pre') Object.assign(base, { background: c.t.codeBg, padding: 0.45 * c.f, borderRadius: 0.2 * c.f, marginBottom: 0.45 * c.f, whiteSpace: 'pre' });
  if (tag === 'blockquote') Object.assign(base, { borderLeft: `${Math.max(2, c.f / 7)}px solid ${c.t.border}`, paddingLeft: 0.6 * c.f, color: c.t.muted, marginBottom: 0.45 * c.f });
  if (tag === 'mark') base.background = '#f5d76e';
  if (tag === 'td' || tag === 'th') Object.assign(base, { flex: 1, padding: `${0.25 * c.f}px ${0.4 * c.f}px` });
  if (tag === 'tr') Object.assign(base, { flexDirection: 'row' });
  if (tag === 'table') Object.assign(base, { marginBottom: 0.45 * c.f });
  if (tag === 'ul' || tag === 'ol') Object.assign(base, { marginBottom: 0.45 * c.f });

  if (tag === 'br') return el('div', { width: '100%', height: 0 }, '');
  if (tag === 'hr') return el('div', { height: Math.max(2, c.f / 15), background: c.t.border, marginBottom: 0.45 * c.f, width: '100%' }, '');
  if (tag === 'svg') return n.svg ? svgImage(n.svg, c, c.width * 0.9, n.attrs) : null;
  if (tag === 'img') {
    const im = image(n.attrs.src ?? '', n.attrs.alt ?? '', c, c.width * 0.9, n.attrs);
    if (parseSvgUri(n.attrs.src ?? '') !== undefined) return im;
    const style = parseStyle(n.attrs.style);
    const w = Number(n.attrs.width), h = Number(n.attrs.height);
    if (im.type === 'img' && w > 0 && h > 0) { im.props.width = Math.round(w); im.props.height = Math.round(h); }
    Object.assign(im.props.style, style);
    return im;
  }
  const isPre = pre || tag === 'pre';
  const allInline = n.children.every((k) => typeof k === 'string' || INLINE.has(k.tag) || k.tag === 'br' || k.tag === 'img' || k.tag === 'svg');
  // Whitespace between block elements is layout noise, not text.
  const source = allInline || isPre ? n.children : n.children.filter((k) => typeof k !== 'string' || k.trim());
  let kids = source.map((k) => htmlNode(k, c, isPre)).filter((k) => k !== null && k !== '') as Child[];
  if (tag === 'li') {
    kids = [el('div', { display: 'flex', width: c.f, flexShrink: 0, color: c.t.muted }, '•'), el('div', { display: 'flex', flexWrap: 'wrap', flex: 1, whiteSpace: 'pre-wrap' }, kids)];
  }
  const style: Record<string, any> = { ...base, ...parseStyle(n.attrs.style) };
  if (INLINE.has(tag)) {
    if (style.display && style.display !== 'flex') delete style.display;
    return el('span', style, kids);
  }
  if (tag === 'li') Object.assign(style, { flexDirection: 'row' });
  // An element whose own style says display:flex lays out as a row, as in CSS; other block elements stack.
  const flexDefaults = isPre ? { flexDirection: 'column' } : tag === 'tr' || tag === 'li' || style.display === 'flex' ? { flexDirection: 'row' }
    : allInline ? { flexDirection: 'row', flexWrap: 'wrap', alignItems: 'baseline', whiteSpace: 'pre-wrap' } : { flexDirection: 'column' };
  const display = style.display === 'none' ? 'none' : 'flex';
  if (isPre && tag === 'pre') {
    const text = n.children.map(function flat(k): string { return typeof k === 'string' ? k : k.children.map(flat).join(''); }).join('').replace(/^\n/, '');
    kids = text.split('\n').map((line) => el('div', { display: 'flex', minHeight: '1.35em' }, line || ' '));
  }
  return el('div', { ...flexDefaults, ...style, display }, kids.length ? kids : '');
}

function htmlBlocks(html: string, c: Ctx): El[] {
  const root = parseHtml(html);
  // Use the body's (or html's) children as the page's blocks, so the fit-and-cut logic can drop whole blocks.
  let top: HNode = root;
  for (;;) {
    const els = top.children.filter((k) => typeof k !== 'string' || k.trim());
    if (els.length === 1 && typeof els[0] !== 'string' && (els[0].tag === 'html' || els[0].tag === 'body')) top = els[0];
    else break;
  }
  const blocks: El[] = [];
  let run: (HNode | string)[] = [];
  const flush = () => {
    if (run.some((k) => typeof k !== 'string' || k.trim())) blocks.push(htmlNode({ tag: 'p', attrs: {}, children: run }, c) as El);
    run = [];
  };
  for (const k of top.children) {
    if (typeof k === 'string' || INLINE.has(k.tag) || k.tag === 'img' || k.tag === 'svg' || k.tag === 'br') { run.push(k); continue; }
    flush();
    const b = htmlNode(k, c);
    if (b && typeof b !== 'string') blocks.push(b);
  }
  flush();
  return blocks;
}

// ---------- page and fitting ----------

export interface RenderInput { markdown?: string; html?: string; svg?: string; width: number; height: number; theme?: 'light' | 'dark' }
export interface RenderOutput { png: Buffer; truncated: boolean; scale: number; ms: number; warnings: string[] }

function page(blocks: El[], c: Ctx, fixedHeight: boolean, more: boolean): El {
  const margin = Math.round(c.width * 0.05);
  const children: Child[] = [...blocks];
  if (more) {
    children.push(el('div', {
      position: 'absolute', left: 0, right: 0, bottom: 0, height: c.f * 2.6, display: 'flex', alignItems: 'flex-end', justifyContent: 'flex-end',
      padding: `0 ${margin}px ${Math.round(c.f * 0.6)}px`, backgroundImage: `linear-gradient(to bottom, ${c.t.bg}00, ${c.t.bg} 55%)`,
    }, el('span', { color: c.t.muted, fontSize: c.f * 0.8, fontWeight: 600 }, 'more …')));
  }
  return el('div', {
    display: 'flex', flexDirection: 'column', width: c.width, ...(fixedHeight ? { height: c.height, overflow: 'hidden' } : {}),
    background: c.t.bg, color: c.t.fg, fontFamily: 'Inter', fontSize: c.f, lineHeight: 1.4,
    padding: `${margin}px ${margin}px ${more ? c.f * 2.2 : margin}px`, boxSizing: 'border-box', position: 'relative',
  }, children);
}

async function svgOf(tree: El, width: number, height?: number): Promise<string> {
  const opts = { width, ...(height ? { height } : {}), fonts: fonts() as any, onStyleError: () => {} } as Parameters<typeof satori>[1];
  try {
    return await satori(tree as any, opts);
  } catch (e) {
    throw new RenderError('render_failed', `The content could not be laid out: ${(e as Error).message}`);
  }
}

const svgHeight = (svg: string) => Number(/<svg[^>]*\sheight="([\d.]+)"/.exec(svg)?.[1] ?? Infinity);

export async function render(input: RenderInput): Promise<RenderOutput> {
  const t0 = performance.now();
  const width = Math.round(Number(input.width)), height = Math.round(Number(input.height));
  if (!(width >= LIMITS.minSide && width <= LIMITS.maxSide && height >= LIMITS.minSide && height <= LIMITS.maxSide)) throw new RenderError('bad_size', 'width and height must be 100 to 7680');
  const theme = THEMES[input.theme === 'light' ? 'light' : 'dark'];
  const given = [input.markdown, input.html, input.svg].filter((x) => x !== undefined);
  const text = given[0];
  if (typeof text !== 'string' || given.length > 1) throw new RenderError('bad_request', 'Give one of markdown, html or svg');
  if (Buffer.byteLength(text) > LIMITS.maxInput) throw new RenderError('too_large', 'The content is too large');

  const done = (png: Buffer, truncated: boolean, scale: number, warnings: string[]): RenderOutput => {
    if (png.length > LIMITS.maxPng) throw new RenderError('png_too_large', 'The rendered image is over 4 MB');
    return { png, truncated, scale, ms: Math.round(performance.now() - t0), warnings };
  };
  if (input.svg !== undefined) {
    const svg = cleanSvg(text);
    // Drawings are made for a white page, so light means white here rather than the off-white behind text.
    return done(drawSvg(svg, width, height, theme.fg, input.theme === 'light' ? '#ffffff' : theme.bg), false, 1, svg.warnings);
  }

  const ctxAt = (scale: number): Ctx => {
    const f = Math.max(8, Math.round((height / 30) * scale));
    return { t: theme, f, width, height, col: Math.min(width - 2 * Math.round(width * 0.05), Math.round(f * 30)), images: { count: 0, bytes: 0 }, svgs: [] };
  };
  const blocksAt = (c: Ctx) => (input.markdown !== undefined ? markdownBlocks(text, c) : htmlBlocks(text, c));

  let chosen: { c: Ctx; blocks: El[]; scale: number; more: boolean } | undefined;
  for (const scale of SCALES) {
    const c = ctxAt(scale);
    const blocks = blocksAt(c);
    if (svgHeight(await svgOf(page(blocks, c, false, false), width)) <= height) { chosen = { c, blocks, scale, more: false }; break; }
  }
  if (!chosen) {
    // Still too tall at 60%: keep as many whole blocks as fit above the "more" marker (binary search).
    const scale = SCALES[SCALES.length - 1];
    const c = ctxAt(scale);
    const blocks = blocksAt(c);
    let lo = 1, hi = blocks.length - 1;
    while (lo < hi) {
      const mid = Math.ceil((lo + hi) / 2);
      if (svgHeight(await svgOf(page(blocks.slice(0, mid), c, false, true), width)) <= height) lo = mid; else hi = mid - 1;
    }
    chosen = { c, blocks: blocks.slice(0, Math.max(1, lo)), scale, more: true };
  }
  const svg = drawSvgs(await svgOf(page(chosen.blocks, chosen.c, true, chosen.more), width, height), chosen.c);
  const png = Buffer.from(new Resvg(svg, { fitTo: { mode: 'width', value: width }, font: { loadSystemFonts: false } }).render().asPng());
  return done(png, chosen.more, chosen.scale, [...new Set(chosen.c.svgs.flatMap((s) => s.warnings))]);
}
