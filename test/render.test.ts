// Renders with the real renderer (satori + resvg, bundled fonts). Slower than the other tests.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { render, RenderError } from '../src/render/renderer.ts';
import { parseHtml, parseStyle } from '../src/render/html.ts';
import { PNG_1PX } from './helpers.ts';

const size = (png: Buffer) => ({ w: png.readUInt32BE(16), h: png.readUInt32BE(20) });
const sample = readFileSync(new URL('./fixtures/sample.md', import.meta.url), 'utf8');

test('the sample renders at 1080p and 4K, both themes, without truncation', async () => {
  for (const [width, height, theme] of [[1920, 1080, 'dark'], [1920, 1080, 'light'], [3840, 2160, 'dark']] as const) {
    const out = await render({ markdown: sample, width, height, theme });
    assert.deepEqual(size(out.png), { w: width, h: height });
    assert.equal(out.truncated, false, `${width}x${height} ${theme}`);
    assert.ok(out.png.length < 4 * 1024 * 1024);
  }
});

test('a long document shrinks, then is cut with a marker', async () => {
  const long = Array.from({ length: 120 }, (_, i) => `- line ${i} with some words to fill the width of the column`).join('\n');
  const out = await render({ markdown: `# Long\n\n${long}`, width: 1280, height: 720, theme: 'dark' });
  assert.equal(out.truncated, true);
  assert.equal(out.scale, 0.6);
  assert.deepEqual(size(out.png), { w: 1280, h: 720 });
});

test('a short note stays at full size', async () => {
  const out = await render({ markdown: '# Build green\n\nAll 312 tests passed.', width: 1920, height: 1080, theme: 'dark' });
  assert.equal(out.scale, 1);
  assert.equal(out.truncated, false);
});

test('data images are drawn; remote images are never fetched', async () => {
  const data = `data:image/png;base64,${PNG_1PX.toString('base64')}`;
  const original = globalThis.fetch;
  let fetched = 0;
  globalThis.fetch = (async () => { fetched++; throw new Error('no network'); }) as typeof fetch;
  try {
    const out = await render({ markdown: `![dot](${data})\n\n![remote](https://example.com/x.png)`, width: 800, height: 600, theme: 'light' });
    assert.deepEqual(size(out.png), { w: 800, h: 600 });
    const html = await render({ html: '<img src="https://example.com/y.png"><p>hi</p>', width: 800, height: 600 });
    assert.ok(html.png.length > 0);
  } finally { globalThis.fetch = original; }
  assert.equal(fetched, 0);
});

test('HTML: scripts, styles and remote URLs in CSS are dropped', () => {
  const nodes = parseHtml('<div style="color:red;background:url(https://x/y.png)">a<script>alert(1)</script><style>p{}</style><iframe src="x"></iframe></div>');
  const text = JSON.stringify(nodes);
  assert.ok(!text.includes('alert'));
  assert.ok(!text.includes('iframe'));
  assert.deepEqual(parseStyle('color:red;background:url(https://x/y.png);background-image:url(x);width:expression(1)'), { color: 'red' });
});

test('limits: too many images, bad sizes, too much input', async () => {
  const data = `data:image/png;base64,${PNG_1PX.toString('base64')}`;
  const six = Array.from({ length: 6 }, () => `![x](${data})`).join('\n\n');
  await assert.rejects(render({ markdown: six, width: 800, height: 600 }), (e) => e instanceof RenderError && e.code === 'too_many_images');
  await assert.rejects(render({ markdown: 'x', width: 50, height: 600 }), RenderError);
  await assert.rejects(render({ markdown: 'x', width: 8000, height: 600 }), RenderError);
  await assert.rejects(render({ markdown: 'x'.repeat(5 * 1024 * 1024), width: 800, height: 600 }), RenderError);
  await assert.rejects(render({ width: 800, height: 600 } as any), RenderError);
});
