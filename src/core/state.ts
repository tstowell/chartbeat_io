// What one screen should show right now (GET /screen/state).
import type { Deps } from '../lib/types.ts';
import { HttpError } from '../lib/errors.ts';
import { ensureMain } from './screens.ts';
import { pickImage } from './content.ts';
import { pushEvent, roomSchedule } from './push.ts';
import { targets } from './rows.ts';

export async function screenState(d: Deps, name: string) {
  const screen = await d.table.get(`SCREEN#${name}`, 'META');
  if (!screen?.tokenHash) throw new HttpError(401, 'unpaired', 'This screen is not paired');
  const room = (await d.table.get(`ROOM#${screen.room}`, 'META')) ?? (await ensureMain(d));
  const view = { width: screen.width, height: screen.height, theme: screen.theme ?? 'dark' };
  const items = (await d.table.scan({ pkPrefix: 'DASH#', sk: 'META' }))
    .filter((i) => i.enabled !== false && targets(i.rooms, room.name))
    .sort((a, b) => (a.order ?? 0) - (b.order ?? 0) || a.name.localeCompare(b.name));
  const dashboard = await Promise.all(items.map(async (i) => {
    const key = pickImage(i.images, view);
    return {
      name: i.name, version: i.version, title: i.title ?? null,
      url: key ? await d.store.presign(key, 900) : null,
      staleInSeconds: i.staleAfterSeconds ? Math.round((i.updatedAt + i.staleAfterSeconds * 1000 - d.now()) / 1000) : null,
    };
  }));
  const sched = await roomSchedule(d, room.name);
  const activePush = sched.showing
    ? await pushEvent(d, sched.showing.row, view, Math.max(1, Math.ceil((sched.showing.endsAt - d.now()) / 1000)))
    : null;
  const waiting = await Promise.all(sched.waiting.map((w) => pushEvent(d, w, view)));
  const now = d.now();
  screen.lastSeenAt = new Date(now).toISOString();
  await d.table.put(screen);
  return {
    name: screen.name, title: screen.title ?? screen.name, room: room.name, roomTitle: room.title,
    theme: screen.theme ?? 'dark', rotateSeconds: screen.rotateSeconds ?? room.rotateSeconds ?? 30,
    dashboard, activePush, waiting, serverTime: now,
    rotateAfterDays: d.config.screenTokenMaxAgeDays ? d.config.screenTokenMaxAgeDays / 2 : null,
  };
}
