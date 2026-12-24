// SVG through the real renderer: what is drawn, what is left out, and what is refused.
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import sharp from 'sharp';
import { render, RenderError, THEMES } from '../src/render/renderer.ts';
import { cleanSvg, cssLength } from '../src/render/svg.ts';
import { charsIn, fonts, ttfFonts, woffToTtf } from '../src/render/fonts.ts';
import { handler } from '../src/functions/render/handler.ts';
import { PNG_1PX } from './helpers.ts';

const NS = 'xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink"';
const svg = (body: string, attrs = 'viewBox="0 0 160 90"') => `<svg ${NS} ${attrs}>${body}</svg>`;
const RED = '<rect width="160" height="90" fill="#f00"/>';
const refused = (code: string, message?: RegExp) => (e: unknown) => e instanceof RenderError && e.code === code && (!message || message.test(e.message));

/** Renders and returns a function that reads one pixel as #rrggbb. */
async function pixels(input: { svg?: string; html?: string; markdown?: string }, width = 320, height = 240, theme: 'light' | 'dark' = 'light') {
  const out = await render({ ...input, width, height, theme });
  const { data, info } = await sharp(out.png).removeAlpha().raw().toBuffer({ resolveWithObject: true });
  assert.deepEqual([info.width, info.height], [width, height]);
  const at = (x: number, y: number) => '#' + data.subarray(3 * (y * width + x), 3 * (y * width + x) + 3).toString('hex');
  let dark = 0; // how much of a light page is inked
  for (let i = 0; i < data.length; i += 3) if (data[i] + data[i + 1] + data[i + 2] < 384) dark++;
  return { at, dark, out };
}

// ---------- drawing ----------

test('a drawing fills the screen it is drawn for, centered, at the exact size', async () => {
  for (const [w, h] of [[1920, 1080], [3840, 2160], [1206, 2142]] as const) {
    const { at } = await pixels({ svg: svg('<circle cx="80" cy="45" r="45" fill="#00f"/>') }, w, h);
    const r = Math.min(w / 160, h / 90) * 45;
    assert.equal(at(w >> 1, h >> 1), '#0000ff');
    assert.equal(at(Math.round(w / 2 - r + 4), h >> 1), '#0000ff', `${w}x${h} reaches the edge of the fit`);
    assert.equal(at(Math.round(w / 2 - r - 4), h >> 1), '#ffffff');
  }
});

test('edges stay sharp however small the drawing says it is', async () => {
  const { at } = await pixels({ svg: svg('<rect width="8" height="9" fill="#000"/>', 'width="16" height="9"') }, 1920, 1080);
  assert.deepEqual([at(958, 500), at(961, 500)], ['#000000', '#ffffff']);
});

test('a drawing with no background goes on the page color of the theme; currentColor follows it', async () => {
  const mark = svg('<rect x="70" y="35" width="20" height="20" fill="currentColor"/>');
  const light = await pixels({ svg: mark });
  const dark = await pixels({ svg: mark }, 320, 240, 'dark');
  assert.deepEqual([light.at(5, 5), light.at(160, 120)], ['#ffffff', THEMES.light.fg]);
  assert.deepEqual([dark.at(5, 5), dark.at(160, 120)], [THEMES.dark.bg, THEMES.dark.fg]);
});

test("a drawing's own background carries on into the bars beside it", async () => {
  const painted = await pixels({ svg: svg('<rect width="160" height="90" fill="#102030"/><circle cx="80" cy="45" r="9" fill="#fff"/>') });
  assert.equal(painted.at(160, 3), '#102030', 'painted as a rectangle');
  const styled = await pixels({ svg: svg('', 'viewBox="0 0 160 90" style="max-width: 40px; background-color: rgb(16, 32, 48);"') });
  assert.equal(styled.at(160, 3), '#102030', 'set as a CSS background');
  assert.equal((await pixels({ svg: svg('', 'viewBox="0 0 160 90" style="background: nonsense"') })).at(160, 3), '#ffffff');
});

