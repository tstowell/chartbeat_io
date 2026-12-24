// Dashboard items: kept current by pushing new versions under the same name.
import type { Deps, Item, Principal } from '../lib/types.ts';
import { badRequest, conflict, notFound } from '../lib/errors.ts';
import { checkBool, checkInt, checkName, checkTheme, checkTitle, parseSeconds } from '../lib/common.ts';
import { kindFromType, storeContent, storeRendered, supersede, type Theme } from './content.ts';
import { notify, parseRooms } from './screens.ts';
import { dashKey, targets, type Rooms } from './rows.ts';

export interface ItemInput {
  body?: Buffer; contentType?: string;
  title?: unknown; theme?: unknown; order?: unknown; enabled?: unknown; staleAfterSeconds?: unknown; rooms?: unknown; mustExist?: unknown;
}

// Screens that showed the old version or should show the new one. No old rooms means a new item: only its own rooms.
const union = (a: Rooms | undefined, b: Rooms): Rooms =>
  a === undefined ? b : a === 'all' || b === 'all' ? 'all' : [...new Set([...a, ...b])];

/**
 * Writes the new row only if nobody changed the item since it was read, so two updates at the same moment
 * can't both claim the same version. The loser's images are marked for deletion and it gets a 409.
 */
async function saveVersion(d: Deps, row: Item, old: Item | undefined, fresh?: Item) {
  const ok = old ? await d.table.put(row, { ifEquals: { version: old.version } }) : await d.table.put(row, { ifNotExists: true });
  if (ok) return;
  await supersede(d, fresh);
  throw conflict('changed', `Dashboard item ${row.name} was changed at the same moment by another request; try again`);
}

async function settings(d: Deps, input: ItemInput, old: Item | undefined) {
  return {
    title: input.title !== undefined ? checkTitle(input.title) : old?.title,
    theme: (input.theme !== undefined ? checkTheme(input.theme) : old?.theme ?? 'auto') as Theme,
    order: checkInt('order', input.order, -100000, 100000) ?? old?.order ?? 0,
    enabled: checkBool('enabled', input.enabled) ?? old?.enabled ?? true,
    staleAfterSeconds: input.staleAfterSeconds === undefined ? old?.staleAfterSeconds ?? null
      : input.staleAfterSeconds === null || input.staleAfterSeconds === '0' || input.staleAfterSeconds === 0 ? null
      : parseSeconds('staleAfterSeconds', input.staleAfterSeconds, 10, 90 * 86400),
    rooms: (input.rooms !== undefined ? await parseRooms(d, input.rooms) : old?.rooms ?? 'all') as Rooms,
  };
}

/** PUT /dashboard/{name}: creates the item or replaces its content in place; omitted params keep their values. */
export async function putItem(d: Deps, who: Principal, name: string, input: ItemInput) {
  checkName('Dashboard item', name);
  if (!input.body?.length) throw badRequest('PUT needs content; use PATCH to change settings only');
  const content = kindFromType(input.contentType, input.body);
  const old = await d.table.get(`DASH#${name}`, 'META');
  if (!old && checkBool('mustExist', input.mustExist)) throw notFound(`There is no dashboard item called ${name}`);
  const s = await settings(d, input, old);
  const version = (old?.version ?? 0) + 1;
  const stored = await storeContent(d, content, `dash/${name}/${version}`, s.rooms, s.theme);
  const row = { ...dashKey(name), name, ...s, version, images: stored.images, sourceKey: stored.sourceKey, kind: stored.kind, updatedAt: d.now(), updatedBy: who.name };
  await saveVersion(d, row, old, row);
  await supersede(d, old);
  const screens = await notify(d, union(old?.rooms, s.rooms), () => ({ type: 'dashboard', name, version }));
  d.log('dashboard put', { name, version, by: who.name });
  return { ...describe(d, row), created: !old, screens, truncated: stored.truncated, ...(stored.warnings.length ? { warnings: stored.warnings } : {}) };
}

/** PATCH /dashboard/{name}: settings only. A theme change on rendered content renders it again from its source. */
export async function patchItem(d: Deps, who: Principal, name: string, input: ItemInput) {
  checkName('Dashboard item', name);
  const old = await d.table.get(`DASH#${name}`, 'META');
  if (!old) throw notFound(`There is no dashboard item called ${name}`);
  const s = await settings(d, input, old);
  let row: Item = { ...old, ...s, updatedBy: who.name };
  const rerender = old.sourceKey && (s.theme !== old.theme || JSON.stringify(s.rooms) !== JSON.stringify(old.rooms));
  if (rerender) {
    const source = await d.store.get(old.sourceKey);
    const version = old.version + 1;
    // The saved source already has its pictures inside it, so this works after the original pushes expire.
    const stored = await storeRendered(d, old.kind, source.toString('utf8'), `dash/${name}/${version}`, s.rooms, s.theme);
    row = { ...row, version, images: stored.images, sourceKey: stored.sourceKey };
  }
  await saveVersion(d, row, old, rerender ? row : undefined);
  if (rerender) await supersede(d, old);
  const screens = await notify(d, union(old.rooms, s.rooms), () => ({ type: 'dashboard', name, version: row.version }));
  return { ...describe(d, row), screens };
}

export async function deleteItem(d: Deps, who: Principal, name: string) {
  checkName('Dashboard item', name);
  const old = await d.table.delete(`DASH#${name}`, 'META', { ifExists: true });
  if (!old) throw notFound(`There is no dashboard item called ${name}`);
  await supersede(d, old);
  await notify(d, old.rooms ?? 'all', () => ({ type: 'dashboard', name, version: null, removed: true }));
  d.log('dashboard delete', { name, by: who.name });
  return { removed: name };
}

export async function listItems(d: Deps, room?: string) {
  const rows = await d.table.scan({ pkPrefix: 'DASH#', sk: 'META' });
  return rows
    .filter((r) => !room || targets(r.rooms, room))
    .sort((a, b) => (a.order ?? 0) - (b.order ?? 0) || a.name.localeCompare(b.name))
    .map((r) => describe(d, r));
}

export function describe(d: Deps, r: Item) {
  const stale = !!r.staleAfterSeconds && d.now() - r.updatedAt > r.staleAfterSeconds * 1000;
  return {
    name: r.name, title: r.title ?? null, version: r.version, rooms: r.rooms, order: r.order ?? 0, enabled: r.enabled !== false,
    theme: r.theme ?? 'auto', kind: r.kind, staleAfterSeconds: r.staleAfterSeconds ?? null,
    updatedAt: new Date(r.updatedAt).toISOString(), stale,
  };
}
