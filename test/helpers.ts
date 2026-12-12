import { memoryDeps, type MemoryDeps } from '../src/lib/memory.ts';
import { handleApi, type ApiResponse } from '../src/core/api.ts';
import { authorize } from '../src/core/pairing.ts';
import { handle as wsHandler } from '../src/functions/ws/handler.ts';
import type { Config, Principal, Renderer } from '../src/lib/types.ts';

export const OWNER = 'owner-test-key-0123456789abcdef';
export const AGENT = 'agent-test-key-0123456789abcdef';
export const PNG_1PX = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAACXBIWXMAAAPoAAAD6AG1e1JrAAAADUlEQVQImWP4z8DwHwAFAAH/q842iQAAAABJRU5ErkJggg==', 'base64');

export function deps(opts: { config?: Partial<Config>; renderer?: Renderer } = {}): MemoryDeps {
  return memoryDeps(opts);
}

export const tick = (d: MemoryDeps, seconds: number) => { d.clock.t += seconds * 1000; };

const OPEN = new Set(['POST /v1/pair/start', 'POST /v1/pair/poll']);

/** Calls the API the way API Gateway would: the authorizer first (by route class), then the handler. */
export async function api(d: MemoryDeps, method: string, path: string, opts: { key?: string; body?: unknown; type?: string; ip?: string } = {}): Promise<ApiResponse & { json: any }> {
  const url = new URL(`http://x/v1${path}`);
  const routeKey = OPEN.has(`${method} ${url.pathname}`) ? `${method} ${url.pathname}` : url.pathname.startsWith('/v1/screen/') ? `${method} /v1/screen/{proxy+}` : `${method} /v1/{proxy+}`;
  let principal: Principal | undefined;
  if (!OPEN.has(routeKey)) {
    const auth = await authorize(d, routeKey, opts.key ? `Bearer ${opts.key}` : undefined);
    if (!auth.isAuthorized) return { status: 403, headers: {}, body: '{"message":"Forbidden"}', json: { message: 'Forbidden' } };
    principal = { type: auth.context.principalType, name: auth.context.name, tokenId: auth.context.tokenId };
  }
  const body = opts.body === undefined ? Buffer.alloc(0) : Buffer.isBuffer(opts.body) ? opts.body : Buffer.from(typeof opts.body === 'string' ? opts.body : JSON.stringify(opts.body));
  const headers: Record<string, string> = {};
  if (opts.type) headers['content-type'] = opts.type;
  else if (opts.body !== undefined && !Buffer.isBuffer(opts.body) && typeof opts.body !== 'string') headers['content-type'] = 'application/json';
  const res = await handleApi(d, { method, path: url.pathname.slice(3), query: url.searchParams, headers, body, principal, sourceIp: opts.ip ?? '203.0.113.7' });
  let json: any = null;
  if (typeof res.body === 'string') { try { json = JSON.parse(res.body); } catch { json = null; } }
  return { ...res, json };
}

/** Starts a pairing as a screen would, approves it with a key and collects the token. */
export async function pair(d: MemoryDeps, name: string, opts: { room?: string; width?: number; height?: number; key?: string; ip?: string } = {}) {
  const start = await api(d, 'POST', '/pair/start', { body: { width: opts.width ?? 1920, height: opts.height ?? 1080, browser: 'TestBrowser' }, ip: opts.ip });
  if (start.status !== 200) throw new Error(`start failed ${start.status} ${start.body}`);
  const ok = await api(d, 'POST', '/pair/approve', { key: opts.key ?? OWNER, body: { code: start.json.userCode, number: start.json.number, name, room: opts.room } });
  if (ok.status !== 200) throw new Error(`approve failed ${ok.status} ${ok.body}`);
  tick(d, 5);
  const poll = await api(d, 'POST', '/pair/poll', { body: { userCode: start.json.userCode, deviceCode: start.json.deviceCode } });
  if (poll.status !== 200) throw new Error(`poll failed ${poll.status} ${poll.body}`);
  return poll.json.screenToken as string;
}

let nextConn = 1;
/** Opens a WebSocket connection for a screen through the real $connect handler. */
export async function connect(d: MemoryDeps, token: string) {
  const t = await api(d, 'POST', '/screen/ws-ticket', { key: token, body: {} });
  if (t.status !== 200) throw new Error(`ticket failed ${t.status} ${t.body}`);
  const connectionId = `conn-${nextConn++}`;
  const r = await wsHandler({ requestContext: { routeKey: '$connect', connectionId }, queryStringParameters: { ticket: t.json.ticket } }, d);
  if (r.statusCode !== 200) throw new Error(`connect failed ${r.statusCode}`);
  return connectionId;
}
