import { createHash, timingSafeEqual } from 'node:crypto';
import type { Deps, Item } from './types.ts';
import { badRequest } from './errors.ts';

export const NAME_RE = /^[a-z0-9](?:[a-z0-9-]{0,31})$/;
export const PRIORITIES = ['info', 'immediate', 'warning', 'critical'] as const;
export type Priority = (typeof PRIORITIES)[number];
export const rank = (p: string): number => Math.max(0, PRIORITIES.indexOf(p as Priority));

export function checkName(kind: string, name: unknown): string {
  if (typeof name !== 'string' || !NAME_RE.test(name) || name.length > 32) {
    throw badRequest(`${kind} name must be lowercase letters, digits and hyphens, up to 32 characters`);
  }
  return name;
}

export function checkPriority(p: unknown, fallback: Priority): Priority {
  if (p === undefined || p === null || p === '') return fallback;
  if (typeof p === 'string' && (PRIORITIES as readonly string[]).includes(p)) return p as Priority;
  throw badRequest('priority must be info, immediate, warning or critical');
}

export function checkTheme(t: unknown, allowAuto = true): 'light' | 'dark' | 'auto' {
  if (t === undefined || t === null || t === '') return allowAuto ? 'auto' : 'dark';
  if (t === 'light' || t === 'dark' || (allowAuto && t === 'auto')) return t;
  throw badRequest(allowAuto ? 'theme must be light, dark or auto' : 'theme must be light or dark');
}

export function checkInt(label: string, v: unknown, min: number, max: number, fallback?: number): number | undefined {
  if (v === undefined || v === null || v === '') return fallback;
  const n = typeof v === 'number' ? v : Number(v);
  if (!Number.isInteger(n) || n < min || n > max) throw badRequest(`${label} must be a whole number from ${min} to ${max}`);
  return n;
}

export function checkBool(label: string, v: unknown): boolean | undefined {
  if (v === undefined || v === null || v === '') return undefined;
  if (v === true || v === 'true' || v === '1') return true;
  if (v === false || v === 'false' || v === '0') return false;
  throw badRequest(`${label} must be true or false`);
}

export function checkTitle(v: unknown): string | undefined {
  if (v === undefined || v === null) return undefined;
  if (typeof v !== 'string' || v.length > 200) throw badRequest('title must be text up to 200 characters');
  return v;
}

export const sha256hex = (s: string | Buffer): string => createHash('sha256').update(s).digest('hex');

export function safeEqualHex(a: string, b: string): boolean {
  if (typeof a !== 'string' || typeof b !== 'string' || a.length !== b.length || a.length === 0) return false;
  return timingSafeEqual(Buffer.from(a, 'utf8'), Buffer.from(b, 'utf8'));
}

const B32 = 'ABCDEFGHJKMNPQRSTVWXYZ23456789ab';
export function randomId(d: Deps, prefix: string, len = 10): string {
  const bytes = d.random(len);
  let s = '';
  for (let i = 0; i < len; i++) s += B32[bytes[i] % 32];
  return `${prefix}${s}`;
}

export const secret = (d: Deps, bytes = 32): string => d.random(bytes).toString('base64url');

/** ttl (epoch seconds, for DynamoDB cleanup) and expiresAt (ms, checked by handlers). */
export function expiry(d: Deps, seconds: number): { ttl: number; expiresAt: number } {
  const at = d.now() + seconds * 1000;
  return { ttl: Math.ceil(at / 1000), expiresAt: at };
}

/** DynamoDB TTL deletes late, so every handler checks expiresAt itself. */
export const alive = (d: Deps, row: Item | undefined): row is Item =>
  !!row && (row.expiresAt === undefined || row.expiresAt > d.now());

/** Parses durations like 600, 10m, 2h, 30s into seconds. */
export function parseSeconds(label: string, v: unknown, min: number, max: number, fallback?: number): number | undefined {
  if (v === undefined || v === null || v === '') return fallback;
  const m = /^(\d+)\s*([smhd]?)$/.exec(String(v).trim());
  if (!m) throw badRequest(`${label} must be seconds, or a number with s, m, h or d`);
  const n = Number(m[1]) * ({ '': 1, s: 1, m: 60, h: 3600, d: 86400 } as Record<string, number>)[m[2]];
  if (n < min || n > max) throw badRequest(`${label} must be from ${min} to ${max} seconds`);
  return n;
}

export const isoNow = (d: Deps) => new Date(d.now()).toISOString();

export const expired = (d: Deps, row: Item): boolean => row.expiresAt !== undefined && row.expiresAt <= d.now();
