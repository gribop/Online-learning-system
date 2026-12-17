import { exactObject, dateTime, schedule } from './validation.mjs';
import { invalid, uuid } from './http.mjs';

export const exchange = 'learning.v1';
export const queueOwner = Object.freeze({
  'classroom.access': 'classroom', 'enrollment.access-results': 'enrollment', 'notification.enrollment': 'notification'
});
const routes = new Map([
  ['classroom.access.prepare.v1', ['enrollment', ['classroom.access']]],
  ['classroom.access.prepared.v1', ['classroom', ['enrollment.access-results']]],
  ['classroom.access.rejected.v1', ['classroom', ['enrollment.access-results']]],
  ['enrollment.confirmed.v1', ['enrollment', ['classroom.access', 'notification.enrollment']]],
  ['classroom.access.revoke.v1', ['enrollment', ['classroom.access']]],
  ['enrollment.cancelled.v1', ['enrollment', ['notification.enrollment']]]
]);

export function checkMessage(message) {
  exactObject(message, ['eventId', 'eventType', 'occurredAt', 'schemaVersion', 'correlationId', 'payload']);
  uuid(message.eventId, 'eventId');
  uuid(message.correlationId, 'correlationId');
  dateTime(message.occurredAt);
  const route = routes.get(message.eventType);
  if (!route || message.schemaVersion !== 1) throw invalid('Неизвестный вид или версия сообщения.');
  const fields = ['enrollmentId', 'offeringId', 'studentId'];
  const prepare = message.eventType === 'classroom.access.prepare.v1';
  const rejected = message.eventType === 'classroom.access.rejected.v1';
  const withReason = rejected || ['classroom.access.revoke.v1', 'enrollment.cancelled.v1'].includes(message.eventType);
  const payload = exactObject(message.payload, [...fields, ...(prepare ? ['schedule'] : []), ...(withReason ? ['reason'] : [])]);
  for (const field of fields) uuid(payload[field], field);
  if (message.correlationId !== payload.enrollmentId) throw invalid('correlationId должен совпадать с enrollmentId.');
  if (prepare) schedule(payload.schedule);
  if (withReason && !((!rejected && payload.reason === 'TIMEOUT') || payload.reason === 'ACCESS_REJECTED')) {
    throw invalid('Неизвестная причина завершения заявки.');
  }
  return { publisher: route[0], queues: route[1] };
}

export function startMessageLoop({ name, db, service, brokerUrl, secret, log = console, interval = 100 }) {
  const queue = Object.keys(queueOwner).find(value => queueOwner[value] === name);
  if (!queue) return async () => {};
  let current = null, stopping = false;
  const broker = async (path, body) => {
    const headers = { 'x-lab-broker': secret, 'x-lab-component': name, 'content-type': 'application/json' };
    const response = await fetch(brokerUrl + path, { method: 'POST', headers, body: JSON.stringify(body), signal: AbortSignal.timeout(1500) });
    if (!response.ok) {
      await response.body?.cancel();
      throw Error('Брокер ответил HTTP ' + response.status);
    }
    return response.json();
  };
  const errorLog = (error, event) => log.error(JSON.stringify({
    component: name, eventId: event?.eventId, correlationId: event?.correlationId, error: error.message
  }));
  async function cycle() {
    service.tick?.();
    const rows = db.all('SELECT id, message FROM outbox WHERE sent=0 ORDER BY rowid LIMIT 20');
    for (const row of rows) {
      await broker('/publish', JSON.parse(row.message));
      db.run('UPDATE outbox SET sent=1 WHERE id=?', row.id);
    }
    for (let count = 0; count < 10; count++) {
      const { delivery } = await broker('/next', { queue });
      if (!delivery) break;
      const { receipt, message } = delivery;
      let permanent = false, success = false;
      try {
        try {
          const route = checkMessage(message);
          if (!route.queues.includes(queue)) throw invalid('Сообщение предназначено для другой очереди.');
        } catch (error) {
          permanent = true;
          throw error;
        }
        service.receive(message);
        success = true;
        log.info(JSON.stringify({ component: name, event: message.eventType, eventId: message.eventId, correlationId: message.correlationId }));
      } catch (error) {
        errorLog(error, message);
      }
      await broker(success ? '/ack' : '/nack', { queue, receipt, ...(success ? {} : { permanent }) });
    }
  }
  const timer = setInterval(() => {
    if (!current && !stopping) {
      current = cycle().catch(error => errorLog(error)).finally(() => { current = null; });
    }
  }, interval);
  return async () => {
    stopping = true;
    clearInterval(timer);
    await current;
  };
}
