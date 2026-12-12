import { test } from 'node:test';
import assert from 'node:assert/strict';
import { api, connect, deps, pair, tick, PNG_1PX, OWNER, AGENT } from './helpers.ts';

test('a Markdown push reaches the room and shows on the screen', async () => {
  const d = deps();
  const token = await pair(d, 'tv');
  const conn = await connect(d, token);
  const r = await api(d, 'POST', '/push?title=Hello&seconds=20', { key: AGENT, body: '# Hi', type: 'text/markdown' });
  assert.equal(r.status, 200, r.body as string);
  assert.match(r.json.id, /^p_/);
  assert.equal(r.json.priority, 'info');
  assert.equal(r.json.screens, 1);
  const ev = d.sockets.to(conn).at(-1) as any;
  assert.equal(ev.type, 'push');
  assert.equal(ev.title, 'Hello');
  assert.equal(ev.seconds, 20);
  assert.match(ev.url, /^https:\/\/images\.test\/push\//);
  const state = await api(d, 'GET', '/screen/state', { key: token });
  assert.equal(state.json.activePush.id, r.json.id);
});

test('a PNG push is stored as is, and content type is sniffed when missing', async () => {
  const d = deps();
  const r = await api(d, 'POST', '/push', { key: OWNER, body: PNG_1PX, type: 'image/png' });
  assert.equal(r.status, 200, r.body as string);
  tick(d, 3);
  const sniffed = await api(d, 'POST', '/push', { key: OWNER, body: PNG_1PX });
  assert.equal(sniffed.status, 200, sniffed.body as string);
  tick(d, 3);
  const bad = await api(d, 'POST', '/push', { key: OWNER, body: Buffer.from('GIF89a....'), type: 'image/gif' });
  assert.equal(bad.status, 415);
});

test('push limits: one every 2 seconds per key, 20 KB of Markdown, sane parameters', async () => {
  const d = deps();
  assert.equal((await api(d, 'POST', '/push', { key: OWNER, body: 'a', type: 'text/markdown' })).status, 200);
  const fast = await api(d, 'POST', '/push', { key: OWNER, body: 'b', type: 'text/markdown' });
  assert.equal(fast.status, 429);
  assert.equal(fast.headers['Retry-After'], '2');
  assert.equal((await api(d, 'POST', '/push', { key: AGENT, body: 'c', type: 'text/markdown' })).status, 200, 'the limit is per key');
  tick(d, 2);
  assert.equal((await api(d, 'POST', '/push', { key: OWNER, body: 'x'.repeat(20 * 1024 + 1), type: 'text/markdown' })).status, 413);
  assert.equal((await api(d, 'POST', '/push?seconds=0', { key: OWNER, body: 'x', type: 'text/markdown' })).status, 400);
  assert.equal((await api(d, 'POST', '/push?priority=urgent', { key: OWNER, body: 'x', type: 'text/markdown' })).status, 400);
  assert.equal((await api(d, 'POST', '/push?room=nowhere', { key: OWNER, body: 'x', type: 'text/markdown' })).status, 409);
  assert.equal((await api(d, 'POST', '/push', { key: OWNER, body: '', type: 'text/markdown' })).status, 400);
});

test('order on screen: info waits, warning replaces info, immediate waits behind an alert', async () => {
  const d = deps();
  const token = await pair(d, 'tv');
  const state = async () => (await api(d, 'GET', '/screen/state', { key: token })).json;
  const a = await api(d, 'POST', '/push?seconds=60', { key: OWNER, body: 'first', type: 'text/markdown' });
  tick(d, 2);
  const b = await api(d, 'POST', '/push?seconds=60', { key: OWNER, body: 'second', type: 'text/markdown' });
  let s = await state();
  assert.equal(s.activePush.id, a.json.id, 'info never interrupts');
  assert.deepEqual(s.waiting.map((w: any) => w.id), [b.json.id]);
  tick(d, 2);
  const c = await api(d, 'POST', '/push?seconds=60&priority=warning', { key: OWNER, body: 'alert', type: 'text/markdown' });
  s = await state();
  assert.equal(s.activePush.id, c.json.id, 'an alert replaces an info push at once');
  assert.equal(s.activePush.priority, 'warning');
  tick(d, 2);
  const i = await api(d, 'POST', '/push?seconds=10&priority=immediate', { key: OWNER, body: 'now', type: 'text/markdown' });
  s = await state();
  assert.equal(s.activePush.id, c.json.id, 'immediate does not replace a higher priority');
  assert.deepEqual(s.waiting.map((w: any) => w.id), [i.json.id, b.json.id], 'highest priority first');
  tick(d, 60);
  s = await state();
  assert.equal(s.activePush.id, i.json.id);
  tick(d, 10);
  s = await state();
  assert.equal(s.activePush.id, b.json.id, 'the replaced push never comes back');
  tick(d, 61);
  assert.equal((await state()).activePush, null);
});

test('a push that waits past expiresIn is dropped', async () => {
  const d = deps();
  const token = await pair(d, 'tv');
  await api(d, 'POST', '/push?seconds=300', { key: OWNER, body: 'long', type: 'text/markdown' });
  tick(d, 2);
  await api(d, 'POST', '/push?expiresIn=60', { key: OWNER, body: 'short-lived', type: 'text/markdown' });
  tick(d, 299);
  const s = (await api(d, 'GET', '/screen/state', { key: token })).json;
  assert.equal(s.activePush, null);
  assert.equal(s.waiting.length, 0);
});

test('dismissing one push or clearing a room', async () => {
  const d = deps();
  await api(d, 'PUT', '/rooms/office', { key: OWNER, body: { title: 'Office' } });
  const t1 = await pair(d, 'tv');
  const t2 = await pair(d, 'desk', { room: 'office', ip: '198.51.100.3' });
  const c1 = await connect(d, t1);
  const c2 = await connect(d, t2);
  const p = await api(d, 'POST', '/push', { key: OWNER, body: 'x', type: 'text/markdown' });
  assert.equal(p.json.screens, 2);
  const cleared = await api(d, 'DELETE', '/push?room=office', { key: OWNER });
  assert.deepEqual(cleared.json.dismissed, [p.json.id]);
  assert.deepEqual(d.sockets.to(c2).at(-1), { type: 'dismiss', id: p.json.id });
  assert.equal((d.sockets.to(c1).at(-1) as any).type, 'push', 'the main room still shows it');
  assert.equal((await api(d, 'GET', '/screen/state', { key: t1 })).json.activePush.id, p.json.id);
  assert.equal((await api(d, 'GET', '/screen/state', { key: t2 })).json.activePush, null);
  const gone = await api(d, 'DELETE', `/push/${p.json.id}`, { key: OWNER });
  assert.deepEqual(gone.json.dismissed, [p.json.id]);
  assert.equal((await api(d, 'GET', '/screen/state', { key: t1 })).json.activePush, null);
  assert.equal((await api(d, 'DELETE', '/push/p_nothere', { key: OWNER })).status, 404);
});

test('dashboard items: create, replace in place, patch, list, stale, delete', async () => {
  const d = deps();
  const token = await pair(d, 'tv');
  const conn = await connect(d, token);
  const a = await api(d, 'PUT', '/dashboard/weather?title=Weather&order=2&staleAfterSeconds=3600', { key: OWNER, body: '# Sunny', type: 'text/markdown' });
  assert.equal(a.status, 200, a.body as string);
  assert.equal(a.json.created, true);
  assert.equal(a.json.version, 1);
  await api(d, 'PUT', '/dashboard/calendar?order=1', { key: OWNER, body: PNG_1PX, type: 'image/png' });
  const b = await api(d, 'PUT', '/dashboard/weather', { key: OWNER, body: '# Rain', type: 'text/markdown' });
  assert.equal(b.json.created, false);
  assert.equal(b.json.version, 2);
  assert.equal(b.json.title, 'Weather', 'omitted settings are kept');
  assert.deepEqual(d.sockets.to(conn).at(-1), { type: 'dashboard', name: 'weather', version: 2 });
  const list = await api(d, 'GET', '/dashboard', { key: OWNER });
  assert.deepEqual(list.json.items.map((i: any) => i.name), ['calendar', 'weather']);
  const s = await api(d, 'GET', '/screen/state', { key: token });
  assert.equal(s.json.dashboard.length, 2);
  assert.equal(s.json.dashboard[1].staleInSeconds, 3600);
  const p = await api(d, 'PATCH', '/dashboard/weather', { key: OWNER, body: { enabled: false } });
  assert.equal(p.json.enabled, false);
  assert.equal((await api(d, 'GET', '/screen/state', { key: token })).json.dashboard.length, 1);
  tick(d, 3601);
  assert.equal((await api(d, 'GET', '/dashboard', { key: OWNER })).json.items[1].stale, true);
  assert.equal((await api(d, 'PUT', '/dashboard/new?mustExist=true', { key: OWNER, body: 'x', type: 'text/markdown' })).status, 404);
  assert.equal((await api(d, 'DELETE', '/dashboard/weather', { key: OWNER })).json.removed, 'weather');
  assert.equal((await api(d, 'DELETE', '/dashboard/weather', { key: OWNER })).status, 404);
  assert.equal((await api(d, 'PUT', '/dashboard/Bad_Name', { key: OWNER, body: 'x', type: 'text/markdown' })).status, 404, 'names are lower-case letters, digits and hyphens');
});

test('replacing a dashboard item tags the old images for cleanup', async () => {
  const d = deps();
  await api(d, 'PUT', '/dashboard/w', { key: OWNER, body: 'one', type: 'text/markdown' });
  const before = [...d.store.objects.keys()];
  await api(d, 'PUT', '/dashboard/w', { key: OWNER, body: 'two', type: 'text/markdown' });
  for (const k of before) assert.equal(d.store.objects.get(k)?.tags?.superseded, 'true', k);
});

test('rooms: create, list, move screens, delete moves screens to main', async () => {
  const d = deps();
  const created = await api(d, 'PUT', '/rooms/kitchen', { key: OWNER, body: { title: 'Kitchen', rotateSeconds: 20 } });
  assert.equal(created.json.created, true);
  const token = await pair(d, 'fridge');
  const conn = await connect(d, token);
  const moved = await api(d, 'PATCH', '/screens/fridge', { key: OWNER, body: { room: 'kitchen' } });
  assert.equal(moved.json.room, 'kitchen');
  assert.deepEqual(d.sockets.to(conn).at(-1), { type: 'room', room: 'kitchen' });
  assert.equal((await api(d, 'GET', '/screen/state', { key: token })).json.rotateSeconds, 20);
  const rooms = await api(d, 'GET', '/rooms', { key: OWNER });
  assert.deepEqual(rooms.json.rooms.map((r: any) => r.name).sort(), ['kitchen', 'main']);
  const del = await api(d, 'DELETE', '/rooms/kitchen', { key: OWNER });
  assert.deepEqual(del.json.movedToMain, ['fridge']);
  assert.equal((await api(d, 'DELETE', '/rooms/main', { key: OWNER })).status, 409);
  assert.equal((await api(d, 'PUT', '/rooms/all', { key: OWNER, body: {} })).status, 400);
});

test('screens: list, rename title, theme, commands', async () => {
  const d = deps();
  const token = await pair(d, 'tv', { width: 3840, height: 2160 });
  const conn = await connect(d, token);
  const list = await api(d, 'GET', '/screens', { key: OWNER });
  assert.equal(list.json.screens.length, 1);
  assert.equal(list.json.screens[0].name, 'tv');
  assert.equal(list.json.screens[0].connected, true);
  const p = await api(d, 'PATCH', '/screens/tv', { key: OWNER, body: { title: 'Big TV', theme: 'light' } });
  assert.equal(p.json.title, 'Big TV');
  assert.equal(p.json.theme, 'light');
  const cmd = await api(d, 'POST', '/screens/command', { key: OWNER, body: { action: 'identify', screen: 'tv' } });
  assert.equal(cmd.json.connections, 1);
  assert.deepEqual(d.sockets.to(conn).at(-1), { type: 'command', action: 'identify' });
  assert.equal((await api(d, 'POST', '/screens/command', { key: OWNER, body: { action: 'reboot' } })).status, 400);
  assert.equal((await api(d, 'PATCH', '/screens/nope', { key: OWNER, body: { title: 'x' } })).status, 404);
});

test('POST /render returns a PNG without showing anything', async () => {
  const d = deps();
  const r = await api(d, 'POST', '/render?size=1280x720&theme=light', { key: OWNER, body: '# Preview', type: 'text/markdown' });
  assert.equal(r.status, 200);
  assert.equal(r.headers['content-type'], 'image/png');
  assert.ok(Buffer.isBuffer(r.body));
  assert.equal((await api(d, 'POST', '/render?size=huge', { key: OWNER, body: 'x', type: 'text/markdown' })).status, 400);
  assert.equal((await api(d, 'POST', '/render', { key: OWNER, body: PNG_1PX, type: 'image/png' })).status, 415);
  assert.equal(d.store.objects.size, 0, 'nothing stored');
});

test('errors are JSON with a code, and unknown routes and methods are told apart', async () => {
  const d = deps();
  const nf = await api(d, 'GET', '/nothing', { key: OWNER });
  assert.equal(nf.status, 404);
  assert.equal(nf.json.error, 'not_found');
  const m = await api(d, 'PATCH', '/push', { key: OWNER, body: {} });
  assert.equal(m.status, 405);
  const bad = await api(d, 'PUT', '/rooms/x', { key: OWNER, body: '[1,2]', type: 'application/json' });
  assert.equal(bad.status, 400);
  assert.equal(bad.json.error, 'bad_request');
});
