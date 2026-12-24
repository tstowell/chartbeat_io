// One-off pushes: create, order on screen, dismiss.
import type { Deps, Item, Principal } from '../lib/types.ts';
import { HttpError, notFound } from '../lib/errors.ts';
import { checkInt, checkPriority, checkTheme, checkTitle, expiry, parseSeconds, randomId, rank } from '../lib/common.ts';
import { kindFromType, storeContent, urlFor, type Theme } from './content.ts';
import { notify, parseRooms } from './screens.ts';
import { pushKey, targets, type Rooms } from './rows.ts';

export const PUSH_INTERVAL_MS = 2000;

/** POST /push is allowed once per sender key every 2 seconds (the MCP tool shares the limit). */
export async function checkPushRate(d: Deps, who: string) {
  const row = await d.table.get(`RATE#push#${who}`, 'last');
  const now = d.now();
  const limited = () => new HttpError(429, 'rate_limited', 'One push every 2 seconds', {}, { 'Retry-After': '2' });
  if (row && now - row.at < PUSH_INTERVAL_MS) throw limited();
  // Conditional on what was read, so two pushes sent at the same moment can't both get through.
  const next = { pk: `RATE#push#${who}`, sk: 'last', at: now, ...expiry(d, 60) };
  const ok = row ? await d.table.put(next, { ifEquals: { at: row.at } }) : await d.table.put(next, { ifNotExists: true });
  if (!ok) throw limited();
}

export interface PushInput {
  body: Buffer; contentType?: string;
  title?: unknown; seconds?: unknown; theme?: unknown; priority?: unknown; expiresIn?: unknown; rooms?: unknown;
  defaultPriority?: 'info' | 'warning';
}

export async function createPush(d: Deps, who: Principal, input: PushInput) {
  const title = checkTitle(input.title);
  const seconds = checkInt('seconds', input.seconds, 1, 300, 60)!;
  const theme = checkTheme(input.theme) as Theme;
  const priority = checkPriority(input.priority, input.defaultPriority ?? 'info');
  const expiresIn = parseSeconds('expiresIn', input.expiresIn, 1, 86400, 600)!;
  const rooms = await parseRooms(d, input.rooms);
  const content = kindFromType(input.contentType, input.body);
  await checkPushRate(d, who.name);

  const id = randomId(d, 'p_', 8);
  const stored = await storeContent(d, content, `push/${id}`, rooms, theme);
  const sentAt = d.now();
  const row = {
    ...pushKey(id), id, title, images: stored.images, sourceKey: stored.sourceKey, kind: stored.kind, theme,
    displaySeconds: seconds, priority, expiresIn, dropAt: sentAt + expiresIn * 1000, rooms, sentAt, sentBy: who.name,
    ended: {} as Record<string, number>, ...expiry(d, 7 * 86400),
  };
  await d.table.put(row);
  const screens = await notify(d, rooms, async (c) => pushEvent(d, row, c));
  d.log('push', { id, by: who.name, priority, rooms, screens });
  return { id, title: title ?? null, priority, seconds, expiresIn, rooms, screens, truncated: stored.truncated, ...(stored.warnings.length ? { warnings: stored.warnings } : {}) };
}

export async function pushEvent(d: Deps, row: Item, conn: Item, remaining?: number) {
  return {
    type: 'push', id: row.id, url: await urlFor(d, row.images, conn), title: row.title ?? null,
    seconds: remaining ?? row.displaySeconds, priority: row.priority,
    sentAt: row.sentAt, dropAt: row.dropAt,
  };
}

// ---------- order on screen ----------

export interface Scheduled { id: string; priority: string; startedAt: number; endsAt: number }
export interface RoomSchedule { showing: Scheduled | null; waiting: Item[] }

const endedAt = (p: Item, room: string): number | undefined => {
  const e = p.ended ?? {};
  const times = [e['*'], e[room]].filter((t) => typeof t === 'number') as number[];
  return times.length ? Math.min(...times) : undefined;
};

/**
 * Replays the order-on-screen rules for one room up to `now`:
 * info waits its turn; immediate, warning and critical replace a showing push of the same or lower priority;
 * waiting pushes show highest priority first, then oldest; a push that hasn't started by its dropAt is dropped;
 * a dismissed push ends at its dismissal time.
 */
