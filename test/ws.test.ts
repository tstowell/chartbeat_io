import { test } from 'node:test';
import assert from 'node:assert/strict';
import { api, connect, deps, pair, tick, OWNER } from './helpers.ts';
import { handle as ws } from '../src/functions/ws/handler.ts';

test('a ticket opens one connection and cannot be used twice or late', async () => {
  const d = deps();
  const token = await pair(d, 'tv');
  const t = (await api(d, 'POST', '/screen/ws-ticket', { key: token, body: { width: 1280, height: 720 } })).json;
  assert.equal(t.expiresIn, 60);
  assert.equal((await ws({ requestContext: { routeKey: '$connect', connectionId: 'a' }, queryStringParameters: { ticket: t.ticket } }, d)).statusCode, 200);
  assert.equal((await ws({ requestContext: { routeKey: '$connect', connectionId: 'b' }, queryStringParameters: { ticket: t.ticket } }, d)).statusCode, 401);
  const late = (await api(d, 'POST', '/screen/ws-ticket', { key: token, body: {} })).json;
  tick(d, 61);
  assert.equal((await ws({ requestContext: { routeKey: '$connect', connectionId: 'c' }, queryStringParameters: { ticket: late.ticket } }, d)).statusCode, 401);
  assert.equal((await ws({ requestContext: { routeKey: '$connect', connectionId: 'd' } }, d)).statusCode, 401);
  const screens = (await api(d, 'GET', '/screens', { key: OWNER })).json.screens;
  assert.equal(screens[0].width, 1280, 'the ticket call updates the screen size');
});

test('at most 3 connections per screen; disconnect frees a place', async () => {
  const d = deps();
  const token = await pair(d, 'tv');
  const ids = [await connect(d, token), await connect(d, token), await connect(d, token)];
  await assert.rejects(connect(d, token), /connect failed 429/);
  assert.equal((await ws({ requestContext: { routeKey: '$disconnect', connectionId: ids[0] } }, d)).statusCode, 200);
  await connect(d, token);
  assert.equal((await ws({ requestContext: { routeKey: '$disconnect', connectionId: 'never-seen' } }, d)).statusCode, 200);
});

test('ping is accepted with no reply; unknown actions get 400', async () => {
  const d = deps();
  assert.equal((await ws({ requestContext: { routeKey: 'ping', connectionId: 'x' }, body: '{"action":"ping"}' }, d)).statusCode, 200);
  assert.equal(d.sockets.sent.length, 0);
  assert.equal((await ws({ requestContext: { routeKey: '$default', connectionId: 'x' } }, d)).statusCode, 400);
});

test('a gone connection is dropped when a send fails', async () => {
  const d = deps();
  const token = await pair(d, 'tv');
  const conn = await connect(d, token);
  d.sockets.gone.add(conn);
  const r = await api(d, 'POST', '/push', { key: OWNER, body: 'x', type: 'text/markdown' });
  assert.equal(r.json.screens, 0);
  assert.equal((await api(d, 'GET', '/screens', { key: OWNER })).json.screens[0].connected, false);
});

test('events reach only screens in the rooms named', async () => {
  const d = deps();
  await api(d, 'PUT', '/rooms/office', { key: OWNER, body: {} });
  const a = await connect(d, await pair(d, 'a'));
  const b = await connect(d, await pair(d, 'b', { room: 'office', ip: '198.51.100.4' }));
  await api(d, 'POST', '/push?room=office', { key: OWNER, body: 'x', type: 'text/markdown' });
  assert.equal(d.sockets.to(a).length, 0);
  assert.equal((d.sockets.to(b)[0] as any).type, 'push');
  await api(d, 'PUT', '/dashboard/w?room=main', { key: OWNER, body: 'x', type: 'text/markdown' });
  assert.equal((d.sockets.to(a)[0] as any).type, 'dashboard');
  assert.equal(d.sockets.to(b).length, 1);
  await api(d, 'POST', '/screens/command', { key: OWNER, body: { action: 'next' } });
  assert.deepEqual(d.sockets.to(a).at(-1), { type: 'command', action: 'next' });
  assert.deepEqual(d.sockets.to(b).at(-1), { type: 'command', action: 'next' });
});
