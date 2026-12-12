// Tests for the fixes from the outside review (December 2026).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { api, deps, pair, tick, PNG_1PX, OWNER, AGENT } from './helpers.ts';
import { handleApi } from '../src/core/api.ts';
import { authorize, tokenId } from '../src/core/pairing.ts';
import { sha256hex } from '../src/lib/common.ts';
import type { MemoryDeps } from '../src/lib/memory.ts';
import type { RenderRequest } from '../src/lib/types.ts';

/** Calls a screen route as if the authorizer had answered from its 5-minute cache for this token. */
async function asCachedScreen(d: MemoryDeps, name: string, token: string, method: string, path: string) {
  return handleApi(d, {
    method, path, query: new URLSearchParams(), headers: { 'content-type': 'application/json' }, body: Buffer.from('{}'),
    principal: { type: 'screen', name, tokenId: tokenId(sha256hex(token)) }, sourceIp: '203.0.113.7',
  });
}

test('a dashboard item that borrows a pushed picture can still be re-rendered after the push expires', async () => {
  const d = deps();
  const push = await api(d, 'POST', '/push', { key: OWNER, body: PNG_1PX, type: 'image/png' });
  assert.equal(push.status, 200, push.body as string);
  const put = await api(d, 'PUT', '/dashboard/chart', { key: OWNER, body: `# Sales\n\n![](img:${push.json.id})`, type: 'text/markdown' });
  assert.equal(put.status, 200, put.body as string);

  // Seven days later the push's row (TTL) and its S3 objects (lifecycle rule) are gone.
  await d.table.delete(`PUSH#${push.json.id}`, 'META');
  for (const key of [...d.store.objects.keys()]) if (key.startsWith('push/')) await d.store.delete(key);
  tick(d, 8 * 86400);

  const calls = (d.renderer as any).calls as RenderRequest[];
  const before = calls.length;
  const patch = await api(d, 'PATCH', '/dashboard/chart', { key: OWNER, body: { theme: 'light' } });
  assert.equal(patch.status, 200, patch.body as string);
  assert.equal(patch.json.version, 2);
  const last = calls.at(-1)!;
  assert.ok(calls.length > before, 'it rendered again');
  assert.equal(last.theme, 'light');
  assert.match(last.markdown!, /data:image\/(png|jpeg);base64,/, 'the picture travels inside the saved source');
  assert.doesNotMatch(last.markdown!, /img:p_/);
});

test('screen state gives staleAt in server time, so the page can tell when an item goes stale', async () => {
  const d = deps();
  const token = await pair(d, 'tv');
  await api(d, 'PUT', '/dashboard/backup?staleAfterSeconds=3600', { key: OWNER, body: '# ok', type: 'text/markdown' });
  const updatedAt = d.now();
  await api(d, 'PUT', '/dashboard/plain', { key: OWNER, body: '# ok', type: 'text/markdown' });
  const s = (await api(d, 'GET', '/screen/state', { key: token })).json;
  const byName = Object.fromEntries(s.dashboard.map((i: any) => [i.name, i]));
  assert.equal(byName.backup.staleAt, updatedAt + 3600 * 1000);
  assert.equal(byName.plain.staleAt, null);
  assert.equal(typeof s.serverTime, 'number');
});

test("a replaced screen's old token is refused even if the authorizer's cache lets it through", async () => {
  const d = deps();
  const oldToken = await pair(d, 'tv');
  assert.equal((await asCachedScreen(d, 'tv', oldToken, 'GET', '/screen/state')).status, 200);

  const start = await api(d, 'POST', '/pair/start', { body: { width: 1920, height: 1080, browser: 'NewTV' } });
  const ok = await api(d, 'POST', '/pair/approve', { key: OWNER, body: { code: start.json.userCode, number: start.json.number, name: 'tv', replace: true } });
  assert.equal(ok.status, 200, ok.body as string);
  tick(d, 5);
  const poll = await api(d, 'POST', '/pair/poll', { body: { userCode: start.json.userCode, deviceCode: start.json.deviceCode } });
  const newToken = poll.json.screenToken as string;

  for (const [method, path] of [['GET', '/screen/state'], ['POST', '/screen/ws-ticket']]) {
    const r = await asCachedScreen(d, 'tv', oldToken, method, path);
    assert.equal(r.status, 401, `${method} ${path} with the old token`);
    assert.match(String(r.body), /unpaired/);
  }
  assert.equal((await asCachedScreen(d, 'tv', newToken, 'GET', '/screen/state')).status, 200);
  // And with no token id at all, a screen principal is refused.
  const bare = await handleApi(d, { method: 'GET', path: '/screen/state', query: new URLSearchParams(), headers: {}, body: Buffer.alloc(0), principal: { type: 'screen', name: 'tv' }, sourceIp: '203.0.113.7' });
  assert.equal(bare.status, 401);
});

