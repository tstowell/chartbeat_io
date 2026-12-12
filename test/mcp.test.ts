import { test } from 'node:test';
import assert from 'node:assert/strict';
import { deps, pair, PNG_1PX, OWNER, AGENT } from './helpers.ts';
import { handleRpc, TOOLS } from '../src/core/mcp.ts';
import { handle as handler } from '../src/functions/mcp/handler.ts';
import type { MemoryDeps } from '../src/lib/memory.ts';

const who = { type: 'sender' as const, name: 'agent' };
const rpc = async (d: MemoryDeps, method: string, params?: unknown, id: number | null = 1) =>
  handleRpc(d, who, JSON.stringify({ jsonrpc: '2.0', ...(id === null ? {} : { id }), method, params })) as Promise<any>;
const call = async (d: MemoryDeps, name: string, args: unknown) => (await rpc(d, 'tools/call', { name, arguments: args })).result;

test('initialize, ping and the ten tools', async () => {
  const d = deps();
  const init = await rpc(d, 'initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '1' } });
  assert.equal(init.result.protocolVersion, '2025-06-18');
  assert.equal(init.result.serverInfo.name, 'chartbeat');
  assert.ok(init.result.capabilities.tools);
  const unknown = await rpc(d, 'initialize', { protocolVersion: '1999-01-01' });
  assert.equal(unknown.result.protocolVersion, '2025-11-25', 'an unknown version gets the newest');
  assert.deepEqual((await rpc(d, 'ping')).result, {});
  const list = (await rpc(d, 'tools/list')).result.tools;
  assert.equal(list.length, 10);
  assert.deepEqual(list.map((t: any) => t.name).sort(), ['dismiss_alert', 'list_dashboard_items', 'list_rooms', 'list_screens', 'move_screen',
    'pair_screen', 'push_alert', 'remove_dashboard_item', 'set_dashboard_item', 'unpair_screen']);
  for (const t of TOOLS) assert.equal(t.inputSchema.type, 'object', t.name);
});

test('push_alert defaults to warning, and a plain push is one argument away', async () => {
  const d = deps();
  const a = await call(d, 'push_alert', { markdown: '# Disk full', title: 'Alert' });
  assert.ok(!a.isError, JSON.stringify(a));
  assert.equal(a.structuredContent.priority, 'warning');
  d.clock.t += 2000;
  const p = await call(d, 'push_alert', { markdown: 'fyi', priority: 'info' });
  assert.equal(p.structuredContent.priority, 'info');
  d.clock.t += 2000;
  const img = await call(d, 'push_alert', { image: PNG_1PX.toString('base64') });
  assert.ok(!img.isError, JSON.stringify(img));
  const dismissed = await call(d, 'dismiss_alert', { id: a.structuredContent.id });
  assert.deepEqual(dismissed.structuredContent.dismissed, [a.structuredContent.id]);
});

test('tool errors come back as isError results, not protocol errors', async () => {
  const d = deps();
  const none = await call(d, 'push_alert', {});
  assert.equal(none.isError, true);
  const big = await call(d, 'push_alert', { markdown: 'x'.repeat(20 * 1024 + 1) });
  assert.equal(big.isError, true);
  assert.match(big.content[0].text, /too_large/);
  const room = await call(d, 'push_alert', { markdown: 'x', rooms: ['nowhere'] });
  assert.match(room.content[0].text, /unknown_room/);
  const bad = await rpc(d, 'tools/call', { name: 'rm_rf', arguments: {} });
  assert.ok(bad.error || bad.result.isError);
});

test('dashboard, rooms, screens and pairing tools', async () => {
  const d = deps();
  await pair(d, 'tv');
  const set = await call(d, 'set_dashboard_item', { name: 'weather', markdown: '# Sun', title: 'Weather' });
  assert.equal(set.structuredContent.created, true);
  const patch = await call(d, 'set_dashboard_item', { name: 'weather', order: 5 });
  assert.equal(patch.structuredContent.order, 5);
  assert.equal(patch.structuredContent.title, 'Weather');
  assert.equal((await call(d, 'list_dashboard_items', {})).structuredContent.items.length, 1);
  assert.equal((await call(d, 'remove_dashboard_item', { name: 'weather' })).structuredContent.removed, 'weather');
  assert.deepEqual((await call(d, 'list_rooms', {})).structuredContent.rooms.map((r: any) => r.name), ['main']);
  assert.equal((await call(d, 'list_screens', {})).structuredContent.screens[0].name, 'tv');
  assert.equal((await call(d, 'move_screen', { screen: 'tv', room: 'nope' })).isError, true);
  const p = await call(d, 'pair_screen', { code: '0000-0000', number: 11, name: 'x' });
  assert.equal(p.isError, true);
  assert.equal((await call(d, 'unpair_screen', { screen: 'tv' })).structuredContent.unpaired, 'tv');
});

test('JSON-RPC edges: notifications, batches, parse errors, unknown methods', async () => {
  const d = deps();
  assert.equal(await rpc(d, 'notifications/initialized', undefined, null), undefined);
  const batch = await handleRpc(d, who, JSON.stringify([{ jsonrpc: '2.0', id: 1, method: 'ping' }, { jsonrpc: '2.0', id: 2, method: 'tools/list' }])) as any[];
  assert.equal(batch.length, 2);
  assert.equal(((await handleRpc(d, who, '{nope')) as any).error.code, -32700);
  assert.equal((await rpc(d, 'resources/list')).error.code, -32601);
});

const ev = (method: string, opts: { key?: string; body?: string; path?: string } = {}) => ({
  rawPath: opts.path ?? '/mcp', headers: opts.key ? { Authorization: `Bearer ${opts.key}` } : {},
  body: opts.body, requestContext: { http: { method, sourceIp: '203.0.113.9' } },
});

test('the MCP function checks the key, answers POST only, and 202s notifications', async () => {
  const d = deps();
  const no = await handler(ev('POST', { body: '{}' }), d);
  assert.equal(no.statusCode, 401);
  assert.match(no.headers['www-authenticate'], /Bearer/);
  assert.equal((await handler(ev('POST', { key: 'wrong-key-0123456789abcdef', body: '{}' }), d)).statusCode, 401);
  const get = await handler(ev('GET', { key: OWNER }), d);
  assert.equal(get.statusCode, 405);
  assert.equal(get.headers.allow, 'POST');
  assert.equal((await handler(ev('POST', { key: OWNER, path: '/other' }), d)).statusCode, 404);
  const n = await handler(ev('POST', { key: AGENT, body: '{"jsonrpc":"2.0","method":"notifications/initialized"}' }), d);
  assert.equal(n.statusCode, 202);
  const ok = await handler(ev('POST', { key: AGENT, body: '{"jsonrpc":"2.0","id":7,"method":"tools/list"}' }), d);
  assert.equal(ok.statusCode, 200);
  assert.equal(JSON.parse(ok.body).id, 7);
});

test('an MCP 401 logs whether the header came and had the Bearer prefix, never its value', async () => {
  const d = deps();
  const logs: Array<Record<string, unknown>> = [];
  d.log = (_msg: string, data?: Record<string, unknown>) => { logs.push(data ?? {}); };
  const at = (headers: Record<string, string>) => ({ rawPath: '/mcp', headers, body: '{}', requestContext: { http: { method: 'POST', sourceIp: '203.0.113.9' } } });
  await handler(at({}), d);
  await handler(at({ Authorization: 'not-a-bearer-0123456789abcdef' }), d);
  await handler(at({ Authorization: 'Bearer wrong-key-0123456789abcdef' }), d);
  assert.deepEqual(logs.map((l) => l.header), ['missing', 'no-bearer-prefix', 'bearer']);
  assert.ok(!JSON.stringify(logs).includes('0123456789abcdef'), 'no part of the header value is logged');
});