test('what lies outside the viewBox stays hidden', async () => {
  const { at } = await pixels({ svg: svg('<rect x="-500" y="-500" width="1000" height="530" fill="#f00"/><rect y="40" width="1" height="1"/>') });
  assert.equal(at(160, 35), '#ff0000');
  assert.equal(at(160, 20), '#ffffff');
});

test('sizes: units, one side only, and none at all', () => {
  const size = (attrs: string) => { const s = cleanSvg(svg('', attrs)); return [Math.round(s.width), Math.round(s.height)]; };
  assert.deepEqual(size('width="297mm" height="210mm"'), [1123, 794]);
  assert.deepEqual(size('width="200" viewBox="0 0 100 50"'), [200, 100]);
  assert.deepEqual(size('width="100%" height="100%" viewBox="0 0 100 50"'), [100, 50]);
  assert.equal(cssLength('1.5in'), 144);
  assert.equal(cssLength('50%'), undefined);
  assert.throws(() => cleanSvg(svg('', 'width="100%"')), refused('bad_svg', /viewBox/));
  assert.throws(() => cleanSvg(svg('', 'viewBox="0 0 0 50"')), refused('bad_svg', /viewBox/));
});

test('text is drawn with the bundled fonts, whatever font the file asks for', async () => {
  const text = (attrs: string, css = '') => pixels({ svg: svg(`<style>${css}</style><text x="5" y="50" font-size="20" ${attrs}>illicit 12.5</text>`) });
  const inter = (await text('')).dark;
  const mono = (await text('font-family="Courier New, monospace"')).dark;
  assert.ok(inter > 100);
  assert.notEqual(mono, inter);
  assert.equal((await text('font-family="Helvetica"')).dark, inter);
  assert.equal((await text('', 'text { font-family: "DejaVu Sans Mono" }')).dark, mono);
  assert.notEqual((await text('font-weight="bold"')).dark, inter);
});

test('the CSS font shorthand works, as charting tools write it', async () => {
  const long = await pixels({ svg: svg(`<text x="5" y="50" style="font-size:10px;font-weight:700;font-family:monospace">Ab 12</text>`) });
  const attr = await pixels({ svg: svg(`<text x="5" y="50" style="font: bold 10px/1.2 'Courier New', monospace">Ab 12</text>`) });
  const css = await pixels({ svg: svg(`<style>.t{font:700 10px monospace}</style><text class="t" x="5" y="50">Ab 12</text>`) });
  assert.ok(long.out.png.equals(attr.out.png));
  assert.ok(long.out.png.equals(css.out.png));
});

test('characters the fonts lack are named in a warning', async () => {
  const { out } = await pixels({ svg: svg('<text y="50">⌀ 5 ±0.1 ≤ é</text><title>→</title>') });
  assert.equal(out.warnings.length, 1);
  assert.match(out.warnings[0], /⌀ \(U\+2300\), ≤ \(U\+2264\);/);
});

test('the unpacked fonts are complete TrueType files', () => {
  assert.equal(ttfFonts().files.length, fonts().length);
  for (const f of fonts()) {
    const ttf = woffToTtf(f.data);
    assert.equal(ttf.readUInt32BE(0), 0x00010000);
    assert.equal(ttf.length, f.data.readUInt32BE(16), 'the size the WOFF header promises');
    const chars = charsIn(ttf);
    for (const ch of 'Az09±°Ø–') assert.ok(chars.has(ch.codePointAt(0)!), `${f.name} ${f.weight} ${ch}`);
  }
});

