// A small, tolerant HTML reader for the limited HTML the renderer accepts: flexbox layout and inline styles,
// no scripts, no stylesheets, no outside files. Unknown tags keep their children; dangerous ones are dropped whole.
// An inline <svg> is kept as its source text, for svg.ts to check and draw.

export interface HNode { tag: string; attrs: Record<string, string>; children: (HNode | string)[]; /** The source text of an <svg>. */ svg?: string }

const VOID = new Set(['br', 'hr', 'img', 'meta', 'link', 'input', 'source', 'wbr', 'col', 'area', 'base', 'embed', 'param', 'track']);
const DROP = new Set(['script', 'style', 'iframe', 'object', 'embed', 'template', 'noscript', 'head', 'title', 'meta', 'link', 'math', 'form', 'input', 'button', 'select', 'textarea', 'video', 'audio', 'canvas', 'base']);
const ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', mdash: '—', ndash: '–', hellip: '…', middot: '·', bull: '•', copy: '©', deg: '°', times: '×', rarr: '→', larr: '←', uarr: '↑', darr: '↓', check: '✓' };

export function decodeEntities(s: string): string {
  return s.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (all, e: string) => {
    if (e[0] === '#') {
      const n = e[1] === 'x' || e[1] === 'X' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
      return n > 0 && n < 0x110000 ? String.fromCodePoint(n) : all;
    }
    return ENTITIES[e.toLowerCase()] ?? all;
  });
}

export function parseHtml(html: string): HNode {
  const root: HNode = { tag: 'root', attrs: {}, children: [] };
  const stack: HNode[] = [root];
  let dropDepth = 0;
  let dropTag = '';
  let svgFrom = -1; // where the <svg> being skipped over starts, or -1
  const re = /<!--[\s\S]*?-->|<!\[CDATA\[[\s\S]*?\]\]>|<![^>]*>|<\/\s*([a-zA-Z][a-zA-Z0-9-]*)\s*>|<([a-zA-Z][a-zA-Z0-9-]*)((?:\s+[^\s"'>\/=]+(?:\s*=\s*(?:"[^"]*"|'[^']*'|[^\s"'>]+))?)*)\s*(\/?)>|([^<]+|<)/g;
  const endSvg = (at: number) => {
    const parent = stack[stack.length - 1].children;
    (parent[parent.length - 1] as HNode).svg = html.slice(svgFrom, at);
    svgFrom = -1;
  };
  let m: RegExpExecArray | null;
  while ((m = re.exec(html))) {
    const [, close, open, attrText, selfClose, text] = m;
    if (text !== undefined) {
      if (!dropDepth) stack[stack.length - 1].children.push(decodeEntities(text));
      continue;
    }
    if (open) {
      const tag = open.toLowerCase();
      if (dropDepth) { if (tag === dropTag && !VOID.has(tag) && !selfClose) dropDepth++; continue; }
      if (DROP.has(tag)) {
        if (!VOID.has(tag) && !selfClose) { dropDepth = 1; dropTag = tag; }
        continue;
      }
      if (tag === 'svg' && !selfClose) { dropDepth = 1; dropTag = tag; svgFrom = m.index; }
      const attrs: Record<string, string> = {};
      const ar = /([^\s"'>\/=]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+)))?/g;
      let a: RegExpExecArray | null;
      while ((a = ar.exec(attrText ?? ''))) attrs[a[1].toLowerCase()] = decodeEntities(a[2] ?? a[3] ?? a[4] ?? '');
      const node: HNode = { tag, attrs, children: [] };
      stack[stack.length - 1].children.push(node);
      if (!VOID.has(tag) && !selfClose && tag !== 'svg') stack.push(node);
      continue;
    }
    if (close) {
      const tag = close.toLowerCase();
      if (dropDepth) {
        if (tag === dropTag && --dropDepth === 0 && svgFrom >= 0) endSvg(re.lastIndex);
        continue;
      }
      for (let i = stack.length - 1; i > 0; i--) {
        if (stack[i].tag === tag) { stack.length = i; break; }
      }
    }
  }
  if (svgFrom >= 0) endSvg(html.length); // never closed: svg.ts says so
  return root;
}

const camel = (p: string) => p.trim().toLowerCase().replace(/-([a-z])/g, (_, c: string) => c.toUpperCase());
const ALLOWED = new Set(['display', 'flexDirection', 'flexWrap', 'flex', 'flexGrow', 'flexShrink', 'flexBasis', 'alignItems', 'alignSelf', 'alignContent', 'justifyContent', 'gap', 'rowGap', 'columnGap',
  'width', 'height', 'minWidth', 'minHeight', 'maxWidth', 'maxHeight', 'margin', 'marginTop', 'marginRight', 'marginBottom', 'marginLeft',
  'padding', 'paddingTop', 'paddingRight', 'paddingBottom', 'paddingLeft', 'border', 'borderTop', 'borderRight', 'borderBottom', 'borderLeft', 'borderRadius', 'borderColor', 'borderWidth', 'borderStyle',
  'color', 'background', 'backgroundColor', 'opacity', 'fontSize', 'fontWeight', 'fontStyle', 'fontFamily', 'lineHeight', 'letterSpacing', 'textAlign', 'textDecoration', 'textTransform', 'whiteSpace', 'wordBreak', 'overflow',
  'position', 'top', 'right', 'bottom', 'left', 'boxShadow', 'textShadow', 'objectFit', 'boxSizing']);

/** The bundled font that stands in for a CSS font-family list. */
export const monoFamily = (families: string) => (/mono|courier|consolas|menlo/i.test(families) ? 'JetBrains Mono' : 'Inter');

/** Parses an inline style attribute. Anything that could load an outside file (url(...), @import) is dropped. */
export function parseStyle(s: string | undefined): Record<string, string | number> {
  const out: Record<string, string | number> = {};
  for (const decl of (s ?? '').split(';')) {
    const i = decl.indexOf(':');
    if (i < 0) continue;
    const prop = camel(decl.slice(0, i));
    const value = decl.slice(i + 1).trim().replace(/\s*!important$/i, '');
    if (!ALLOWED.has(prop) || !value || /url\s*\(|@import|expression\s*\(/i.test(value)) continue;
    if (prop === 'fontFamily') { out[prop] = monoFamily(value); continue; }
    out[prop] = value;
  }
  return out;
}
