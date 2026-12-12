import { test } from 'node:test';
import assert from 'node:assert/strict';
import { api, connect, deps, pair, tick, OWNER, AGENT } from './helpers.ts';

test('a screen pairs in one step and gets a token it can use', async () => {
  const d = deps();
  const start = await api(d, 'POST', '/pair/start', { body: { width: 3840, height: 2160, browser: 'Chromium' } });
  assert.equal(start.status, 200);
  assert.match(start.json.userCode, /^\d{4}-\d{4}$/);
  assert.ok(start.json.number >= 10 && start.json.number <= 99);
  assert.equal(start.json.expiresIn, 600);
  assert.equal(start.json.interval, 5);

  const list = await api(d, 'GET', '/pair', { key: OWNER });
  assert.equal(list.json.pairings.length, 1);
  assert.equal(list.json.pairings[0].width, 3840);
  assert.equal(list.json.pairings[0].number, undefined, 'the number is never listed');

  tick(d, 5);
  const pending = await api(d, 'POST', '/pair/poll', { body: { userCode: start.json.userCode, deviceCode: start.json.deviceCode } });
  assert.equal(pending.status, 400);
  assert.equal(pending.json.error, 'authorization_pending');

  const ok = await api(d, 'POST', '/pair/approve', { key: AGENT, body: { code: start.json.userCode.replace('-', ' '), number: start.json.number, name: 'living-room-tv', title: 'Living room TV' } });
  assert.equal(ok.status, 200, ok.body as string);
  assert.equal(ok.json.room, 'main');
  assert.equal(ok.json.width, 3840);
  assert.ok(d.alerts.messages.some((m) => /living-room-tv paired/.test(m.subject) && /agent key/.test(m.message)), 'pairing emails the owner, naming the key');

  tick(d, 5);
  const got = await api(d, 'POST', '/pair/poll', { body: { userCode: start.json.userCode, deviceCode: start.json.deviceCode } });
  assert.equal(got.status, 200);
  assert.match(got.json.screenToken, /^living-room-tv\./);
  assert.equal(got.json.title, 'Living room TV');

  const again = await api(d, 'POST', '/pair/poll', { body: { userCode: start.json.userCode, deviceCode: start.json.deviceCode } });
  assert.equal(again.json.error, 'expired_token', 'the token is handed over once');

  const state = await api(d, 'GET', '/screen/state', { key: got.json.screenToken });
  assert.equal(state.status, 200);
  assert.equal(state.json.name, 'living-room-tv');
  assert.equal(state.json.rotateSeconds, 30);
});

test('polling faster than every 5 seconds gets slow_down', async () => {
  const d = deps();
  const s = (await api(d, 'POST', '/pair/start', { body: {} })).json;
  await api(d, 'POST', '/pair/poll', { body: { userCode: s.userCode, deviceCode: s.deviceCode } });
  tick(d, 1);
  const fast = await api(d, 'POST', '/pair/poll', { body: { userCode: s.userCode, deviceCode: s.deviceCode } });
  assert.equal(fast.json.error, 'slow_down');
  const wrong = await api(d, 'POST', '/pair/poll', { body: { userCode: s.userCode, deviceCode: 'x'.repeat(43) } });
  assert.equal(wrong.json.error, 'access_denied');
});

test('the code expires after 10 minutes', async () => {
  const d = deps();
  const s = (await api(d, 'POST', '/pair/start', { body: {} })).json;
  tick(d, 601);
  const r = await api(d, 'POST', '/pair/approve', { key: OWNER, body: { code: s.userCode, number: s.number, name: 'tv' } });
  assert.equal(r.status, 404);
  const poll = await api(d, 'POST', '/pair/poll', { body: { userCode: s.userCode, deviceCode: s.deviceCode } });
  assert.equal(poll.json.error, 'expired_token');
});