test('the authorizer passes the token id; a previous token can read briefly but cannot rotate', async () => {
  const d = deps({ config: { screenTokenMaxAgeDays: 30 } });
  const old = await pair(d, 'tv');
  const auth = await authorize(d, 'GET /v1/screen/{proxy+}', `Bearer ${old}`);
  assert.ok(auth.isAuthorized && auth.context.tokenId === tokenId(sha256hex(old)));
  const r = await api(d, 'POST', '/screen/rotate', { key: old, body: {} });
  assert.equal(r.status, 200, r.body as string);
  assert.equal((await asCachedScreen(d, 'tv', old, 'GET', '/screen/state')).status, 200, 'the old token still reads for 5 minutes');
  assert.equal((await asCachedScreen(d, 'tv', old, 'POST', '/screen/rotate')).status, 401, 'but cannot rotate the new token away');
  tick(d, 301);
  assert.equal((await asCachedScreen(d, 'tv', old, 'GET', '/screen/state')).status, 401);
  assert.equal((await asCachedScreen(d, 'tv', r.json.screenToken, 'GET', '/screen/state')).status, 200);
});

test('wrong numbers sent in parallel cannot get past the limit', async () => {
  const d = deps();
  const start = await api(d, 'POST', '/pair/start', { body: { width: 1920, height: 1080, browser: 'T' } });
  const wrongNumber = start.json.number === 10 ? 11 : 10;
  const guesses = await Promise.all(Array.from({ length: 6 }, () =>
    api(d, 'POST', '/pair/approve', { key: AGENT, body: { code: start.json.userCode, number: wrongNumber, name: 'tv' } })));
  const codes = guesses.map((g) => g.json.error);
  assert.ok(codes.filter((c) => c === 'wrong_number').length <= 2, codes.join(','));
  assert.equal(codes.filter((c) => c === 'pairing_ended').length, 1, codes.join(','));
  // The pairing is gone, so even the right number now fails.
  const right = await api(d, 'POST', '/pair/approve', { key: AGENT, body: { code: start.json.userCode, number: start.json.number, name: 'tv' } });
  assert.equal(right.status, 404);
  assert.equal(d.alerts.messages.filter((m) => /ended after wrong numbers/.test(m.subject)).length, 1);
});

test('two pushes at the same moment from one key: only one gets through', async () => {
  const d = deps();
  const [a, b] = await Promise.all([
    api(d, 'POST', '/push', { key: OWNER, body: 'a', type: 'text/markdown' }),
    api(d, 'POST', '/push', { key: OWNER, body: 'b', type: 'text/markdown' }),
  ]);
  assert.deepEqual([a.status, b.status].sort(), [200, 429]);
});

test('two updates to one dashboard item at the same moment cannot both claim a version', async () => {
  const d = deps();
  await api(d, 'PUT', '/dashboard/w', { key: OWNER, body: '# one', type: 'text/markdown' });
  const [a, b] = await Promise.all([
    api(d, 'PUT', '/dashboard/w', { key: OWNER, body: '# two', type: 'text/markdown' }),
    api(d, 'PUT', '/dashboard/w', { key: AGENT, body: '# three', type: 'text/markdown' }),
  ]);
  assert.deepEqual([a.status, b.status].sort(), [200, 409]);
  const list = await api(d, 'GET', '/dashboard', { key: OWNER });
  assert.equal(list.json.items[0].version, 2);
});

test('the old OAuth sign-out route is gone', async () => {
  const d = deps();
  assert.equal((await api(d, 'DELETE', '/mcp/tokens', { key: OWNER })).status, 404);
});
