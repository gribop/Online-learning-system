import { randomUUID } from 'node:crypto';
import { delay } from '../services/shared/http.mjs';

export function apiClient(base) {
  async function request(path, { method = 'GET', token, body, key } = {}) {
    const headers = {};
    if (token) headers.authorization = 'Bearer ' + token;
    if (key) headers['idempotency-key'] = key;
    if (body !== undefined) headers['content-type'] = 'application/json';
    const response = await fetch(base + path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(6000) });
    return { status: response.status, headers: response.headers, body: await response.json() };
  }
  return {
    request,
    async token(profile) {
      const result = await request('/_demo/token', { method: 'POST', body: { profile } });
      if (result.status !== 200) throw Error('Не удалось получить локальный токен для ' + profile);
      return result.body;
    },
    publish(account, input) {
      return request('/api/v1/offerings', { method: 'POST', token: account.access_token, body: input, key: randomUUID() });
    },
    enroll(account, offeringId, key = randomUUID()) {
      return request('/api/v1/enrollments', { method: 'POST', token: account.access_token, body: { offeringId }, key });
    },
    get(account, path) {
      return request(path, { token: account.access_token });
    }
  };
}
export function sampleOffering(teacher, capacity = 1, overrides = {}) {
  return {
    discipline: 'Базы данных', teacherId: teacher.sub, capacity,
    acceptUntil: new Date(Date.now() + 60 * 60 * 1000).toISOString(),
    schedule: [{ day: 'MON', start: '09:00', end: '10:30', room: 'А-101' }],
    ...overrides
  };
}
export async function until(check, timeout = 8000) {
  const end = Date.now() + timeout;
  do {
    const result = await check();
    if (result) return result;
    await delay(100);
  } while (Date.now() < end);
  throw Error('Ожидаемое состояние не наступило в течение ' + timeout + ' мс.');
}
