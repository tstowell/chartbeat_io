// Rooms, screens, connections and fan-out.
import type { Deps, Item } from '../lib/types.ts';
import { badRequest, conflict, notFound } from '../lib/errors.ts';
import { alive, checkInt, checkName, checkTheme, checkTitle, isoNow } from '../lib/common.ts';
import { connIdKey, connKey, roomKey, targets, type Rooms } from './rows.ts';

// ---------- rooms ----------

export async function ensureMain(d: Deps): Promise<Item> {
  const main = await d.table.get('ROOM#main', 'META');
  if (main) return main;
  const row = { ...roomKey('main'), name: 'main', title: 'Main', rotateSeconds: 30, createdAt: isoNow(d) };
  await d.table.put(row, { ifNotExists: true });
  return row;
}

export async function roomRows(d: Deps): Promise<Item[]> {
  await ensureMain(d);
  const rows = await d.table.scan({ pkPrefix: 'ROOM#', sk: 'META' });
  return rows.sort((a, b) => (a.name === 'main' ? -1 : b.name === 'main' ? 1 : a.name.localeCompare(b.name)));
}

export async function requireRoom(d: Deps, name: string): Promise<Item> {
  const row = name === 'main' ? await ensureMain(d) : await d.table.get(`ROOM#${name}`, 'META');
  if (!row) {
    const rooms = (await roomRows(d)).map((r) => r.name);
    throw conflict('unknown_room', `There is no room called ${name}. Rooms: ${rooms.join(', ')}`, { rooms });
  }
  return row;
}

/** A rooms list from params: absent or containing "all" means all rooms; every named room must exist. */
export async function parseRooms(d: Deps, input: unknown): Promise<Rooms> {
  if (input === undefined || input === null || input === 'all') return 'all';
  const list = (Array.isArray(input) ? input : [input]).map(String).filter((r) => r !== '');
  if (list.length === 0 || list.includes('all')) return 'all';
  const unique = [...new Set(list)];
  for (const r of unique) { checkName('Room', r); await requireRoom(d, r); }
  return unique;
}

export async function listRooms(d: Deps) {
  const [rooms, screens, items] = await Promise.all([roomRows(d), screenRows(d), d.table.scan({ pkPrefix: 'DASH#', sk: 'META' })]);
  return rooms.map((r) => ({
    name: r.name, title: r.title, rotateSeconds: r.rotateSeconds,
    screens: screens.filter((s) => s.room === r.name).map((s) => s.name),
    items: items.filter((i) => i.enabled !== false && targets(i.rooms, r.name)).length,
  }));
}

export async function putRoom(d: Deps, name: string, body: Item) {
  checkName('Room', name);
  if (name === 'all') throw badRequest('all is reserved');
  const old = name === 'main' ? await ensureMain(d) : await d.table.get(`ROOM#${name}`, 'META');
  const row = {
    ...roomKey(name), name,
    title: checkTitle(body.title) ?? old?.title ?? name,
    rotateSeconds: checkInt('rotateSeconds', body.rotateSeconds, 5, 3600) ?? old?.rotateSeconds ?? 30,
    createdAt: old?.createdAt ?? isoNow(d),
  };
  await d.table.put(row);
  if (old) await notify(d, [name], () => ({ type: 'room', room: name }));
  return { name: row.name, title: row.title, rotateSeconds: row.rotateSeconds, created: !old };
}

export async function deleteRoom(d: Deps, name: string, by: string) {
  checkName('Room', name);
  if (name === 'main') throw conflict('main_room', 'The main room cannot be deleted');
  const old = await d.table.get(`ROOM#${name}`, 'META');
  if (!old) throw notFound(`There is no room called ${name}`);
  const moved: string[] = [];
  for (const s of (await screenRows(d)).filter((s) => s.room === name)) {
    await moveScreen(d, s.name, 'main');
    moved.push(s.name);
  }
  // Take the room off items and pushes. An item left with no rooms is turned off, not shown everywhere.
  for (const item of await d.table.scan({ pkPrefix: 'DASH#', sk: 'META' })) {
    if (Array.isArray(item.rooms) && item.rooms.includes(name)) {
      item.rooms = item.rooms.filter((r: string) => r !== name);
      if (item.rooms.length === 0) item.enabled = false;
      await d.table.put(item);
    }
  }
  for (const push of await d.table.scan({ pkPrefix: 'PUSH#', sk: 'META' })) {
    if (Array.isArray(push.rooms) && push.rooms.includes(name)) {
      push.rooms = push.rooms.filter((r: string) => r !== name);
      await d.table.put(push);
    }
  }
  await d.table.delete(`ROOM#${name}`, 'META');
  d.log('room deleted', { room: name, by });
  return { deleted: name, movedToMain: moved };
}

// ---------- screens ----------

export async function screenRows(d: Deps): Promise<Item[]> {
  return (await d.table.scan({ pkPrefix: 'SCREEN#', sk: 'META' })).sort((a, b) => a.name.localeCompare(b.name));
}

export async function connections(d: Deps): Promise<Item[]> {
  return (await d.table.scan({ pkPrefix: 'SCREEN#', skPrefix: 'CONN#' })).filter((c) => alive(d, c));
}