test('files as real tools write them: prefixes, DOCTYPE, comments, CDATA, editor data, entities in text', async () => {
  const file = `\ufeff<?xml version="1.0" encoding="UTF-8" standalone="no"?>
<!-- Created with a drawing tool -->
<!DOCTYPE svg PUBLIC "-//W3C//DTD SVG 1.1//EN" "http://www.w3.org/Graphics/SVG/1.1/DTD/svg11.dtd">
<svg:svg xmlns:svg="http://www.w3.org/2000/svg" xmlns:ink="http://example.com/ink" xmlns:xlink="http://www.w3.org/1999/xlink" viewBox='0 0 160 90' ink:version="1">
  <svg:style><![CDATA[ svg > rect { fill: #00ff00 } ]]></svg:style>
  <ink:view zoom="2"><ink:grid/></ink:view>
  <svg:defs><svg:rect id="r" width="80" height="90"/></svg:defs>
  <svg:use xlink:href="#r" fill="#ff0000"/>
  <svg:rect x="80" width="80" height="90"/>
  <svg:text>A &amp; B &lt; &#67;</svg:text>
</svg:svg>`;
  const { at, out } = await pixels({ svg: file });
  assert.deepEqual([at(80, 120), at(240, 120)], ['#ff0000', '#00ff00']);
  assert.deepEqual(out.warnings, []);
  assert.match(cleanSvg(file).body, /A &amp; B &lt; C/);
});

test('embedded PNG and JPEG pictures are drawn', async () => {
  const red = await sharp({ create: { width: 4, height: 4, channels: 3, background: '#f00' } }).png().toBuffer();
  const { at, out } = await pixels({ svg: svg(`<image width="160" height="90" preserveAspectRatio="none" xlink:href="data:image/png;base64,${red.toString('base64')}"/>`) });
  assert.equal(at(160, 120), '#ff0000');
  assert.deepEqual(out.warnings, []);
});

// ---------- what a hostile file can't do ----------

let dir: string;
let local: string;
before(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'chartbeat-svg-test-'));
  local = path.join(dir, 'secret.png');
  await sharp({ create: { width: 160, height: 90, channels: 3, background: '#000' } }).png().toFile(local);
  fs.writeFileSync(path.join(dir, 'secret.svg'), svg('<rect width="160" height="90"/>'));
});
after(() => fs.rmSync(dir, { recursive: true, force: true }));

test('pictures on the disk or the web are never read', async () => {
  const size = 'width="160" height="90"';
  const spelled = [...local].map((c) => `&#${c.charCodeAt(0)};`).join('');
  const nested = Buffer.from(svg(`<image ${size} href="${local}"/>`)).toString('base64');
  const attempts = {
    path: `<image ${size} href="${local}"/>`,
    relative: `<image ${size} href="${path.relative(process.cwd(), local)}"/>`,
    xlink: `<image ${size} xlink:href="${local}"/>`,
    'another prefix': `<image ${size} xmlns:q="http://www.w3.org/1999/xlink" q:href="${local}"/>`,
    'both spellings': `<image ${size} xlink:href="${local}" href="data:,"/>`,
    'character references': `<image ${size} href="${spelled}"/>`,
    'an SVG file': `<image ${size} href="${dir}/secret.svg"/>`,
    'an SVG inside a data URI': `<image ${size} href="data:image/svg+xml;base64,${nested}"/>`,
    'a file URL': `<image ${size} href="file://${local}"/>`,
    'a web address': `<image ${size} href="https://example.com/x.png"/>`,
    feImage: `<filter id="f"><feImage href="${local}"/></filter><rect ${size} fill="#fff" filter="url(#f)"/>`,
  };
  for (const [name, body] of Object.entries(attempts)) {
    const { dark, out } = await pixels({ svg: svg(body) });
    assert.equal(dark, 0, name);
    assert.match(out.warnings[0], /Left out \d pictures?/, name);
  }
  for (const body of [`<style>image{href:"${local}"}</style><image ${size}/>`, `<image ${size} style="href:url(${local})"/>`, `<rect ${size} fill="none" style="fill:url(${local})"/>`, `<use href="${dir}/secret.svg"/>`]) {
    assert.equal((await pixels({ svg: svg(body) })).dark, 0, body);
  }
});

