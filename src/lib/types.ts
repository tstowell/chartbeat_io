// Interfaces for everything the core logic touches outside itself.
// Production implementations live in aws.ts; tests and the local mock use memory.ts.

export type Item = Record<string, any>;

export interface Table {
  get(pk: string, sk: string): Promise<Item | undefined>;
  /** Returns false when a condition fails. ifEquals compares top-level fields of the stored row. */
  put(item: Item, opts?: { ifNotExists?: boolean; ifEquals?: Record<string, string | number | boolean> }): Promise<boolean>;
  /** Deletes and returns the old row. With ifExists, returns undefined if there was none (and deletes nothing). */
  delete(pk: string, sk: string, opts?: { ifExists?: boolean }): Promise<Item | undefined>;
  query(pk: string, skPrefix?: string): Promise<Item[]>;
  scan(filter: { pkPrefix?: string; sk?: string; skPrefix?: string }): Promise<Item[]>;
  /** Atomically adds `by` to a numeric field (creating the row) and returns the new value. */
  add(pk: string, sk: string, field: string, by: number, set?: Item): Promise<number>;
}

export interface Store {
  put(key: string, body: Buffer, contentType: string): Promise<void>;
  get(key: string): Promise<Buffer>;
  delete(key: string): Promise<void>;
  tag(key: string, tags: Record<string, string>): Promise<void>;
  presign(key: string, seconds: number): Promise<string>;
}

export interface Sockets {
  /** Returns false when the connection is gone (410). */
  send(connectionId: string, message: unknown): Promise<boolean>;
  close(connectionId: string): Promise<void>;
}

export interface RenderRequest {
  markdown?: string;
  html?: string;
  svg?: string;
  width: number;
  height: number;
  theme: 'light' | 'dark';
}
/** `warnings` says in plain words what couldn't be drawn, such as a linked picture in an SVG. */
export interface RenderResult { png: Buffer; truncated: boolean; warnings?: string[] }
export interface Renderer { render(req: RenderRequest): Promise<RenderResult> }

export interface Alerts { publish(subject: string, message: string): Promise<void> }

export interface Keys {
  /** The sender keys' SHA-256 hashes, by sender name (owner, agent). Read fresh on every call. */
  hashes(): Promise<{ name: string; hash: string }[]>;
}

export interface Config {
  pairNumberMaxTries: number;
  screenTokenMaxAgeDays: number;
}

export interface Deps {
  table: Table;
  store: Store;
  sockets: Sockets;
  renderer: Renderer;
  alerts: Alerts;
  keys: Keys;
  config: Config;
  now(): number;
  random(bytes: number): Buffer;
  log(message: string, fields?: Record<string, unknown>): void;
}

export type Principal =
  | { type: 'sender'; name: string }
  | { type: 'screen'; name: string; tokenId?: string };
