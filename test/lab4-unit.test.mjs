import test from 'node:test';
import { strict as assert } from 'node:assert';
import { randomUUID } from 'node:crypto';
import { Readable } from 'node:stream';
import { openStore } from '../services/shared/store.mjs';
import { enrollment } from '../services/enrollment-service.mjs';
import { classroom } from '../services/classroom-service.mjs';
import { issueUser, profiles } from '../services/shared/auth.mjs';
import { broker } from '../mocks/broker.mjs';
import { sampleOffering } from '../scripts/lab4-client.mjs';

function testStore(t) {
  const db = openStore(':memory:');
  t.after(() => db.close());
  return db;
}
const secret = 'unit-test-local';
function context(body, extra) {
  const req = Readable.from([Buffer.from(JSON.stringify(body))]);
  req.headers = { 'content-type': 'application/json', ...extra };
  return { req, method: 'POST', path: '/api/v1/enrollments' };
}
function event(eventType, payload) {
  return { eventId: randomUUID(), eventType, occurredAt: '2026-01-01T10:00:00Z',
    schemaVersion: 1, correlationId: payload.enrollmentId, payload };
}

test('идемпотентность сохраняет результат и отклоняет тот же ключ с новым телом', t => {
  const db = testStore(t);
  let executions = 0;
  const create = () => ({ id: ++executions });
  const first = db.execute('student', 'submit', 'key', { a: 1, b: 2 }, create);
  assert.deepEqual(db.execute('student', 'submit', 'key', { b: 2, a: 1 }, create), first);
  assert.throws(() => db.execute('student', 'submit', 'key', { a: 2, b: 2 }, create), { code: 'IDEMPOTENCY_CONFLICT' });
  assert.equal(executions, 1);
});

test('просрочка освобождает ровно одно место и поздний ответ не подтверждает заявку', async t => {
  const db = testStore(t);
  let now = Date.now();
  const admission = { ...sampleOffering(profiles.teacher, 1), accepting: true };
  const instance = enrollment({ db, secret, reserveMs: 120000, clock: () => now,
    call: async () => ({ status: 200, data: admission }) });
  const offeringId = randomUUID();
  const accepted = await instance.handle(context({ offeringId }, {
    authorization: 'Bearer ' + issueUser(secret, profiles.student), 'idempotency-key': randomUUID(), 'x-lab-gateway': secret
  }));
  assert.equal(accepted.body.status, 'PENDING');
  now += 120000;
  const payload = { enrollmentId: accepted.body.enrollmentId, offeringId, studentId: profiles.student.sub };
  const prepared = event('classroom.access.prepared.v1', payload);
  instance.receive(prepared);
  instance.receive(prepared);
  instance.tick();
  assert.equal(db.one('SELECT status FROM enrollments').status, 'CANCELLED');
  assert.equal(db.one('SELECT used FROM capacity').used, 0);
  assert.deepEqual(db.all('SELECT message FROM outbox ORDER BY rowid').map(row => JSON.parse(row.message).eventType), [
    'classroom.access.prepare.v1', 'classroom.access.revoke.v1', 'enrollment.cancelled.v1'
  ]);
});

test('отзыв, пришедший раньше подготовки, оставляет доступ закрытым', t => {
  const db = testStore(t);
  const instance = classroom({ db, secret });
  const payload = { enrollmentId: randomUUID(), offeringId: randomUUID(), studentId: profiles.student.sub };
  const revoke = event('classroom.access.revoke.v1', { ...payload, reason: 'TIMEOUT' });
  const prepare = event('classroom.access.prepare.v1', { ...payload, schedule: sampleOffering(profiles.teacher).schedule });
  instance.receive(revoke);
  instance.receive(revoke);
  instance.receive(prepare);
  assert.equal(db.one('SELECT state FROM participation').state, 'REVOKED');
  assert.equal(db.all('SELECT message FROM outbox').length, 0);
});

test('брокер выдаёт копию события каждому подписчику и не добавляет дубликаты', async t => {
  const db = testStore(t);
  const app = broker({ db, secret });
  const request = (caller, path, body) => app({ ...context(body, { 'x-lab-broker': secret, 'x-lab-component': caller }), path });
  const payload = { enrollmentId: randomUUID(), offeringId: randomUUID(), studentId: profiles.student.sub };
  const msg = event('enrollment.confirmed.v1', payload);
  await request('enrollment', '/publish', msg);
  await request('enrollment', '/publish', msg);
  const classroom = (await request('classroom', '/next', { queue: 'classroom.access' })).body.delivery;
  const notification = (await request('notification', '/next', { queue: 'notification.enrollment' })).body.delivery;
  assert.deepEqual(classroom.message, msg);
  assert.deepEqual(notification.message, msg);
  await request('classroom', '/ack', { queue: 'classroom.access', receipt: classroom.receipt });
  assert.equal((await request('classroom', '/next', { queue: 'classroom.access' })).body.delivery, null);
  await assert.rejects(request('classroom', '/next', { queue: 'notification.enrollment' }), { code: 'FORBIDDEN' });
});

test('после трёх отложенных повторов брокер переводит сообщение в карантин', async t => {
  const db = testStore(t);
  let now = Date.now();
  const app = broker({ db, secret, clock: () => now });
  const request = (caller, path, body) => app({ ...context(body, { 'x-lab-broker': secret, 'x-lab-component': caller }), path });
  const payload = { enrollmentId: randomUUID(), offeringId: randomUUID(), studentId: profiles.student.sub };
  await request('enrollment', '/publish', event('enrollment.confirmed.v1', payload));
  const queue = 'notification.enrollment';
  for (const delay of [2000, 10000, 30000, 0]) {
    const { delivery } = (await request('notification', '/next', { queue })).body;
    assert.ok(delivery);
    await request('notification', '/nack', { queue, receipt: delivery.receipt, permanent: false });
    assert.equal((await request('notification', '/next', { queue })).body.delivery, null);
    now += delay;
  }
  assert.equal(db.one('SELECT state FROM queue_entries WHERE queue=?', queue).state, 'DEAD');
});
