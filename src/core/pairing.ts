// Pairing a screen: a code and a two-digit number shown on the screen, approved in one step with either key.
import type { Deps, Item, Principal } from '../lib/types.ts';
import { HttpError, badRequest, conflict } from '../lib/errors.ts';
import { alive, expired, checkBool, checkInt, checkName, checkTitle, expiry, isoNow, safeEqualHex, secret, sha256hex } from '../lib/common.ts';
import { requireRoom, unpairScreen } from './screens.ts';
import { pairKey, screenKey } from './rows.ts';

export const PAIR_SECONDS = 600;
export const POLL_INTERVAL = 5;
const STARTS_PER_ADDRESS = 5;
const MAX_WAITING = 20;
const BAD_CODES_BEFORE_LOCK = 5;

export const formatCode = (c: string) => `${c.slice(0, 4)}-${c.slice(4)}`;
export const normalizeCode = (c: unknown) => String(c ?? '').replace(/[^0-9]/g, '');
const ago = (d: Deps, t: number) => Math.max(0, Math.round((d.now() - t) / 1000));
const windowOf = (d: Deps) => Math.floor(d.now() / (PAIR_SECONDS * 1000));

function screenInfo(body: Item) {
  return {
    width: checkInt('width', body.width, 100, 10000, 1920)!,
    height: checkInt('height', body.height, 100, 10000, 1080)!,
    browser: typeof body.browser === 'string' ? body.browser.slice(0, 200) : 'unknown',
  };
}

/** Expired approvals whose screen never collected its token are removed here, and the owner gets an email. Nothing runs on a timer. */
export async function sweepPairings(d: Deps) {
  const now = d.now();
  for (const p of await d.table.scan({ pkPrefix: 'PAIR#', sk: 'META' })) {
    if (!expired(d, p)) continue;
    await d.table.delete(p.pk, p.sk);
    if (p.status === 'approved' && p.name) await dropUncollected(d, p.name, p);
  }
  for (const s of await d.table.scan({ pkPrefix: 'SCREEN#', sk: 'META' })) {
    if (!s.tokenHash && s.pendingSince && now - s.pendingSince > (PAIR_SECONDS + 60) * 1000) await dropUncollected(d, s.name, s);
  }
}

async function dropUncollected(d: Deps, name: string, info: Item) {
  const s = await d.table.get(`SCREEN#${name}`, 'META');
  if (!s || s.tokenHash) return;
  await d.table.delete(`SCREEN#${name}`, 'META');
  await d.alerts.publish(`chartbeat: pairing for ${name} expired`,
    `The pairing approved as ${name} (room ${s.room}) by the ${s.pairedBy ?? info.approvedBy ?? 'unknown'} key was never collected by its screen within 10 minutes, so nothing was paired.\n` +
    `Screen: ${s.width}x${s.height}, ${s.browser}, asked from ${s.pairedFrom ?? 'unknown address'}.`);
}

export async function startPairing(d: Deps, body: Item, sourceIp: string) {
  await sweepPairings(d);
  const info = screenInfo(body);
  const n = await d.table.add(`RATE#pairstart#${sourceIp}`, String(windowOf(d)), 'count', 1, expiry(d, PAIR_SECONDS * 2));
  if (n > STARTS_PER_ADDRESS) throw new HttpError(429, 'rate_limited', 'Too many pairing starts from this address', {}, { 'Retry-After': '60' });
  const waiting = (await d.table.scan({ pkPrefix: 'PAIR#', sk: 'META' })).filter((p) => alive(d, p) && p.status === 'pending');
  if (waiting.length >= MAX_WAITING) throw new HttpError(429, 'too_many_waiting', 'Too many screens waiting to pair', {}, { 'Retry-After': '60' });

  const deviceCode = secret(d);
  const number = 10 + (d.random(1)[0] % 90);
  for (let i = 0; i < 8; i++) {
    const code = String(d.random(4).readUInt32BE(0) % 100_000_000).padStart(8, '0');
    const row = {
      ...pairKey(code), userCode: code, deviceCodeHash: sha256hex(deviceCode), number, status: 'pending', wrong: 0,
      ...info, sourceAddress: sourceIp, startedAt: d.now(), ...expiry(d, PAIR_SECONDS),
    };
    if (await d.table.put(row, { ifNotExists: true })) {
      return { userCode: formatCode(code), number, deviceCode, expiresIn: PAIR_SECONDS, interval: POLL_INTERVAL };
    }
  }
  throw new HttpError(503, 'busy', 'Could not pick a free code; try again');
}

const pollError = (error: string, status = 400) => new HttpError(status, error, error);