test('three wrong numbers end the pairing and email the owner', async () => {
  const d = deps();
  const s = (await api(d, 'POST', '/pair/start', { body: {} })).json;
  const bad = s.number === 99 ? 10 : s.number + 1;
  const r1 = await api(d, 'POST', '/pair/approve', { key: OWNER, body: { code: s.userCode, number: bad, name: 'tv' } });
  assert.equal(r1.status, 409);
  assert.equal(r1.json.error, 'wrong_number');
  assert.equal(r1.json.triesLeft, 2);
  await api(d, 'POST', '/pair/approve', { key: OWNER, body: { code: s.userCode, number: bad, name: 'tv' } });
  const r3 = await api(d, 'POST', '/pair/approve', { key: OWNER, body: { code: s.userCode, number: bad, name: 'tv' } });
  assert.equal(r3.json.error, 'pairing_ended');
  const r4 = await api(d, 'POST', '/pair/approve', { key: OWNER, body: { code: s.userCode, number: s.number, name: 'tv' } });
  assert.equal(r4.status, 404, 'the right number no longer works');
  assert.ok(d.alerts.messages.some((m) => /wrong numbers/.test(m.subject)));
  const poll = await api(d, 'POST', '/pair/poll', { body: { userCode: s.userCode, deviceCode: s.deviceCode } });
  assert.equal(poll.json.error, 'expired_token', 'the screen starts over');
});

test('the wrong-number cap follows pairNumberMaxTries', async () => {
  const d = deps({ config: { pairNumberMaxTries: 1 } });
  const s = (await api(d, 'POST', '/pair/start', { body: {} })).json;
  const r = await api(d, 'POST', '/pair/approve', { key: OWNER, body: { code: s.userCode, number: s.number === 99 ? 10 : s.number + 1, name: 'tv' } });
  assert.equal(r.json.error, 'pairing_ended');
});

test('five unknown codes lock approval for 10 minutes', async () => {
  const d = deps();
  for (let i = 0; i < 5; i++) {
    const r = await api(d, 'POST', '/pair/approve', { key: OWNER, body: { code: `1234567${i}`, number: 42, name: 'tv' } });
    assert.equal(r.status, 404);
  }
  const s = (await api(d, 'POST', '/pair/start', { body: {}, ip: '198.51.100.1' })).json;
  const locked = await api(d, 'POST', '/pair/approve', { key: OWNER, body: { code: s.userCode, number: s.number, name: 'tv' } });
  assert.equal(locked.status, 423);
  assert.ok(d.alerts.messages.some((m) => /locked/.test(m.subject)));
  tick(d, 601);
  const s2 = (await api(d, 'POST', '/pair/start', { body: {}, ip: '198.51.100.2' })).json;
  const ok = await api(d, 'POST', '/pair/approve', { key: OWNER, body: { code: s2.userCode, number: s2.number, name: 'tv' } });
  assert.equal(ok.status, 200);
});

test('pair/start is capped per address and in total', async () => {
  const d = deps();
  for (let i = 0; i < 5; i++) assert.equal((await api(d, 'POST', '/pair/start', { body: {}, ip: '192.0.2.1' })).status, 200);
  const sixth = await api(d, 'POST', '/pair/start', { body: {}, ip: '192.0.2.1' });
  assert.equal(sixth.status, 429);
  assert.equal(sixth.json.error, 'rate_limited', 'the per-address limit');
  assert.equal(sixth.headers['Retry-After'], '60');
  for (let i = 0; i < 15; i++) await api(d, 'POST', '/pair/start', { body: {}, ip: `192.0.2.${10 + i}` });
  const over = await api(d, 'POST', '/pair/start', { body: {}, ip: '192.0.2.200' });
  assert.equal(over.status, 429, 'at most 20 waiting');
  assert.equal(over.json.error, 'too_many_waiting', 'a different code, so the page can say which limit it hit');
});

