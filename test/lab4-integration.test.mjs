import test from 'node:test';
import { strict as assert } from 'node:assert';
import { randomInt, randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync, readdirSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { startLab } from '../scripts/lab4-start.mjs';
import { apiClient, sampleOffering, until } from '../scripts/lab4-client.mjs';

async function availableBasePort() {
  for (let attempt = 0; attempt < 20; attempt++) {
    const base = randomInt(20000, 54000);
    const servers = Array.from({ length: 7 }, () => createServer());
    const results = await Promise.all(servers.map((server, offset) => new Promise(resolve => {
      server.once('error', () => resolve(false));
      server.listen(base + offset, '127.0.0.1', () => resolve(true));
    })));
    await Promise.all(servers.filter(server => server.listening).map(server => new Promise(resolve => server.close(resolve))));
    if (results.every(Boolean)) return base;
  }
  throw Error('Нет набора свободных тестовых портов.');
}

test('сквозные сценарии через Gateway и пять отдельных процессов', { timeout: 50000 }, async t => {
  const data = mkdtempSync(join(tmpdir(), 'online-learning-lab4-'));
  let lab;
  t.after(async () => {
    await lab?.stop();
    rmSync(data, { recursive: true, force: true });
  });
  lab = await startLab({ env: {
    LAB4_BASE_PORT: String(await availableBasePort()), LAB4_DATA_DIR: data, LAB4_RESERVE_MS: '2200', LAB4_DEMO_FAULTS: '1'
  }, stdio: 'ignore' });
  assert.equal(new Set([...lab.children.values()].map(child => child.pid)).size, 7);
  const api = apiClient(lab.url);
  const [admin, teacher, student, second, rejected, timeout] = await Promise.all(
    ['admin', 'teacher', 'student', 'second', 'rejected', 'timeout'].map(profile => api.token(profile))
  );
  async function publish(capacity = 1, overrides = {}) {
    const result = await api.publish(admin, sampleOffering(teacher, capacity, overrides));
    assert.equal(result.status, 201);
    return result.body.offeringId;
  }
  async function terminal(actor, request, status) {
    return until(async () => {
      const current = (await api.get(actor, request.headers.get('location'))).body;
      return current.status === status && current;
    });
  }
  async function membership(actor, enrollmentId) {
    return until(async () => {
      const result = await api.get(actor, '/api/v1/memberships?page=1&size=100');
      return result.body.items.find(item => item.enrollmentId === enrollmentId);
    });
  }
  async function notification(actor, enrollmentId, kind) {
    return until(async () => {
      const result = await api.get(actor, '/api/v1/notifications?size=100');
      return result.body.items.find(item => item.enrollmentId === enrollmentId && item.kind === kind);
    });
  }
  function problem(result, status, code) {
    assert.equal(result.status, status);
    assert.match(result.headers.get('content-type'), /application\/problem\+json/);
    assert.deepEqual(Object.keys(result.body).sort(), ['code', 'correlationId', 'detail', 'status', 'title', 'type']);
    assert.equal(result.body.status, status);
    assert.equal(result.body.code, code);
  }

  await t.test('контракт Catalog, авторизация, валидация и пагинация', async () => {
    problem(await api.request('/api/v1/offerings'), 401, 'UNAUTHENTICATED');
    problem(await api.publish(student, sampleOffering(teacher)), 403, 'FORBIDDEN');
    problem(await api.publish(admin, sampleOffering(teacher, 0)), 400, 'VALIDATION_ERROR');
    const key = randomUUID();
    const body = sampleOffering(teacher);
    const create = input => api.request('/api/v1/offerings', { method: 'POST', token: admin.access_token, body: input, key });
    const first = await create(body);
    assert.equal(first.status, 201);
    assert.deepEqual((await create(body)).body, first.body);
    problem(await create({ ...body, capacity: 2 }), 409, 'IDEMPOTENCY_CONFLICT');
    const page = await api.get(student, '/api/v1/offerings?size=1');
    assert.equal(page.body.items[0].offeringId, first.body.offeringId);
    assert.equal(page.body.total, 1);
    problem(await api.get(student, '/api/v1/offerings?size=101'), 400, 'VALIDATION_ERROR');
    problem(await api.get(student, '/internal/v1/offerings/' + first.body.offeringId + '/admission'), 404, 'NOT_FOUND');
    const direct = apiClient(lab.peers.catalog);
    problem(await direct.get(student, '/api/v1/offerings'), 403, 'FORBIDDEN');
  });

  await t.test('последнее место, повтор POST, подтверждение, кабинет и оценка', async () => {
    const offeringId = await publish();
    const key = randomUUID();
    const applicants = [student, second];
    const results = await Promise.all(applicants.map(actor => api.enroll(actor, offeringId, key)));
    assert.deepEqual(results.map(x => x.status).sort(), [202, 409]);
    const index = results.findIndex(x => x.status === 202);
    const [winner, loser] = [applicants[index], applicants[1 - index]];
    const [accepted, denied] = [results[index], results[1 - index]];
    problem(denied, 409, 'NO_SEATS');
    assert.equal(accepted.body.status, 'PENDING');
    assert.deepEqual((await api.enroll(winner, offeringId, key)).body, accepted.body);
    problem(await api.enroll(winner, offeringId), 409, 'ALREADY_ENROLLED');
    problem(await api.enroll(winner, randomUUID(), key), 409, 'IDEMPOTENCY_CONFLICT');
    problem(await api.get(loser, accepted.headers.get('location')), 404, 'NOT_FOUND');

    const confirmed = await terminal(winner, accepted, 'CONFIRMED');
    assert.equal(confirmed.enrollmentId, accepted.body.enrollmentId);
    assert.equal((await membership(winner, confirmed.enrollmentId)).offeringId, offeringId);
    assert.equal((await notification(winner, confirmed.enrollmentId, 'ENROLLMENT_CONFIRMED')).enrollmentId, confirmed.enrollmentId);
    assert.ok(!(await api.get(loser, '/api/v1/memberships')).body.items.some(x => x.offeringId === offeringId));
    const gradeKey = randomUUID();
    const grade = { offeringId, studentId: winner.sub, workId: randomUUID(), score: 5 };
    const record = (input, idem = gradeKey, author = teacher) => api.request('/api/v1/grades', {
      method: 'POST', token: author.access_token, key: idem, body: input
    });
    problem(await record({ ...grade, studentId: loser.sub }, randomUUID()), 409, 'PARTICIPATION_INACTIVE');
    problem(await record(grade, randomUUID(), admin), 403, 'FORBIDDEN');
    const created = await record(grade);
    assert.equal(created.status, 201);
    assert.deepEqual((await record(grade)).body, created.body);
    problem(await record(grade, randomUUID()), 409, 'GRADE_ALREADY_EXISTS');
    const personal = await api.get(winner, '/api/v1/grades');
    assert.deepEqual(personal.body.items, [created.body]);
    assert.deepEqual((await api.get(loser, '/api/v1/grades')).body.items, []);
  });

  await t.test('закрытый приём и отсутствие потока', async () => {
    const closed = await publish(1, { acceptUntil: '2020-01-01T10:00:00Z' });
    problem(await api.enroll(student, closed), 409, 'ADMISSION_CLOSED');
    problem(await api.enroll(student, randomUUID()), 404, 'OFFERING_NOT_FOUND');
  });

  for (const [label, actor, reason] of [['отказ подготовки', rejected, 'ACCESS_REJECTED'], ['истечение резерва', timeout, 'TIMEOUT']]) {
    await t.test(label + ' компенсируется и место получает другой студент', async () => {
      const offeringId = await publish();
      const accepted = await api.enroll(actor, offeringId);
      assert.equal(accepted.status, 202);
      const cancelled = await terminal(actor, accepted, 'CANCELLED');
      assert.equal(cancelled.cancellationReason, reason);
      await notification(actor, cancelled.enrollmentId, 'ENROLLMENT_CANCELLED');
      assert.ok(!(await api.get(actor, '/api/v1/memberships')).body.items.some(x => x.enrollmentId === cancelled.enrollmentId));
      const replacement = await api.enroll(second, offeringId);
      assert.equal(replacement.status, 202);
      await terminal(second, replacement, 'CONFIRMED');
      await membership(second, replacement.body.enrollmentId);
    });
  }
  assert.deepEqual(readdirSync(data).filter(name => name.endsWith('.sqlite')).sort(),
    ['broker.sqlite', 'catalog.sqlite', 'classroom.sqlite', 'enrollment.sqlite', 'gradebook.sqlite', 'notification.sqlite']);
});