export async function pollPairing(d: Deps, body: Item) {
  const code = normalizeCode(body.userCode);
  const row = code.length === 8 ? await d.table.get(`PAIR#${code}`, 'META') : undefined;
  if (!alive(d, row)) throw pollError('expired_token');
  if (typeof body.deviceCode !== 'string' || !safeEqualHex(sha256hex(body.deviceCode), row.deviceCodeHash)) throw pollError('access_denied');
  const now = d.now();
  if (row.status === 'pending') {
    const tooFast = row.lastPollAt && now - row.lastPollAt < (POLL_INTERVAL - 0.5) * 1000;
    await d.table.put({ ...row, lastPollAt: now }, { ifEquals: { status: 'pending' } });
    throw pollError(tooFast ? 'slow_down' : 'authorization_pending');
  }
  // Approved: hand the token over once. The pending row goes as it's handed over.
  const taken = await d.table.delete(row.pk, row.sk, { ifExists: true });
  if (!taken) throw pollError('expired_token');
  const screen = await d.table.get(`SCREEN#${taken.name}`, 'META');
  if (!screen) throw pollError('expired_token');
  const token = `${taken.name}.${secret(d)}`;
  screen.tokenHash = sha256hex(token);
  screen.tokenIssuedAt = now;
  delete screen.pendingSince;
  await d.table.put(screen);
  d.log('paired', { screen: taken.name, room: screen.room });
  return { screenToken: token, name: screen.name, title: screen.title ?? screen.name, room: screen.room };
}

export async function listPairings(d: Deps) {
  await sweepPairings(d);
  return (await d.table.scan({ pkPrefix: 'PAIR#', sk: 'META' }))
    .filter((p) => alive(d, p) && p.status === 'pending')
    .sort((a, b) => a.startedAt - b.startedAt)
    .map((p) => ({
      code: formatCode(p.userCode), width: p.width, height: p.height, browser: p.browser,
      askedSecondsAgo: ago(d, p.startedAt), expiresInSeconds: Math.max(0, Math.round((p.expiresAt - d.now()) / 1000)), wrongNumbers: p.wrong ?? 0,
    }));
}

export async function approvePairing(d: Deps, who: Principal, body: Item) {
  await sweepPairings(d);
  const lock = await d.table.get('PAIRLOCK', 'META');
  if (alive(d, lock)) {
    throw new HttpError(423, 'locked', 'Pairing approval is locked for 10 minutes after five unknown codes', {
      retryAfterSeconds: Math.round((lock.expiresAt - d.now()) / 1000),
    });
  }
  // Inputs first, so a typo in the name doesn't cost a try.
  const name = checkName('Screen', body.name);
  const title = checkTitle(body.title) ?? name;
  const roomName = body.room === undefined || body.room === null || body.room === '' ? 'main' : checkName('Room', body.room);
  const replace = checkBool('replace', body.replace) ?? false;
  const number = Number(body.number);
  if (!Number.isInteger(number)) throw badRequest('number must be the two-digit number shown beside the code');

  const code = normalizeCode(body.code);
  const row = code.length === 8 ? await d.table.get(`PAIR#${code}`, 'META') : undefined;
  if (!alive(d, row) || row.status !== 'pending') {
    const fails = await d.table.add('RATE#pairfail#all', String(windowOf(d)), 'count', 1, expiry(d, PAIR_SECONDS * 2));
    if (fails >= BAD_CODES_BEFORE_LOCK) {
      await d.table.put({ pk: 'PAIRLOCK', sk: 'META', since: d.now(), ...expiry(d, PAIR_SECONDS) });
      await d.alerts.publish('chartbeat: pairing approval locked',
        `Five unknown or expired pairing codes were tried in 10 minutes, the last by the ${who.name} key, so approval is locked for 10 minutes (${isoNow(d)}).`);
    }
    throw new HttpError(404, 'unknown_code', 'No screen is waiting with that code. It may have expired; the screen shows a new one by itself.');
  }

  const room = await requireRoom(d, roomName);
  const existing = await d.table.get(`SCREEN#${name}`, 'META');
  if (existing && !replace) throw conflict('name_taken', `A screen called ${name} already exists; pass replace to unpair it first`);

  if (number !== row.number) {
    // Each wrong guess is counted with a conditional write on the count it read, so guesses sent in parallel
    // can't all write the same count and get past pairNumberMaxTries.
    let cur: Item = row;
    let wrong = 0;
    for (let attempt = 0; ; attempt++) {
      wrong = (cur.wrong ?? 0) + 1;
      if (wrong >= d.config.pairNumberMaxTries) break;
      if (await d.table.put({ ...cur, wrong }, { ifEquals: { status: 'pending', wrong: cur.wrong ?? 0 } })) break;
      const again = await d.table.get(row.pk, row.sk);
      if (!alive(d, again) || again.status !== 'pending' || attempt >= 10) throw new HttpError(404, 'unknown_code', 'That pairing was just used or ended');
      cur = again;
    }
    if (wrong >= d.config.pairNumberMaxTries) {
      const ended = await d.table.delete(row.pk, row.sk, { ifExists: true });
      if (!ended) throw new HttpError(404, 'unknown_code', 'That pairing was just used or ended');
      await d.alerts.publish('chartbeat: pairing ended after wrong numbers',
        `Pairing code ${formatCode(code)} was ended after ${wrong} wrong numbers, the last by the ${who.name} key (${isoNow(d)}).\n` +
        `The screen (${row.width}x${row.height}, ${row.browser}) asked from ${row.sourceAddress}. It will show a new code.`);
      throw conflict('pairing_ended', 'Wrong number. That was the last try, so this pairing has ended; the screen will show a new code.');
    }
    throw conflict('wrong_number', `Wrong number for that code. ${d.config.pairNumberMaxTries - wrong} tries left.`, { triesLeft: d.config.pairNumberMaxTries - wrong });
  }

  if (existing && replace) {
    if (existing.tokenHash) await unpairScreen(d, name, who.name, 'replaced');
    else await d.table.delete(`SCREEN#${name}`, 'META');
  }
  const approved = await d.table.put({ ...row, status: 'approved', name, title, room: room.name, replace, approvedBy: who.name, approvedAt: d.now() },
    { ifEquals: { status: 'pending' } });
  if (!approved) throw new HttpError(404, 'unknown_code', 'That pairing was just used or ended');
  await d.table.put({
    ...screenKey(name), name, title, room: room.name, theme: 'dark', width: row.width, height: row.height, browser: row.browser,
    pairedAt: isoNow(d), pairedBy: who.name, pairedFrom: row.sourceAddress, pendingSince: d.now(),
  });
  await d.alerts.publish(`chartbeat: screen ${name} paired`,
    `Screen ${name} ("${title}") was paired into room ${room.name} by the ${who.name} key at ${isoNow(d)}.\n` +
    `Screen: ${row.width}x${row.height}, ${row.browser}, asked from ${row.sourceAddress} ${ago(d, row.startedAt)} s earlier.\n` +
    `If you don't know this screen, unpair it: chartbeat screen unpair ${name}`);
  return { name, title, room: room.name, width: row.width, height: row.height, browser: row.browser, askedSecondsAgo: ago(d, row.startedAt), replaced: !!(existing && replace) };
}

