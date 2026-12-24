// The HTTP API: one router for every route, shared by the Lambda handler and the local mock server.
import type { Deps, Item, Principal } from '../lib/types.ts';
import { HttpError, badRequest, notFound } from '../lib/errors.ts';
import { checkTheme, checkInt } from '../lib/common.ts';
import { clearRooms, createPush, deletePush } from './push.ts';
import { deleteItem, listItems, patchItem, putItem } from './dashboard.ts';
import { deleteRoom, listRooms, listScreens, patchScreen, putRoom, screenCommand, unpairScreen } from './screens.ts';
import { approvePairing, issueTicket, listPairings, pollPairing, rotateToken, startPairing } from './pairing.ts';
import { screenState } from './state.ts';
import { drawnText, drawnTheme, kindFromType, resolveImageRefs } from './content.ts';

export interface ApiRequest {
  method: string;
  path: string; // without the /v1 prefix
  query: URLSearchParams;
  headers: Record<string, string>; // lower-case names
  body: Buffer;
  principal?: Principal;
  sourceIp: string;
}
export interface ApiResponse { status: number; headers: Record<string, string>; body: string | Buffer }

type Kind = 'sender' | 'screen' | 'open';
type Handler = (d: Deps, r: ApiRequest, m: string[], who: Principal) => Promise<unknown>;
const routes: [string, RegExp, Kind, Handler][] = [];
const route = (method: string, path: RegExp, kind: Kind, h: Handler) => routes.push([method, path, kind, h]);

const json = (r: ApiRequest): Item => {
  if (r.body.length === 0) return {};
  try {
    const v = JSON.parse(r.body.toString('utf8'));
    if (v && typeof v === 'object' && !Array.isArray(v)) return v;
  } catch { /* fall through */ }
  throw badRequest('The body must be a JSON object');
};
const rooms = (r: ApiRequest) => {
  const list = r.query.getAll('room').flatMap((x) => x.split(',')).filter(Boolean);
  return list.length ? list : undefined;
};
const q = (r: ApiRequest, k: string) => r.query.get(k) ?? undefined;
const NAME = '([a-z0-9][a-z0-9-]{0,31})';

// ----- sender routes -----
route('POST', /^\/push$/, 'sender', (d, r, _m, who) => createPush(d, who, {
  body: r.body, contentType: r.headers['content-type'], title: q(r, 'title'), seconds: q(r, 'seconds'), theme: q(r, 'theme'),
  priority: q(r, 'priority'), expiresIn: q(r, 'expiresIn'), rooms: rooms(r),
}));
route('DELETE', /^\/push\/([^/]+)$/, 'sender', (d, _r, m, who) => deletePush(d, m[1], who.name));
route('DELETE', /^\/push$/, 'sender', (d, r, _m, who) => clearRooms(d, rooms(r), who.name));

const itemInput = (r: ApiRequest) => ({
  body: r.body, contentType: r.headers['content-type'], title: q(r, 'title'), theme: q(r, 'theme'), order: q(r, 'order'),
  staleAfterSeconds: q(r, 'staleAfterSeconds'), rooms: rooms(r), mustExist: q(r, 'mustExist'),
});
route('PUT', new RegExp(`^/dashboard/${NAME}$`), 'sender', (d, r, m, who) => putItem(d, who, m[1], itemInput(r)));
route('PATCH', new RegExp(`^/dashboard/${NAME}$`), 'sender', (d, r, m, who) => {
  const b = json(r);
  return patchItem(d, who, m[1], { title: b.title, theme: b.theme, order: b.order, enabled: b.enabled, staleAfterSeconds: b.staleAfterSeconds, rooms: b.rooms });
});
route('GET', /^\/dashboard$/, 'sender', async (d, r) => ({ items: await listItems(d, q(r, 'room')) }));
route('DELETE', new RegExp(`^/dashboard/${NAME}$`), 'sender', (d, _r, m, who) => deleteItem(d, who, m[1]));

route('GET', /^\/rooms$/, 'sender', async (d) => ({ rooms: await listRooms(d) }));
route('PUT', new RegExp(`^/rooms/${NAME}$`), 'sender', (d, r, m) => putRoom(d, m[1], json(r)));
route('DELETE', new RegExp(`^/rooms/${NAME}$`), 'sender', (d, _r, m, who) => deleteRoom(d, m[1], who.name));

route('GET', /^\/pair$/, 'sender', async (d) => ({ pairings: await listPairings(d) }));
route('POST', /^\/pair\/approve$/, 'sender', (d, r, _m, who) => approvePairing(d, who, json(r)));

