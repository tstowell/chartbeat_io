// The MCP server's tools and a minimal stateless Streamable HTTP (JSON-RPC over POST) loop.
// Each tool calls the same core functions the HTTP API uses.
import type { Deps, Item, Principal } from '../lib/types.ts';
import { HttpError, badRequest } from '../lib/errors.ts';
import { clearRooms, createPush, deletePush } from './push.ts';
import { deleteItem, listItems, patchItem, putItem } from './dashboard.ts';
import { listRooms, listScreens, moveScreen, unpairScreen } from './screens.ts';
import { approvePairing } from './pairing.ts';
import { MAX_MARKUP, MAX_SVG } from './content.ts';

export const PROTOCOL_VERSIONS = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'];
export const SERVER_INFO = { name: 'chartbeat', version: '1.0.0' };

const roomsSchema = { type: 'array', items: { type: 'string' }, description: 'Room names. Omit for all rooms.' };
const contentProps = {
  image: { type: 'string', description: 'Base64 PNG or JPEG, up to about 4 MB decoded. Shown scaled to fit, not redrawn, so send it at the screen\'s pixel size (list_screens) or it looks soft on a large screen.' },
  markdown: { type: 'string', description: 'Markdown, rendered on the server at each screen\'s pixel size (up to 20 KB). Text, headings and tables scale with the screen.' },
  html: { type: 'string', description: 'A small HTML page in the limited form the renderer handles (up to 20 KB), rendered at each screen\'s pixel size. Inline style values are used as written: give font sizes, padding and margins in em or %, never px, which stays the same size and looks tiny on a 4K screen. Don\'t add an outer background or padding; the renderer adds margins and the theme background. Inline <svg> is drawn.' },
  svg: { type: 'string', description: 'The text of an SVG file (up to 2 MB), drawn sharply at each screen\'s pixel size and scaled to fit. Best for diagrams, charts and drawings. It needs a viewBox, or a width and height. With no background of its own it goes on white; for light lines on dark, set theme to dark or draw a background. Text uses the built-in Inter and JetBrains Mono fonts. Linked pictures, scripts, animation and foreignObject are left out; the answer\'s warnings say what was.' },
  theme: { type: 'string', enum: ['light', 'dark', 'auto'] },
};