test('scripts, handlers, HTML and animation are left out; a <switch> falls back to its SVG text', () => {
  const s = cleanSvg(svg(`<script>alert(1)</script><rect onclick="alert(2)" width="9" height="9"><set attributeName="fill" to="red"/></rect>
    <foreignObject><p xmlns="http://www.w3.org/1999/xhtml">three<br/></p></foreignObject>`));
  assert.doesNotMatch(s.body, /alert|onclick|<set|three|foreignObject/);
  assert.match(s.body, /<rect width="9" height="9"><\/rect>/);
  assert.match(s.warnings.join(), /foreignObject/);
  const fallback = cleanSvg(svg('<switch><foreignObject><p>html</p></foreignObject><text>plain</text></switch>'));
  assert.match(fallback.body, /plain/);
  assert.deepEqual(fallback.warnings, []);
});

test('entity definitions are refused, so none can expand', async () => {
  const bomb = `<!DOCTYPE svg [<!ENTITY a "aaaaaaaaaa"><!ENTITY b "&a;&a;&a;&a;&a;&a;&a;&a;">]>${svg('<text>&b;</text>')}`;
  await assert.rejects(render({ svg: bomb, width: 320, height: 240 }), refused('bad_svg', /DOCTYPE/));
  assert.match(cleanSvg(svg('<text>&b;</text>')).body, /&amp;b;/, 'an undefined one is plain text');
});

test('copies of copies stop at a node limit instead of filling memory', async () => {
  let defs = '<rect id="u0" width="1" height="1"/>';
  for (let i = 1; i <= 9; i++) defs += `<g id="u${i}">${`<use href="#u${i - 1}"/>`.repeat(10)}</g>`;
  await assert.rejects(render({ svg: svg(`<defs>${defs}</defs><use href="#u9"/>`), width: 320, height: 240 }), refused('bad_svg', /limit/));
  await assert.rejects(render({ svg: svg('<g>'.repeat(20000) + '</g>'.repeat(20000)), width: 320, height: 240 }), refused('bad_svg', /limit/));
});

test('embedded pictures are limited in number and in unpacked size', async () => {
  const image = (png: Buffer) => `<image width="9" height="9" href="data:image/png;base64,${png.toString('base64')}"/>`;
  await assert.rejects(render({ svg: svg(image(PNG_1PX).repeat(21)), width: 320, height: 240 }), refused('too_many_images'));
  const huge = Buffer.from(PNG_1PX);
  huge.writeUInt32BE(30000, 16); huge.writeUInt32BE(30000, 20);
  await assert.rejects(render({ svg: svg(image(huge)), width: 320, height: 240 }), refused('images_too_large'));
});

test('odd input is read in linear time', () => {
  const n = 300_000;
  const t0 = performance.now();
  for (const s of ['<svg ' + ' '.repeat(n), svg('<style>' + 'url('.repeat(n) + '</style>'), svg('<style>url(' + ' '.repeat(n) + '</style>'), svg('<style>' + 'font:'.repeat(n) + '</style>'),
    '<!--'.repeat(n), '<svg ' + 'a="1" '.repeat(n), svg('&'.repeat(n)), svg('<rect style="' + ';background:'.repeat(n / 10) + '"/>'), svg('', `viewBox="0 0 1 1" style="background:rgb(${'1'.repeat(n)}"`)]) {
    try { cleanSvg(s); } catch (e) { assert.ok(e instanceof RenderError); }
  }
  assert.ok(performance.now() - t0 < 8000, `${performance.now() - t0} ms`);
});

