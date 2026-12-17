import { strict as assert } from 'node:assert';
import { randomUUID } from 'node:crypto';
import { apiClient, sampleOffering, until } from './lab4-client.mjs';
import { configuration } from '../services/shared/config.mjs';

const api = apiClient(configuration().peers.gateway);
const [admin, teacher, student, second, rejected, timeout] = await Promise.all(
  ['admin', 'teacher', 'student', 'second', 'rejected', 'timeout'].map(profile => api.token(profile))
);
const trace = (label, result) => console.log(label, JSON.stringify(result));
const terminal = async (account, location, status) => until(async () => {
  const result = await api.get(account, location);
  return result.body.status === status && result.body;
}, 12_000);
const gotCard = async (account, enrollmentId, kind) => until(async () => {
  const result = await api.get(account, '/api/v1/notifications?size=100');
  return result.body.items.find(card => card.enrollmentId === enrollmentId && card.kind === kind);
});
const newOffering = async (discipline) => {
  const result = await api.publish(admin, sampleOffering(teacher, 1, { discipline }));
  assert.equal(result.status, 201);
  return result.body.offeringId;
};
const enroll = async (actor, id, key) => {
  const result = await api.enroll(actor, id, key);
  assert.equal(result.status, 202);
  return result;
};

console.log('\nСценарий 1. Успешная запись и оценка');
const id = await newOffering('Базы данных. Успех');
const key = randomUUID();
const accepted = await enroll(student, id, key);
const location = accepted.headers.get('location');
trace('202, резерв создан', accepted.body);
assert.deepEqual((await enroll(student, id, key)).body, accepted.body);
const noSeats = await api.enroll(second, id);
assert.equal(noSeats.body.code, 'NO_SEATS');
trace('409, второму студенту места нет', noSeats.body.code);
trace('Запись завершена', await terminal(student, location, 'CONFIRMED'));
await until(async () => (await api.get(student, '/api/v1/memberships?size=100')).body.items.some(x => x.enrollmentId === accepted.body.enrollmentId));
trace('Уведомление', await gotCard(student, accepted.body.enrollmentId, 'ENROLLMENT_CONFIRMED'));
const grade = await api.request('/api/v1/grades', { method: 'POST', token: teacher.access_token, key: randomUUID(),
  body: { offeringId: id, studentId: student.sub, workId: randomUUID(), score: 5 } });
assert.equal(grade.status, 201);
trace('Оценка после двух внутренних REST-проверок', grade.body);

console.log('\nСценарий 2. Сбой и компенсация');
const timeoutCase = process.argv.includes('--timeout');
const failingStudent = timeoutCase ? timeout : rejected;
const failureId = await newOffering('Базы данных. Сбой');
const failing = await enroll(failingStudent, failureId);
const cancelled = await terminal(failingStudent, failing.headers.get('location'), 'CANCELLED');
assert.equal(cancelled.cancellationReason, timeoutCase ? 'TIMEOUT' : 'ACCESS_REJECTED');
trace('Заявка отменена', cancelled);
const { body: memberships } = await api.get(failingStudent, '/api/v1/memberships?size=100');
assert.ok(!memberships.items.some(item => item.enrollmentId === cancelled.enrollmentId));
trace('Уведомление', await gotCard(failingStudent, cancelled.enrollmentId, 'ENROLLMENT_CANCELLED'));
const replacement = await enroll(second, failureId);
trace('Второй студент занял освобождённое место', await terminal(second, replacement.headers.get('location'), 'CONFIRMED'));
console.log('\nОба сценария прошли.');