test('names are unique unless replace, and rooms must exist', async () => {
  const d = deps();
  await pair(d, 'kitchen');
  const s = (await api(d, 'POST', '/pair/start', { body: {}, ip: '198.51.100.9' })).json;
  const dup = await api(d, 'POST', '/pair/approve', { key: OWNER, body: { code: s.userCode, number: s.number, name: 'kitchen' } });
  assert.equal(dup.status, 409);
  assert.equal(dup.json.error, 'name_taken');
  const room = await api(d, 'POST', '/pair/approve', { key: OWNER, body: { code: s.userCode, number: s.number, name: 'other', room: 'nope' } });
  assert.equal(room.status, 409);
  assert.equal(room.json.error, 'unknown_room');
  assert.deepEqual(room.json.rooms, ['main']);
  const rep = await api(d, 'POST', '/pair/approve', { key: OWNER, body: { code: s.userCode, number: s.number, name: 'kitchen', replace: true } });
  assert.equal(rep.status, 200);
  assert.equal(rep.json.replaced, true);
});

test('an approval whose screen never collects its token is removed, with an email', async () => {
  const d = deps();
  const s = (await api(d, 'POST', '/pair/start', { body: {} })).json;
  await api(d, 'POST', '/pair/approve', { key: OWNER, body: { code: s.userCode, number: s.number, name: 'ghost' } });
  tick(d, 700);
  await api(d, 'GET', '/pair', { key: OWNER });
  const screens = await api(d, 'GET', '/screens', { key: OWNER });
  assert.equal(screens.json.screens.length, 0);
  assert.ok(d.alerts.messages.some((m) => /ghost expired/.test(m.subject)));
});

test('keys and screen tokens never stand in for each other', async () => {
  const d = deps();
  const token = await pair(d, 'tv');
  assert.equal((await api(d, 'POST', '/push', { key: token, body: 'hi', type: 'text/markdown' })).status, 403);
  assert.equal((await api(d, 'GET', '/screens', { key: token })).status, 403);
  assert.equal((await api(d, 'GET', '/screen/state', { key: OWNER })).status, 403);
  assert.equal((await api(d, 'POST', '/screen/ws-ticket', { key: AGENT, body: {} })).status, 403);
  assert.equal((await api(d, 'GET', '/screens', { key: 'not-a-real-key-at-all' })).status, 403);
  assert.equal((await api(d, 'GET', '/screens', {})).status, 403);
  assert.equal((await api(d, 'GET', '/screen/state', { key: token + 'x' })).status, 403);
});

test('unpairing deletes the token, tells the screen and closes its sockets', async () => {
  const d = deps();
  const token = await pair(d, 'tv');
  const conn = await connect(d, token);
  const r = await api(d, 'DELETE', '/screens/tv', { key: OWNER });
  assert.equal(r.status, 200);
  assert.deepEqual(d.sockets.to(conn).at(-1), { type: 'unpaired' });
  assert.ok(d.sockets.closed.includes(conn));
  assert.equal((await api(d, 'GET', '/screen/state', { key: token })).status, 403);
  assert.ok(d.alerts.messages.some((m) => /tv unpaired/.test(m.subject)));
});

test('optional token rotation: off by default, swaps the token when on', async () => {
  const off = deps();
  const t1 = await pair(off, 'tv');
  assert.equal((await api(off, 'POST', '/screen/rotate', { key: t1, body: {} })).status, 404);
  assert.equal((await api(off, 'GET', '/screen/state', { key: t1 })).json.rotateAfterDays, null);

  const on = deps({ config: { screenTokenMaxAgeDays: 30 } });
  const old = await pair(on, 'tv');
  const r = await api(on, 'POST', '/screen/rotate', { key: old, body: {} });
  assert.equal(r.status, 200);
  assert.notEqual(r.json.screenToken, old);
  assert.equal((await api(on, 'GET', '/screen/state', { key: old })).status, 200, 'old token works for 5 minutes');
  tick(on, 301);
  assert.equal((await api(on, 'GET', '/screen/state', { key: old })).status, 403);
  assert.equal((await api(on, 'GET', '/screen/state', { key: r.json.screenToken })).status, 200);
  tick(on, 31 * 86400);
  assert.equal((await api(on, 'GET', '/screen/state', { key: r.json.screenToken })).status, 403, 'expired after the full age');
});
