// In-memory Deps for tests and the local mock server.
import { randomBytes } from 'node:crypto';
import type { Alerts, Config, Deps, Item, Keys, Renderer, RenderRequest, RenderResult, Sockets, Store, Table } from './types.ts';
import { sha256hex } from './common.ts';

const clone = <T>(v: T): T => (v === undefined ? v : structuredClone(v));

export class MemoryTable implements Table {
  rows = new Map<string, Item>();
  private k(pk: string, sk: string) { return `${pk}\u0000${sk}`; }
  async get(pk: string, sk: string) { return clone(this.rows.get(this.k(pk, sk))); }
  async put(item: Item, opts: { ifNotExists?: boolean; ifEquals?: Record<string, unknown> } = {}) {
    const key = this.k(item.pk, item.sk);
    const old = this.rows.get(key);
    if (opts.ifNotExists && old) return false;
    if (opts.ifEquals) {
      if (!old) return false;
      for (const [f, v] of Object.entries(opts.ifEquals)) if (old[f] !== v) return false;
    }
    this.rows.set(key, clone(item));
    return true;
  }
  async delete(pk: string, sk: string, opts: { ifExists?: boolean } = {}) {
    const key = this.k(pk, sk);
    const old = this.rows.get(key);
    if (!old && opts.ifExists) return undefined;
    this.rows.delete(key);
    return clone(old);
  }
  async query(pk: string, skPrefix = '') {
    return [...this.rows.values()].filter((r) => r.pk === pk && String(r.sk).startsWith(skPrefix)).map(clone)
      .sort((a, b) => String(a.sk).localeCompare(String(b.sk)));
  }
  async scan(f: { pkPrefix?: string; sk?: string; skPrefix?: string }) {
    return [...this.rows.values()].filter((r) =>
      (!f.pkPrefix || String(r.pk).startsWith(f.pkPrefix)) &&
      (f.sk === undefined || r.sk === f.sk) &&
      (!f.skPrefix || String(r.sk).startsWith(f.skPrefix))).map(clone);
  }
  async add(pk: string, sk: string, field: string, by: number, set: Item = {}) {
    const key = this.k(pk, sk);
    const row = this.rows.get(key) ?? { pk, sk };
    row[field] = (row[field] ?? 0) + by;
    Object.assign(row, set);
    this.rows.set(key, row);
    return row[field];
  }
}

export class MemoryStore implements Store {
  objects = new Map<string, { body: Buffer; contentType: string; tags: Record<string, string> }>();
  baseUrl: string;
  constructor(baseUrl = 'https://images.test') { this.baseUrl = baseUrl; }
  async put(key: string, body: Buffer, contentType: string) { this.objects.set(key, { body, contentType, tags: {} }); }
  async get(key: string) {
    const o = this.objects.get(key);
    if (!o) throw Object.assign(new Error(`no object ${key}`), { name: 'NoSuchKey' });
    return o.body;
  }
  async delete(key: string) { this.objects.delete(key); }
  async tag(key: string, tags: Record<string, string>) { const o = this.objects.get(key); if (o) o.tags = { ...o.tags, ...tags }; }
  async presign(key: string, seconds: number) { return `${this.baseUrl}/${key}?expires=${seconds}`; }
}

export class FakeSockets implements Sockets {
  sent: { connectionId: string; message: any }[] = [];
  closed: string[] = [];
  gone = new Set<string>();
  listeners = new Set<(connectionId: string, message: any) => void>();
  async send(connectionId: string, message: unknown) {
    if (this.gone.has(connectionId)) return false;
    this.sent.push({ connectionId, message });
    for (const l of this.listeners) l(connectionId, message);
    return true;
  }
  async close(connectionId: string) { this.closed.push(connectionId); }
  to(connectionId: string) { return this.sent.filter((s) => s.connectionId === connectionId).map((s) => s.message); }
}

/** Returns a 1x1 PNG unless a real renderer is passed in. */
export class FakeRenderer implements Renderer {
  calls: RenderRequest[] = [];
  static PNG = Buffer.from('89504e470d0a1a0a0000000d4948445200000001000000010806000000' +
    '1f15c4890000000d49444154789c6300010000000500010d0a2db40000000049454e44ae426082', 'hex');
  async render(req: RenderRequest): Promise<RenderResult> {
    this.calls.push(req);
    return { png: FakeRenderer.PNG, truncated: (req.markdown ?? '').includes('TRUNCATE') };
  }
}

export class FakeAlerts implements Alerts {
  messages: { subject: string; message: string }[] = [];
  async publish(subject: string, message: string) { this.messages.push({ subject, message }); }
}

export class StaticKeys implements Keys {
  keys: Record<string, string>;
  constructor(keys: Record<string, string>) { this.keys = keys; }
  async hashes() { return Object.entries(this.keys).map(([name, key]) => ({ name, hash: sha256hex(key) })); }
}

export interface MemoryDeps extends Deps {
  table: MemoryTable; store: MemoryStore; sockets: FakeSockets; alerts: FakeAlerts; keys: StaticKeys;
  clock: { t: number };
}

export function memoryDeps(opts: { renderer?: Renderer; config?: Partial<Config>; start?: number; keys?: Record<string, string> } = {}): MemoryDeps {
  const clock = { t: opts.start ?? Date.UTC(2026, 11, 12, 12, 0, 0) };
  return {
    table: new MemoryTable(),
    store: new MemoryStore(),
    sockets: new FakeSockets(),
    renderer: opts.renderer ?? new FakeRenderer(),
    alerts: new FakeAlerts(),
    keys: new StaticKeys(opts.keys ?? { owner: 'owner-test-key-0123456789abcdef', agent: 'agent-test-key-0123456789abcdef' }),
    config: { pairNumberMaxTries: 3, screenTokenMaxAgeDays: 0, ...opts.config },
    clock,
    now: () => clock.t,
    random: (n: number) => randomBytes(n),
    log: () => {},
  };
}