// ---------- screen tokens, tickets and connections ----------

/** The first 16 hex characters of a token's hash: enough to tell tokens apart, passed from the authorizer to the handlers. */
export const tokenId = (hash: string) => hash.slice(0, 16);

/**
 * Loads the screen a screen credential belongs to, and checks that the credential is still that screen's token.
 * The authorizer caches its answer for up to 5 minutes, so after a screen is replaced or unpaired, an old token
 * can still get past it; this check refuses it. With currentOnly, the previous token (kept for 5 minutes after a
 * rotation) doesn't count, so an old token can't rotate the new one away.
 */
export async function requireScreen(d: Deps, who: Principal, opts: { currentOnly?: boolean } = {}): Promise<Item> {
  const screen = await d.table.get(`SCREEN#${who.name}`, 'META');
  if (!screen?.tokenHash) throw new HttpError(401, 'unpaired', 'This screen is not paired');
  const id = who.type === 'screen' ? who.tokenId : undefined;
  if (!id) throw new HttpError(401, 'unpaired', 'This credential does not name a screen token');
  const current = safeEqualHex(id, tokenId(screen.tokenHash));
  const previous = !opts.currentOnly && !!screen.prevTokenHash && screen.prevTokenValidUntil > d.now() && safeEqualHex(id, tokenId(screen.prevTokenHash));
  if (!current && !previous) throw new HttpError(401, 'unpaired', 'This screen token has been replaced');
  return screen;
}

export async function issueTicket(d: Deps, who: Principal, body: Item) {
  const screen = await requireScreen(d, who);
  const screenName = screen.name as string;
  const info = screenInfo({ width: body.width ?? screen.width, height: body.height ?? screen.height, browser: body.browser ?? screen.browser });
  Object.assign(screen, info, { lastSeenAt: isoNow(d) });
  await d.table.put(screen);
  const ticket = secret(d);
  await d.table.put({ pk: `TICKET#${ticket}`, sk: 'META', screen: screenName, ...expiry(d, 60) });
  return { ticket, expiresIn: 60 };
}

export const MAX_CONNECTIONS = 3;

