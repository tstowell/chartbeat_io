import { test } from 'node:test';
import assert from 'node:assert/strict';
import { deps, pair, OWNER, AGENT } from './helpers.ts';
import { handle as apiHandler, toRequest } from '../src/functions/api/handler.ts';
import { handle as authorizer } from '../src/functions/authorizer/handler.ts';

test('the authorizer splits keys from screen tokens by route', async () => {
  const d = deps();
  const token = await pair(d, 'tv');
  const sender = await authorizer({ routeKey: 'POST /v1/{proxy+}', headers: { authorization: `Bearer ${OWNER}` } }, d);
  assert.deepEqual(sender, { isAuthorized: true, context: { principalType: 'sender', name: 'owner' } });
  assert.equal((await authorizer({ routeKey: 'POST /v1/{proxy+}', identitySource: [`Bearer ${AGENT}`] }, d) as any).context.name, 'agent');
  assert.equal((await authorizer({ routeKey: 'GET /v1/screen/{proxy+}', headers: { authorization: `Bearer ${token}` } }, d) as any).context.name, 'tv');
  assert.equal((await authorizer({ routeKey: 'POST /v1/{proxy+}', headers: { authorization: `Bearer ${token}` } }, d)).isAuthorized, false);
  assert.equal((await authorizer({ routeKey: 'GET /v1/screen/{proxy+}', headers: { authorization: `Bearer ${OWNER}` } }, d)).isAuthorized, false);
  assert.equal((await authorizer({ routeKey: 'GET /v1/{proxy+}', headers: {} }, d)).isAuthorized, false);
  assert.equal((await authorizer({ routeKey: 'GET /v1/{proxy+}', headers: { authorization: 'Basic abc' } }, d)).isAuthorized, false);
});

const event = (method: string, path: string, opts: { body?: Buffer; type?: string; principal?: [string, string]; query?: string } = {}) => ({
  rawPath: path, rawQueryString: opts.query ?? '',
  headers: opts.type ? { 'Content-Type': opts.type } : {},
  body: opts.body?.toString('base64'), isBase64Encoded: !!opts.body,
  requestContext: { http: { method, sourceIp: '203.0.113.1' }, authorizer: opts.principal ? { lambda: { principalType: opts.principal[0], name: opts.principal[1] } } : undefined },
});

test('the API function reads payload 2.0 events, including base64 bodies', async () => {
  const r = toRequest(event('POST', '/v1/push', { body: Buffer.from('# hi'), type: 'text/markdown', principal: ['sender', 'owner'], query: 'room=a&room=b' }));
  assert.equal(r.path, '/push');
  assert.equal(r.headers['content-type'], 'text/markdown');
  assert.equal(r.body.toString(), '# hi');
  assert.deepEqual(r.principal, { type: 'sender', name: 'owner' });
  assert.deepEqual(r.query.getAll('room'), ['a', 'b']);
  assert.equal(toRequest(event('GET', '/v1/x', { principal: ['admin', 'x'] })).principal, undefined);
});

test('the API function returns JSON, PNGs as base64, and refuses a missing principal', async () => {
  const d = deps();
  const ok = await apiHandler(event('POST', '/v1/push', { body: Buffer.from('# hi'), type: 'text/markdown', principal: ['sender', 'owner'] }), d);
  assert.equal(ok.statusCode, 200);
  assert.equal(ok.headers['cache-control'], 'no-store');
  assert.equal(ok.isBase64Encoded, false);
  const png = await apiHandler(event('POST', '/v1/render', { body: Buffer.from('# hi'), type: 'text/markdown', principal: ['sender', 'owner'] }), d);
  assert.equal(png.isBase64Encoded, true);
  assert.equal(Buffer.from(png.body as string, 'base64').subarray(1, 4).toString(), 'PNG');
  const none = await apiHandler(event('GET', '/v1/screens'), d);
  assert.equal(none.statusCode, 403, 'the handler checks the principal as well as the authorizer');
  const wrong = await apiHandler(event('GET', '/v1/screens', { principal: ['screen', 'tv'] }), d);
  assert.equal(wrong.statusCode, 403);
});
