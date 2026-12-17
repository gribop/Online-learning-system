import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';

const titles = {
  400: 'Некорректный запрос', 401: 'Требуется токен', 403: 'Доступ запрещён',
  404: 'Ресурс не найден', 409: 'Конфликт состояния', 429: 'Слишком много запросов',
  503: 'Временная недоступность', 500: 'Внутренняя ошибка'
};
export class Problem extends Error {
  constructor(status, code, detail) {
    super(detail);
    this.status = status;
    this.code = code;
  }
}

export const invalid = (detail) => new Problem(400, 'VALIDATION_ERROR', detail);
export const forbidden = () => new Problem(403, 'FORBIDDEN', 'У вызывающего нет права на эту операцию.');
export const unavailable = () => new Problem(503, 'UNAVAILABLE', 'Зависимость временно недоступна.');
export const missing = () => new Problem(404, 'NOT_FOUND', 'Ресурс отсутствует или скрыт от текущего пользователя.');

export const UUID = /^[\da-f]{8}-[\da-f]{4}-[\da-f]{4}-[\da-f]{4}-[\da-f]{12}$/i;
export const isUUID = (value) => typeof value === 'string' && UUID.test(value);
export const uuid = (value, label) => {
  if (!isUUID(value)) throw invalid(label + ' должен быть UUID.');
  return value.toLowerCase();
};
export const json = (body, status = 200, headers = {}) => ({ status, body, headers });
export const iso = (ms = Date.now()) => new Date(ms).toISOString();
export const delay = (ms) => new Promise(resolve => setTimeout(resolve, ms));

export async function readJson(request, maxBytes = 64 * 1024) {
  if (request.headers['content-type']?.split(';')[0].trim().toLowerCase() !== 'application/json') {
    throw invalid('Используйте Content-Type application/json.');
  }
  let length = 0;
  const chunks = [];
  for await (const chunk of request) {
    length += chunk.length;
    if (length <= maxBytes) chunks.push(chunk);
  }
  if (length > maxBytes) throw invalid('Тело запроса превышает допустимый размер.');
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    throw invalid('Тело запроса должно содержать корректный JSON.');
  }
}

export function listen(handler, { name, port, log = console }) {
  const server = createServer(async (req, res) => {
    const correlationId = isUUID(req.headers['x-correlation-id']) ? req.headers['x-correlation-id'] : randomUUID();
    let result;
    let path = '/';
    try {
      const url = new URL(req.url, 'http://127.0.0.1');
      path = url.pathname;
      result = req.method === 'GET' && path === '/_health'
        ? json({ status: 'ok', component: name })
        : await handler({ req, url, path, method: req.method, correlationId });
    } catch (error) {
      const p = error instanceof Problem ? error : new Problem(500, 'INTERNAL_ERROR', 'Операцию не удалось завершить.');
      if (p.status >= 500) log.error(JSON.stringify({ component: name, correlationId, code: p.code, error: error.message }));
      result = json({
        type: 'https://learning.example.edu/problems/' + p.code.toLowerCase().replaceAll('_', '-'),
        title: titles[p.status], status: p.status, detail: p.message, code: p.code, correlationId
      }, p.status, { 'content-type': 'application/problem+json; charset=utf-8' });
    }
    res.writeHead(result.status, {
      'content-type': 'application/json; charset=utf-8', 'x-correlation-id': correlationId, ...result.headers
    });
    res.end(JSON.stringify(result.body));
    if (path !== '/_health' && !name.includes('broker')) {
      log.info(JSON.stringify({ component: name, method: req.method, path, status: result.status, correlationId }));
    }
  });
  server.requestTimeout = 10_000;
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', () => resolve(server));
  });
}
