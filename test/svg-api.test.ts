// SVG through the API and the MCP tools, with the stand-in renderer.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { api, deps, pair, tick, OWNER } from './helpers.ts';
import { handleRpc } from '../src/core/mcp.ts';
import { MAX_SVG, pickImage } from '../src/core/content.ts';
import { LambdaRenderer } from '../src/lib/aws.ts';
import { HttpError } from '../src/lib/errors.ts';
import { FakeRenderer } from '../src/lib/memory.ts';

const SVG = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 9"><path d="M0 0h16v9"/></svg>';
const TYPE = 'image/svg+xml';

test('an SVG is drawn once per screen size, on white unless a theme is asked for', async () => {
  const d = deps();
  await pair(d, 'tv', { width: 3840, height: 2160, ip: '203.0.113.1' });
  await pair(d, 'phone', { width: 1206, height: 2142, ip: '203.0.113.2' });
  const calls = (d.renderer as FakeRenderer).calls;
  const put = await api(d, 'PUT', '/dashboard/part', { key: OWNER, body: SVG, type: TYPE });
  assert.equal(put.status, 200, put.body as string);
  assert.equal(put.json.kind, 'svg');
  assert.ok(!('warnings' in put.json));
  assert.deepEqual(calls.map((c) => `${c.width}x${c.height} ${c.theme}`).sort(), ['1206x2142 light', '3840x2160 light']);
  assert.ok(calls.every((c) => c.svg === SVG && c.html === undefined));
  // A theme change draws it again from the saved file.
  const patch = await api(d, 'PATCH', '/dashboard/part', { key: OWNER, body: { theme: 'dark' } });
  assert.equal(patch.status, 200, patch.body as string);
  assert.deepEqual([calls.at(-1)!.theme, calls.at(-1)!.svg], ['dark', SVG]);
});

test('a dark screen gets the drawing made for its own shape, not another of the same area', () => {
  const images = { '1080x1920-light': 'portrait', '1920x1080-light': 'landscape' };
  assert.equal(pickImage(images, { width: 1920, height: 1080, theme: 'dark' }), 'landscape');
  assert.equal(pickImage(images, { width: 1080, height: 1920, theme: 'dark' }), 'portrait');
});

test('an SVG sent without a content type is recognized; other XML is not', async () => {
  const d = deps();
  for (const [body, status] of [[`<?xml version="1.0"?>\n<!-- a > b -->\n<!DOCTYPE svg>\n${SVG}`, 200], ['<html><svg></svg></html>', 415], ['<!-- ' + ' <!-- -->'.repeat(2000), 415], ['<svgx/>', 415]] as const) {
    const r = await api(d, 'POST', '/push', { key: OWNER, body: Buffer.from(body), type: 'application/octet-stream' });
    assert.equal(r.status, status, body.slice(0, 40));
    tick(d, 3);
  }
});

test('too large, compressed and wrongly encoded files are refused with a reason', async () => {
  const d = deps();
  const cases: [Buffer, number, RegExp][] = [
    [Buffer.alloc(MAX_SVG + 1, 'x'), 413, /2 MB/],
    [Buffer.from([0x1f, 0x8b, 8, 0]), 415, /svgz/],
    [Buffer.from(SVG.replace('<path', '\xe9<path'), 'latin1'), 422, /UTF-8/],
    [Buffer.from(SVG.replace('<path', '\x01<path')), 422, /control characters/],
  ];
  for (const [body, status, why] of cases) {
    const r = await api(d, 'PUT', '/dashboard/x', { key: OWNER, body, type: TYPE });
    assert.equal(r.status, status);
    assert.match(r.json.message, why);
  }
  assert.equal((d.renderer as FakeRenderer).calls.length, 0);
});

test('warnings reach the sender once, however many sizes are drawn', async () => {
  const warn = 'Left out ⌀';
  const d = deps({ renderer: { render: async () => ({ png: FakeRenderer.PNG, truncated: false, warnings: [warn] }) } });
  await pair(d, 'a', { width: 800, height: 600, ip: '203.0.113.1' });
  await pair(d, 'b', { width: 900, height: 600, ip: '203.0.113.2' });
  assert.deepEqual((await api(d, 'POST', '/push', { key: OWNER, body: SVG, type: TYPE })).json.warnings, [warn]);
  assert.deepEqual((await api(d, 'PUT', '/dashboard/x', { key: OWNER, body: SVG, type: TYPE })).json.warnings, [warn]);
  const preview = await api(d, 'POST', '/render?size=1920x1080', { key: OWNER, body: SVG, type: TYPE });
  assert.equal(preview.status, 200);
  assert.equal(decodeURIComponent(preview.headers['x-chartbeat-warnings']), warn);
});

test('the MCP tools take svg', async () => {
  const d = deps();
  const call = async (name: string, args: unknown) =>
    ((await handleRpc(d, { type: 'sender', name: 'agent' }, JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }))) as any).result;
  const set = await call('set_dashboard_item', { name: 'part', svg: SVG });
  assert.equal(set.structuredContent.kind, 'svg', JSON.stringify(set));
  assert.ok(!(await call('push_alert', { svg: SVG })).isError);
  assert.match((await call('push_alert', { svg: SVG, html: '<p>x</p>' })).content[0].text, /only one/);
  assert.match((await call('push_alert', { svg: 'x'.repeat(MAX_SVG + 1) })).content[0].text, /too_large/);
});

test('a drawing that runs out of time is refused, not reported as a server fault to retry', async () => {
  const r = new LambdaRenderer('chartbeat-render');
  const answer = (errorMessage: string) => { r.lambda = { send: async () => ({ FunctionError: 'Unhandled', Payload: Buffer.from(JSON.stringify({ errorMessage })) }) } as any; };
  const status = async (req: object) => r.render({ width: 1, height: 1, theme: 'light', ...req }).then(() => 0, (e: HttpError) => e.status);
  answer('2026-12-24T00:00:00Z 1 Task timed out after 10.00 seconds');
  assert.equal(await status({ svg: SVG }), 422);
  assert.equal(await status({ markdown: 'x' }), 502);
  answer('RequestId: 1 Error: Runtime exited with error: signal: killed');
  assert.equal(await status({ svg: SVG }), 422);
  answer('Cannot find module');
  assert.equal(await status({ svg: SVG }), 502);
});