export const TOOLS = [
  {
    name: 'push_alert',
    title: 'Push to screens',
    description: 'Show a one-off push on the screens in some rooms (all by default): an alert by default (priority warning), or a plain push with priority immediate (shows at once) or info (waits its turn). Give exactly one of image, markdown, html or svg. Returns the push id.',
    inputSchema: { type: 'object', properties: {
      ...contentProps, title: { type: 'string' },
      seconds: { type: 'integer', minimum: 1, maximum: 300, default: 60 },
      priority: { type: 'string', enum: ['info', 'immediate', 'warning', 'critical'], default: 'warning' },
      expiresIn: { type: 'integer', minimum: 1, maximum: 86400, default: 600, description: 'Seconds before a waiting push is dropped' },
      rooms: roomsSchema,
    } },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  },
  {
    name: 'dismiss_alert',
    title: 'Dismiss a push',
    description: 'With an id, ends that push everywhere. Without one, ends whatever push is showing or waiting in the given rooms, or everywhere.',
    inputSchema: { type: 'object', properties: { id: { type: 'string' }, rooms: roomsSchema } },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
  {
    name: 'set_dashboard_item',
    title: 'Create or update a dashboard item',
    description: 'Creates the item or changes it in place. Content (one of image, markdown, html, svg) is needed only for a new item; without content only settings change. Omitted settings keep their values. With mustExist, an unknown name is refused.',
    inputSchema: { type: 'object', required: ['name'], properties: {
      name: { type: 'string', pattern: '^[a-z0-9][a-z0-9-]{0,31}$' }, ...contentProps, title: { type: 'string' },
      order: { type: 'integer' }, enabled: { type: 'boolean' },
      staleAfterSeconds: { type: ['integer', 'null'], description: 'Mark stale after this many seconds without an update; null turns it off' },
      rooms: roomsSchema, mustExist: { type: 'boolean' },
    } },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
  {
    name: 'list_dashboard_items',
    title: 'List dashboard items',
    description: 'Names, titles, rooms, order, enabled, last update and stale state of the dashboard items.',
    inputSchema: { type: 'object', properties: { room: { type: 'string' } } },
    annotations: { readOnlyHint: true, openWorldHint: false },
  },
  {
    name: 'remove_dashboard_item',
    title: 'Remove a dashboard item',
    description: 'Deletes a dashboard item from every screen.',
    inputSchema: { type: 'object', required: ['name'], properties: { name: { type: 'string' } } },
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
  },
  {
    name: 'list_screens',
    title: 'List screens',
    description: 'Screen names, rooms, sizes, whether each is connected, when each was paired and last seen.',
    inputSchema: { type: 'object', properties: { room: { type: 'string' } } },
    annotations: { readOnlyHint: true, openWorldHint: false },
  },
  {
    name: 'list_rooms',
    title: 'List rooms',
    description: 'Rooms with their titles, rotation speed, screens and item counts.',
    inputSchema: { type: 'object', properties: {} },
    annotations: { readOnlyHint: true, openWorldHint: false },
  },
  {
    name: 'move_screen',
    title: 'Move a screen',
    description: 'Moves a screen to another room (the room must exist); the screen switches at once.',
    inputSchema: { type: 'object', required: ['screen', 'room'], properties: { screen: { type: 'string' }, room: { type: 'string' } } },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
  {
    name: 'pair_screen',
    title: 'Pair a screen',
    description: 'Pairs the screen showing this 8-digit code and two-digit number, under the given name. Ask the person for the code and number on the screen; never guess the number.',
    inputSchema: { type: 'object', required: ['code', 'number', 'name'], properties: {
      code: { type: 'string', description: 'The 8-digit code on the screen, e.g. 4821-0937' },
      number: { type: 'integer', minimum: 10, maximum: 99 },
      name: { type: 'string', pattern: '^[a-z0-9][a-z0-9-]{0,31}$' }, title: { type: 'string' },
      room: { type: 'string', default: 'main' }, replace: { type: 'boolean' },
    } },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  },
  {
    name: 'unpair_screen',
    title: 'Unpair a screen',
    description: "Deletes the screen's token; the screen goes back to showing a pairing code.",
    inputSchema: { type: 'object', required: ['screen'], properties: { screen: { type: 'string' } } },
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
  },
];

/** Turns exactly one of image / markdown / html / svg into a body and content type, as the API would receive it. */
export function contentFrom(a: Item, required: boolean): { body: Buffer; contentType: string } | undefined {
  const given = ['image', 'markdown', 'html', 'svg'].filter((k) => a[k] !== undefined && a[k] !== null && a[k] !== '');
  if (given.length > 1) throw badRequest('Give only one of image, markdown, html or svg');
  if (given.length === 0) {
    if (required) throw badRequest('Give one of image, markdown, html or svg');
    return undefined;
  }
  const k = given[0];
  if (typeof a[k] !== 'string') throw badRequest(`${k} must be a string`);
  if (k === 'image') {
    const b64 = a.image.replace(/^data:image\/[a-z]+;base64,/, '').replace(/\s+/g, '');
    if (!/^[A-Za-z0-9+/]*={0,2}$/.test(b64)) throw badRequest('image must be base64');
    const body = Buffer.from(b64, 'base64');
    return { body, contentType: 'application/octet-stream' }; // kindFromType sniffs PNG, JPEG or SVG
  }
  const body = Buffer.from(a[k], 'utf8');
  if (k === 'svg') {
    if (body.length > MAX_SVG) throw new HttpError(413, 'too_large', 'SVG files can be up to 2 MB');
    return { body, contentType: 'image/svg+xml' };
  }
  if (body.length > MAX_MARKUP) throw new HttpError(413, 'too_large', 'Markdown and HTML can be up to 20 KB');
  return { body, contentType: k === 'markdown' ? 'text/markdown' : 'text/html' };
}

const obj = (v: unknown): Item => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Item) : {});

export async function callTool(d: Deps, who: Principal, name: string, args: Item): Promise<unknown> {
  switch (name) {
    case 'push_alert': {
      const c = contentFrom(args, true)!;
      return createPush(d, who, { ...c, title: args.title, seconds: args.seconds, theme: args.theme, priority: args.priority,
        expiresIn: args.expiresIn, rooms: args.rooms, defaultPriority: 'warning' });
    }
    case 'dismiss_alert':
      if (args.id) return deletePush(d, String(args.id), who.name);
      return clearRooms(d, args.rooms, who.name);
    case 'set_dashboard_item': {
      const c = contentFrom(args, false);
      const settings = { title: args.title, theme: args.theme, order: args.order, enabled: args.enabled, staleAfterSeconds: args.staleAfterSeconds, rooms: args.rooms };
      if (c) return putItem(d, who, String(args.name ?? ''), { ...c, ...settings, mustExist: args.mustExist });
      return patchItem(d, who, String(args.name ?? ''), settings);
    }
    case 'list_dashboard_items': return { items: await listItems(d, args.room) };
    case 'remove_dashboard_item': return deleteItem(d, who, String(args.name ?? ''));
    case 'list_screens': return { screens: await listScreens(d, args.room) };
    case 'list_rooms': return { rooms: await listRooms(d) };
    case 'move_screen': return moveScreen(d, String(args.screen ?? ''), String(args.room ?? ''));
    case 'pair_screen': return approvePairing(d, who, args);
    case 'unpair_screen': return unpairScreen(d, String(args.screen ?? ''), who.name);
    default: throw new RpcError(-32602, `Unknown tool: ${name}`);
  }
}

export class RpcError extends Error {
  code: number;
  constructor(code: number, message: string) { super(message); this.code = code; }
}

type Rpc = { jsonrpc?: string; id?: string | number | null; method?: string; params?: unknown };

async function one(d: Deps, who: Principal, m: Rpc): Promise<Item | undefined> {
  const isNotification = m.id === undefined;
  const reply = (result: unknown) => ({ jsonrpc: '2.0', id: m.id, result });
  const fail = (code: number, message: string) => ({ jsonrpc: '2.0', id: m.id ?? null, error: { code, message } });
  if (!m || m.jsonrpc !== '2.0' || typeof m.method !== 'string') return isNotification ? undefined : fail(-32600, 'Invalid request');
  if (isNotification) return undefined;
  const p = obj(m.params);
  try {
    switch (m.method) {
      case 'initialize': {
        const asked = String(p.protocolVersion ?? '');
        return reply({
          protocolVersion: PROTOCOL_VERSIONS.includes(asked) ? asked : PROTOCOL_VERSIONS[0],
          capabilities: { tools: { listChanged: false } },
          serverInfo: SERVER_INFO,
          instructions: 'chartbeat shows pictures on the screens in your rooms. Use push_alert for one-off messages and set_dashboard_item for things that stay in rotation.',
        });
      }
      case 'ping': return reply({});
      case 'tools/list': return reply({ tools: TOOLS });
      case 'tools/call': {
        const name = String(p.name ?? '');
        if (!TOOLS.some((t) => t.name === name)) return fail(-32602, `Unknown tool: ${name}`);
        try {
          const out = await callTool(d, who, name, obj(p.arguments));
          d.log('mcp tool', { tool: name, by: who.name });
          return reply({ content: [{ type: 'text', text: JSON.stringify(out, null, 2) }], structuredContent: out, isError: false });
        } catch (e) {
          if (e instanceof HttpError) {
            return reply({ content: [{ type: 'text', text: JSON.stringify({ error: e.code, message: e.message, ...e.extra }) }], isError: true });
          }
          throw e;
        }
      }
      default: return fail(-32601, `Method not found: ${m.method}`);
    }
  } catch (e) {
    if (e instanceof RpcError) return fail(e.code, e.message);
    d.log('mcp error', { error: String((e as Error)?.stack ?? e) });
    return fail(-32603, 'Internal error');
  }
}

/** Handles one POST body. Returns undefined when nothing but notifications came in (the caller answers 202). */
export async function handleRpc(d: Deps, who: Principal, body: string): Promise<unknown> {
  let parsed: unknown;
  try { parsed = JSON.parse(body); } catch { return { jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } }; }
  if (Array.isArray(parsed)) {
    if (parsed.length === 0) return { jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Empty batch' } };
    const out = (await Promise.all(parsed.map((m) => one(d, who, obj(m) as Rpc)))).filter(Boolean);
    return out.length ? out : undefined;
  }
  return one(d, who, obj(parsed) as Rpc);
}
