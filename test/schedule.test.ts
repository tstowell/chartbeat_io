import { test } from 'node:test';
import assert from 'node:assert/strict';
import { schedule } from '../src/core/push.ts';

const T0 = 1_000_000;
const p = (id: string, priority: string, sentAt: number, extra: Record<string, unknown> = {}) =>
  ({ id, priority, sentAt, displaySeconds: 60, dropAt: sentAt + 600_000, rooms: 'all', ended: {}, ...extra });

test('a lone push shows for its seconds, then nothing', () => {
  const pushes = [p('a', 'info', T0)];
  assert.equal(schedule(pushes, 'main', T0 + 1000).showing?.id, 'a');
  assert.equal(schedule(pushes, 'main', T0 + 61_000).showing, null);
});

test('info waits its turn behind a showing push', () => {
  const pushes = [p('a', 'info', T0), p('b', 'info', T0 + 10_000)];
  const s = schedule(pushes, 'main', T0 + 20_000);
  assert.equal(s.showing?.id, 'a');
  assert.deepEqual(s.waiting.map((w) => w.id), ['b']);
  const later = schedule(pushes, 'main', T0 + 70_000);
  assert.equal(later.showing?.id, 'b');
  assert.equal(later.showing?.startedAt, T0 + 60_000);
});

test('immediate, warning and critical replace a push of the same or lower priority', () => {
  const s1 = schedule([p('a', 'info', T0), p('b', 'immediate', T0 + 5000)], 'main', T0 + 6000);
  assert.equal(s1.showing?.id, 'b');
  assert.equal(s1.waiting.length, 0, 'a replaced push ends; it does not wait');
  const s2 = schedule([p('a', 'warning', T0), p('b', 'warning', T0 + 5000)], 'main', T0 + 6000);
  assert.equal(s2.showing?.id, 'b');
  const s3 = schedule([p('a', 'critical', T0), p('b', 'warning', T0 + 5000)], 'main', T0 + 6000);
  assert.equal(s3.showing?.id, 'a');
  assert.deepEqual(s3.waiting.map((w) => w.id), ['b'], 'a lower priority waits');
});

test('waiting pushes go highest priority first, then oldest', () => {
  const pushes = [p('a', 'critical', T0), p('i1', 'info', T0 + 1000), p('w1', 'warning', T0 + 2000), p('i2', 'info', T0 + 3000), p('w2', 'warning', T0 + 4000)];
  const order: string[] = [];
  for (let t = T0; t < T0 + 400_000; t += 1000) {
    const s = schedule(pushes, 'main', t);
    if (s.showing && order[order.length - 1] !== s.showing.id) order.push(s.showing.id);
  }
  assert.deepEqual(order, ['a', 'w1', 'w2', 'i1', 'i2']);
});

test('a push that has not started by its expiresIn is dropped', () => {
  const pushes = [p('a', 'critical', T0, { displaySeconds: 300 }), p('b', 'info', T0 + 1000, { dropAt: T0 + 100_000 })];
  const s = schedule(pushes, 'main', T0 + 301_000);
  assert.equal(s.showing, null);
  assert.equal(s.waiting.length, 0);
});

test('a dismissal ends a push everywhere, or only in its room', () => {
  const all = [p('a', 'info', T0, { ended: { '*': T0 + 5000 } })];
  assert.equal(schedule(all, 'main', T0 + 6000).showing, null);
  const office = [p('a', 'info', T0, { ended: { office: T0 + 5000 } })];
  assert.equal(schedule(office, 'office', T0 + 6000).showing, null);
  assert.equal(schedule(office, 'main', T0 + 6000).showing?.id, 'a');
});

test('pushes for other rooms are ignored', () => {
  const s = schedule([p('a', 'critical', T0, { rooms: ['office'] })], 'home', T0 + 1000);
  assert.equal(s.showing, null);
});