export async function listScreens(d: Deps, room?: string) {
  const [screens, conns] = await Promise.all([screenRows(d), connections(d)]);
  return screens
    .filter((s) => s.tokenHash && (!room || s.room === room))
    .map((s) => ({
      name: s.name, title: s.title, room: s.room, theme: s.theme ?? 'dark',
      rotateSeconds: s.rotateSeconds ?? null,
      width: s.width, height: s.height, browser: s.browser,
      connected: conns.some((c) => c.screen === s.name),
      pairedAt: s.pairedAt, pairedBy: s.pairedBy, lastSeenAt: s.lastSeenAt ?? null,
    }));
}

async function requireScreen(d: Deps, name: string): Promise<Item> {
  checkName('Screen', name);
  const row = await d.table.get(`SCREEN#${name}`, 'META');
  if (!row || !row.tokenHash) throw notFound(`There is no screen called ${name}`);
  return row;
}

export async function moveScreen(d: Deps, name: string, room: string) {
  const screen = await requireScreen(d, name);
  await requireRoom(d, room);
  screen.room = room;
  await d.table.put(screen);
  for (const c of await d.table.query(`SCREEN#${name}`, 'CONN#')) { c.room = room; await d.table.put(c); }
  await sendToScreen(d, name, { type: 'room', room });
  return { name, room };
}

export async function patchScreen(d: Deps, name: string, body: Item) {
  const screen = await requireScreen(d, name);
  if (body.room !== undefined) {
    checkName('Room', body.room);
    await requireRoom(d, body.room);
  }
  if (body.title !== undefined) screen.title = checkTitle(body.title);
  if (body.theme !== undefined) screen.theme = checkTheme(body.theme, false);
  if (body.rotateSeconds !== undefined) {
    screen.rotateSeconds = body.rotateSeconds === null ? undefined : checkInt('rotateSeconds', body.rotateSeconds, 5, 3600);
  }
  await d.table.put(screen);
  for (const c of await d.table.query(`SCREEN#${name}`, 'CONN#')) { c.theme = screen.theme ?? 'dark'; await d.table.put(c); }
  if (body.room !== undefined && body.room !== screen.room) return { ...(await moveScreen(d, name, body.room)), title: screen.title };
  await sendToScreen(d, name, { type: 'room', room: screen.room });
  return { name, room: screen.room, title: screen.title, theme: screen.theme ?? 'dark', rotateSeconds: screen.rotateSeconds ?? null };
}

/** Deletes the screen's token, tells it, closes its sockets and emails the owner. */
export async function unpairScreen(d: Deps, name: string, by: string, why = 'unpaired') {
  const screen = await requireScreen(d, name);
  await d.table.delete(`SCREEN#${name}`, 'META');
  const conns = await d.table.query(`SCREEN#${name}`, 'CONN#');
  for (const c of conns) {
    await d.sockets.send(c.connectionId, { type: 'unpaired' }).catch(() => false);
    await d.sockets.close(c.connectionId).catch(() => {});
    await dropConnection(d, name, c.connectionId);
  }
  await d.alerts.publish(`chartbeat: screen ${name} ${why}`,
    `Screen ${name} (${screen.title ?? name}) in room ${screen.room} was ${why} by the ${by} key at ${isoNow(d)}.\n` +
    `It was paired ${screen.pairedAt ?? 'at an unknown time'}${screen.pairedBy ? ` by the ${screen.pairedBy} key` : ''}.`);
  return { unpaired: name };
}

export async function screenCommand(d: Deps, body: Item) {
  const action = body.action;
  if (!['next', 'reload', 'identify'].includes(action)) throw badRequest('action must be next, reload or identify');
  let sent = 0;
  if (body.screen) {
    await requireScreen(d, String(body.screen));
    sent = await sendToScreen(d, String(body.screen), { type: 'command', action });
  } else {
    const rooms = body.room === undefined ? 'all' : await parseRooms(d, body.room);
    sent = await notify(d, rooms, () => ({ type: 'command', action }));
  }
  return { action, connections: sent };
}

// ---------- fan-out ----------

export async function dropConnection(d: Deps, screen: string, connectionId: string) {
  await d.table.delete(connKey(screen, connectionId).pk, connKey(screen, connectionId).sk);
  await d.table.delete(connIdKey(connectionId).pk, connIdKey(connectionId).sk);
}

/** Sends to every live connection in the rooms; build() may return null to skip one. Returns the count sent. */
export async function notify(d: Deps, rooms: Rooms, build: (conn: Item) => unknown | Promise<unknown>): Promise<number> {
  const conns = (await connections(d)).filter((c) => targets(rooms, c.room));
  return sendAll(d, conns, build);
}

export async function sendToScreen(d: Deps, screen: string, message: unknown): Promise<number> {
  const conns = (await d.table.query(`SCREEN#${screen}`, 'CONN#')).filter((c) => alive(d, c));
  return sendAll(d, conns, () => message);
}

async function sendAll(d: Deps, conns: Item[], build: (conn: Item) => unknown | Promise<unknown>) {
  let sent = 0;
  await Promise.all(conns.map(async (c) => {
    const msg = await build(c);
    if (msg === null || msg === undefined) return;
    let ok = false;
    try { ok = await d.sockets.send(c.connectionId, msg); } catch (e) { d.log('send failed', { connectionId: c.connectionId, error: String(e) }); return; }
    if (ok) sent++; else await dropConnection(d, c.screen, c.connectionId);
  }));
  return sent;
}