route('GET', /^\/screens$/, 'sender', async (d, r) => ({ screens: await listScreens(d, q(r, 'room')) }));
route('POST', /^\/screens\/command$/, 'sender', (d, r) => screenCommand(d, json(r)));
route('PATCH', new RegExp(`^/screens/${NAME}$`), 'sender', (d, r, m) => patchScreen(d, m[1], json(r)));
route('DELETE', new RegExp(`^/screens/${NAME}$`), 'sender', (d, _r, m, who) => unpairScreen(d, m[1], who.name));

route('POST', /^\/render$/, 'sender', async (d, r) => {
  const size = q(r, 'size');
  let width = checkInt('width', q(r, 'width'), 320, 7680, 1920)!;
  let height = checkInt('height', q(r, 'height'), 240, 4320, 1080)!;
  if (size) {
    const m = /^(\d{3,4})x(\d{3,4})$/.exec(size);
    if (!m) throw badRequest('size must look like 1920x1080');
    width = checkInt('width', m[1], 320, 7680)!; height = checkInt('height', m[2], 240, 4320)!;
  }
  const theme = checkTheme(q(r, 'theme'));
  const c = kindFromType(r.headers['content-type'], r.body);
  if (c.kind === 'image') throw new HttpError(415, 'unsupported_type', 'POST /render takes text/markdown, text/html or image/svg+xml');
  const source = drawnText(c.kind, c.body);
  const text = c.kind === 'svg' ? source : await resolveImageRefs(d, source);
  const drawn = drawnTheme(c.kind, theme);
  const out = await d.renderer.render({ [c.kind]: text, width, height, theme: drawn === 'auto' ? 'dark' : drawn } as any);
  return { $png: out.png, truncated: out.truncated, warnings: out.warnings ?? [] };
});

// ----- screen routes -----
route('POST', /^\/screen\/ws-ticket$/, 'screen', (d, r, _m, who) => issueTicket(d, who, json(r)));
route('GET', /^\/screen\/state$/, 'screen', (d, _r, _m, who) => screenState(d, who));
route('POST', /^\/screen\/rotate$/, 'screen', (d, _r, _m, who) => rotateToken(d, who));

// ----- no credential -----
route('POST', /^\/pair\/start$/, 'open', (d, r) => startPairing(d, json(r), r.sourceIp));
route('POST', /^\/pair\/poll$/, 'open', (d, r) => pollPairing(d, json(r)));

const STATUS: Record<string, number> = { POST: 200, PUT: 200, PATCH: 200, GET: 200, DELETE: 200 };

export function errorResponse(e: unknown, d?: Deps): ApiResponse {
  if (e instanceof HttpError) {
    return { status: e.status, headers: { 'content-type': 'application/json', ...e.headers }, body: JSON.stringify({ error: e.code, message: e.message, ...e.extra }) };
  }
  d?.log('error', { error: String((e as Error)?.stack ?? e) });
  return { status: 500, headers: { 'content-type': 'application/json' }, body: JSON.stringify({ error: 'internal', message: 'Something went wrong; see the logs' }) };
}

export async function handleApi(d: Deps, r: ApiRequest): Promise<ApiResponse> {
  try {
    const pathMatches = routes.filter(([, re]) => re.test(r.path));
    if (pathMatches.length === 0) throw notFound(`No route for ${r.path}`);
    const hit = pathMatches.find(([method]) => method === r.method);
    if (!hit) throw new HttpError(405, 'method_not_allowed', `${r.method} is not allowed on ${r.path}`);
    const [, re, kind, h] = hit;
    // Handlers check the principal too, so a credential that got past the authorizer for the wrong class is still refused.
    if (kind !== 'open' && (!r.principal || r.principal.type !== kind)) throw new HttpError(403, 'forbidden', 'This credential cannot be used here');
    const result: any = await h(d, r, re.exec(r.path)!, r.principal ?? { type: 'sender', name: 'anonymous' });
    if (result && Buffer.isBuffer(result.$png)) {
      const headers: Record<string, string> = { 'content-type': 'image/png', 'x-chartbeat-truncated': String(!!result.truncated) };
      // Percent-encoded, since a header can't carry every character a warning may name.
      if (result.warnings.length) headers['x-chartbeat-warnings'] = encodeURIComponent(result.warnings.join('\n'));
      return { status: 200, headers, body: result.$png };
    }
    return { status: STATUS[r.method] ?? 200, headers: { 'content-type': 'application/json' }, body: JSON.stringify(result ?? {}) };
  } catch (e) {
    return errorResponse(e, d);
  }
}