export function schedule(pushes: Item[], room: string, now: number): RoomSchedule {
  const list = pushes.filter((p) => targets(p.rooms, room)).sort((a, b) => a.sentAt - b.sentAt || String(a.id).localeCompare(String(b.id)));
  type Ev = { t: number; kind: 'arrive' | 'end'; p: Item };
  const events: Ev[] = [];
  for (const p of list) {
    events.push({ t: p.sentAt, kind: 'arrive', p });
    const e = endedAt(p, room);
    if (e !== undefined) events.push({ t: e, kind: 'end', p });
  }
  events.sort((a, b) => a.t - b.t || (a.kind === 'arrive' ? -1 : 1));

  let showing: Scheduled | null = null;
  let waiting: Item[] = [];
  const ended = new Set<string>();
  const startNext = (t: number) => {
    waiting = waiting.filter((p) => p.dropAt > t && !ended.has(p.id));
    waiting.sort((a, b) => rank(b.priority) - rank(a.priority) || a.sentAt - b.sentAt);
    const next = waiting.shift();
    showing = next ? { id: next.id, priority: next.priority, startedAt: t, endsAt: t + next.displaySeconds * 1000 } : null;
  };
  const advance = (t: number) => {
    while (showing && showing.endsAt <= t) { ended.add(showing.id); startNext(showing.endsAt); }
  };

  for (const ev of events) {
    if (ev.t > now) break;
    advance(ev.t);
    const p = ev.p;
    if (ev.kind === 'end') {
      ended.add(p.id);
      if (showing && showing.id === p.id) startNext(ev.t);
      else waiting = waiting.filter((w) => w.id !== p.id);
      continue;
    }
    if (ended.has(p.id) || p.dropAt <= ev.t) continue;
    const cur = showing as Scheduled | null;
    if (!cur) {
      showing = { id: p.id, priority: p.priority, startedAt: ev.t, endsAt: ev.t + p.displaySeconds * 1000 };
    } else if (rank(p.priority) >= rank('immediate') && rank(cur.priority) <= rank(p.priority)) {
      ended.add(cur.id);
      showing = { id: p.id, priority: p.priority, startedAt: ev.t, endsAt: ev.t + p.displaySeconds * 1000 };
    } else {
      waiting.push(p);
    }
  }
  advance(now);
  waiting = waiting.filter((p) => p.dropAt > now && !ended.has(p.id));
  waiting.sort((a, b) => rank(b.priority) - rank(a.priority) || a.sentAt - b.sentAt);
  return { showing, waiting };
}

export async function pushRows(d: Deps): Promise<Item[]> {
  // Only pushes that could still be showing or waiting: sent within the longest expiresIn plus display time.
  const horizon = d.now() - (86400 + 300) * 1000;
  return (await d.table.scan({ pkPrefix: 'PUSH#', sk: 'META' })).filter((p) => p.sentAt >= horizon);
}

export async function roomSchedule(d: Deps, room: string): Promise<{ showing: (Scheduled & { row: Item }) | null; waiting: Item[] }> {
  const rows = await pushRows(d);
  const s = schedule(rows, room, d.now());
  const shown = s.showing as Scheduled | null;
  return { showing: shown ? { ...shown, row: rows.find((r) => r.id === shown.id)! } : null, waiting: s.waiting };
}

// ---------- dismiss ----------

export async function deletePush(d: Deps, id: string, by: string) {
  if (!/^p_[A-Za-z0-9]{1,20}$/.test(id)) throw notFound(`There is no push with id ${id}`);
  const row = await d.table.get(`PUSH#${id}`, 'META');
  if (!row) throw notFound(`There is no push with id ${id}`);
  row.ended = { ...(row.ended ?? {}), '*': row.ended?.['*'] ?? d.now() };
  await d.table.put(row);
  await notify(d, row.rooms ?? 'all', () => ({ type: 'dismiss', id }));
  d.log('dismiss', { id, by });
  return { dismissed: [id] };
}

/** Ends whatever push is showing or waiting in those rooms (all rooms by default) and leaves it alone elsewhere. */
export async function clearRooms(d: Deps, roomsInput: unknown, by: string) {
  const rooms = await parseRooms(d, roomsInput);
  const rows = await pushRows(d);
  const roomNames = rooms === 'all' ? [...new Set(['main', ...(await d.table.scan({ pkPrefix: 'ROOM#', sk: 'META' })).map((r) => r.name)])] : rooms;
  const now = d.now();
  const ended = new Map<string, string[]>();
  for (const room of roomNames) {
    const s = schedule(rows, room, now);
    const ids = [...(s.showing ? [s.showing.id] : []), ...s.waiting.map((w) => w.id)];
    for (const id of ids) ended.set(id, [...(ended.get(id) ?? []), room]);
  }
  for (const [id, rs] of ended) {
    const row = rows.find((r) => r.id === id)!;
    row.ended = { ...(row.ended ?? {}) };
    if (rooms === 'all') row.ended['*'] = row.ended['*'] ?? now;
    else for (const r of rs) row.ended[r] = row.ended[r] ?? now;
    await d.table.put(row);
    await notify(d, rooms === 'all' ? 'all' : rs, () => ({ type: 'dismiss', id }));
  }
  d.log('clear', { rooms, by, ended: [...ended.keys()] });
  return { dismissed: [...ended.keys()], rooms };
}