export async function redeemTicket(d: Deps, ticket: unknown, connectionId: string) {
  if (typeof ticket !== 'string' || ticket.length < 20 || ticket.length > 100) throw new HttpError(401, 'bad_ticket', 'No ticket');
  const row = await d.table.delete(`TICKET#${ticket}`, 'META', { ifExists: true });
  if (!alive(d, row)) throw new HttpError(401, 'bad_ticket', 'Ticket unknown, used or expired');
  const screen = await d.table.get(`SCREEN#${row.screen}`, 'META');
  if (!screen?.tokenHash) throw new HttpError(401, 'unpaired', 'This screen is not paired');
  const live = (await d.table.query(`SCREEN#${row.screen}`, 'CONN#')).filter((c) => alive(d, c));
  if (live.length >= MAX_CONNECTIONS) throw new HttpError(429, 'too_many_connections', 'This screen already has 3 connections');
  const exp = expiry(d, 2 * 3600);
  await d.table.put({ pk: `SCREEN#${row.screen}`, sk: `CONN#${connectionId}`, connectionId, screen: row.screen, room: screen.room,
    width: screen.width, height: screen.height, theme: screen.theme ?? 'dark', connectedAt: d.now(), ...exp });
  await d.table.put({ pk: `CONNID#${connectionId}`, sk: 'META', screen: row.screen, ...exp });
  return { screen: row.screen };
}

export async function disconnect(d: Deps, connectionId: string) {
  const row = await d.table.delete(`CONNID#${connectionId}`, 'META', { ifExists: true });
  if (row) await d.table.delete(`SCREEN#${row.screen}`, `CONN#${connectionId}`);
}

export async function rotateToken(d: Deps, who: Principal) {
  if (!d.config.screenTokenMaxAgeDays) throw new HttpError(404, 'rotation_off', 'Token rotation is off (screenTokenMaxAgeDays is 0)');
  const screen = await requireScreen(d, who, { currentOnly: true });
  const screenName = screen.name as string;
  const token = `${screenName}.${secret(d)}`;
  screen.prevTokenHash = screen.tokenHash;
  screen.prevTokenValidUntil = d.now() + 5 * 60 * 1000;
  screen.tokenHash = sha256hex(token);
  screen.tokenIssuedAt = d.now();
  await d.table.put(screen);
  return { screenToken: token, rotateAfterDays: d.config.screenTokenMaxAgeDays / 2 };
}

// ---------- credentials ----------

export type AuthResult = { isAuthorized: false } | { isAuthorized: true; context: { principalType: 'sender' | 'screen'; name: string; tokenId?: string } };

export const isScreenRoute = (routeKey: string) => / \/v1\/screen\//.test(routeKey) || routeKey.startsWith('/v1/screen/');

export function bearer(header: unknown): string | undefined {
  if (typeof header !== 'string') return undefined;
  const m = /^Bearer\s+(\S{16,512})$/i.exec(header.trim());
  return m?.[1];
}

export async function checkSenderKey(d: Deps, token: string | undefined): Promise<string | undefined> {
  if (!token) return undefined;
  const h = sha256hex(token);
  let found: string | undefined;
  for (const k of await d.keys.hashes()) if (safeEqualHex(h, k.hash) && !found) found = k.name;
  return found;
}

/** Returns the screen's name and the id of the token that matched (current or, briefly after a rotation, previous). */
export async function checkScreenToken(d: Deps, token: string | undefined): Promise<{ name: string; tokenId: string } | undefined> {
  if (!token) return undefined;
  const dot = token.lastIndexOf('.');
  const name = token.slice(0, dot);
  if (dot < 1 || !/^[a-z0-9][a-z0-9-]{0,31}$/.test(name)) return undefined;
  const screen = await d.table.get(`SCREEN#${name}`, 'META');
  if (!screen?.tokenHash) return undefined;
  const h = sha256hex(token);
  const maxAge = d.config.screenTokenMaxAgeDays * 86400 * 1000;
  if (safeEqualHex(h, screen.tokenHash)) {
    if (maxAge && screen.tokenIssuedAt && d.now() - screen.tokenIssuedAt > maxAge) return undefined;
    return { name, tokenId: tokenId(h) };
  }
  if (screen.prevTokenHash && screen.prevTokenValidUntil > d.now() && safeEqualHex(h, screen.prevTokenHash)) return { name, tokenId: tokenId(h) };
  return undefined;
}

/** The HTTP API authorizer: API keys only on sender routes, screen tokens only on screen routes. */
export async function authorize(d: Deps, routeKey: string, authorization: unknown): Promise<AuthResult> {
  const token = bearer(authorization);
  if (isScreenRoute(routeKey)) {
    const found = await checkScreenToken(d, token);
    return found ? { isAuthorized: true, context: { principalType: 'screen', name: found.name, tokenId: found.tokenId } } : { isAuthorized: false };
  }
  const name = await checkSenderKey(d, token);
  return name ? { isAuthorized: true, context: { principalType: 'sender', name } } : { isAuthorized: false };
}
