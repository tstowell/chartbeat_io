import { test } from 'node:test';
import assert from 'node:assert/strict';
import { api, deps, pair, OWNER } from './helpers.ts';
import { MAX_RENDERS, RENDER_PARALLEL, pickImage } from '../src/core/content.ts';
import { FakeRenderer } from '../src/lib/memory.ts';
import type { RenderRequest } from '../src/lib/types.ts';

// The four screens in one room at four sizes: a phone, a 1080p monitor, a 4K TV and an iPad.
const HOME = [['iphone', 1206, 2142], ['office', 1920, 1080], ['screen-2', 3840, 2160], ['screen-3', 2160, 1556]] as const;

test('a dashboard item is drawn at every paired size in the room, connected or not', async () => {
  const d = deps();
  let ip = 1;
  for (const [name, width, height] of HOME) await pair(d, name, { width, height, ip: `203.0.113.${ip++}` });
  const r = await api(d, 'PUT', '/dashboard/news', { key: OWNER, body: '# News', type: 'text/markdown' });
  assert.equal(r.status, 200, r.body as string);
  const sizes = (d.renderer as FakeRenderer).calls.map((c) => `${c.width}x${c.height}`).sort();
  assert.deepEqual(sizes, HOME.map(([, w, h]) => `${w}x${h}`).sort());
  const row = await d.table.get('DASH#news', 'META');
  for (const [, width, height] of HOME) {
    assert.equal(pickImage(row!.images, { width, height, theme: 'dark' }), `dash/news/1-${width}x${height}-dark.png`);
  }
});

test(`more distinct sizes than ${MAX_RENDERS} keeps the most common ones`, async () => {
  const d = deps();
  const n = MAX_RENDERS + 2;
  // One size shared by two screens, then one screen each at n - 1 other sizes.
  await pair(d, 'a-twin', { width: 1000, height: 700, ip: '198.51.100.1' });
  await pair(d, 'b-twin', { width: 1000, height: 700, ip: '198.51.100.2' });
  for (let i = 0; i < n - 1; i++) await pair(d, `solo-${i}`, { width: 1100 + i * 10, height: 700, ip: `198.51.100.${10 + i}` });
  await api(d, 'PUT', '/dashboard/news', { key: OWNER, body: '# News', type: 'text/markdown' });
  const calls = (d.renderer as FakeRenderer).calls;
  assert.equal(calls.length, MAX_RENDERS);
  assert.ok(calls.some((c) => c.width === 1000), 'the shared size is kept');
});

test(`renders for one update run at most ${RENDER_PARALLEL} at a time and all land`, async () => {
  let inFlight = 0, most = 0;
  const calls: RenderRequest[] = [];
  const slow = {
    async render(req: RenderRequest) {
      calls.push(req);
      inFlight++; most = Math.max(most, inFlight);
      await new Promise((r) => setTimeout(r, 5));
      inFlight--;
      return { png: FakeRenderer.PNG, truncated: req.width === 1206 };
    },
  };
  const d = deps({ renderer: slow });
  let ip = 1;
  for (const [name, width, height] of HOME) await pair(d, name, { width, height, ip: `203.0.113.${ip++}` });
  const r = await api(d, 'PUT', '/dashboard/news', { key: OWNER, body: '# News', type: 'text/markdown' });
  assert.equal(r.status, 200);
  assert.equal(most, RENDER_PARALLEL);
  assert.equal(calls.length, HOME.length);
  assert.equal(r.json.truncated, true, 'one truncated size marks the item truncated');
  const row = await d.table.get('DASH#news', 'META');
  assert.equal(Object.keys(row!.images).length, HOME.length);
});