test('broken files are refused with the reason', () => {
  const cases: [string, RegExp][] = [
    [svg('<g><rect></g>'), /<\/g> closes <rect>/],
    [`<svg ${NS} viewBox="0 0 1 1">\n<g>`, /<g> is never closed/],
    [svg('\n<rect width=5/>'), /near line 2/],
    ['<html></html>', /starts with <html>/],
    ['', /no <svg>/],
    ['<svg xmlns="http://www.w3.org/1999/xhtml" viewBox="0 0 1 1"/>', /namespace/],
    [svg('') + svg(''), /more than one root/],
  ];
  for (const [source, why] of cases) assert.throws(() => cleanSvg(source), refused('bad_svg', why), source.slice(0, 60));
});

test('the render function answers bad SVG with an error and good SVG with its warnings', async () => {
  const log = console.log;
  console.log = () => {};
  try {
    const bad: any = await handler({ svg: '<svg', width: 320, height: 240 });
    assert.equal(bad.error, 'bad_svg');
    const good: any = await handler({ svg: svg('<image href="x.png"/>'), width: 320, height: 240, theme: 'light' });
    assert.equal(good.warnings.length, 1);
    assert.ok(good.png.length > 0);
  } finally { console.log = log; }
  await assert.rejects(render({ svg: svg(''), html: 'x', width: 320, height: 240 }), refused('bad_request'));
});

// ---------- inside HTML and Markdown ----------

test('an inline <svg> in HTML is drawn where it stands, at the size it is given', async () => {
  const count = async (html: string, width = 1000, height = 600) => {
    const { out } = await pixels({ html }, width, height);
    const { data } = await sharp(out.png).removeAlpha().raw().toBuffer({ resolveWithObject: true });
    let n = 0;
    for (let i = 0; i < data.length; i += 3) if (data[i] > 250 && data[i + 1] < 5 && data[i + 2] < 5) n++;
    return n;
  };
  const square = (attrs: string) => `<p>a</p><svg ${attrs} viewBox="0 0 10 10"><rect width="10" height="10" fill="#f00"/></svg><p>b</p>`;
  const near = (n: number, side: number) => assert.ok(Math.abs(Math.sqrt(n) - side) <= 1.5, `${Math.sqrt(n)} is not about ${side}`);
  near(await count(square('width="50" height="50"')), 50);
  near(await count(square('width="50"')), 50);
  near(await count(square('style="width:2em;height:2em"')), 40); // the base size is 600 / 30
  near(await count(square('height="2em"')), 40);
  near(await count(square('width="2em" height="2em"'), 2000, 1200), 80);
  near(await count(square('')), 360); // no size: grows to 60% of the height, like the largest picture
});

test('an inline <svg> takes the text color, and a data: SVG works as a picture in HTML and Markdown', async () => {
  const uri = `data:image/svg+xml;base64,${Buffer.from(svg(RED)).toString('base64')}`;
  for (const input of [{ html: `<img src="${uri}">` }, { markdown: `![x](${uri})` }, { html: `<img src="data:image/svg+xml,${encodeURIComponent(svg(RED))}" style="width:50%">` }]) {
    assert.equal((await pixels(input, 800, 600, 'dark')).at(60, 60), '#ff0000');
  }
  const { at } = await pixels({ html: '<div><svg viewBox="0 0 10 10" width="100" height="100"><path d="M0 0h10v10H0z" fill="currentColor"/></svg></div>' }, 800, 600, 'dark');
  assert.equal(at(60, 60), THEMES.dark.fg);
});

test('a broken inline <svg> is an error rather than a gap; text after it survives a good one', async () => {
  await assert.rejects(render({ html: '<p>x</p><svg viewBox="0 0 1 1"><path></svg>', width: 800, height: 600 }), refused('bad_svg'));
  await assert.rejects(render({ html: '<p>x</p><svg viewBox="0 0 1 1">', width: 800, height: 600 }), refused('bad_svg', /never closed/));
  const { out } = await pixels({ html: '<svg viewBox="0 0 1 1" width="5" height="5"><svg/><image href="/etc/x.png"/></svg><p>after</p>' }, 800, 600);
  assert.equal(out.warnings.length, 1);
});
