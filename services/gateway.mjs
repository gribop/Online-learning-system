import { issueUser, profiles, user } from './shared/auth.mjs';
import { Problem, invalid, json, missing, readJson, unavailable } from './shared/http.mjs';
import { exactObject } from './shared/validation.mjs';

const paths = new Map([
  ['offerings', 'catalog'], ['enrollments', 'enrollment'], ['memberships', 'classroom'],
  ['grades', 'gradebook'], ['notifications', 'notification']
]);
export function gateway({ secret, peers }) {
  const windows = new Map();
  return async ({ req, method, path, url, correlationId }) => {
    if (method === 'POST' && path === '/_demo/token') {
      const body = exactObject(await readJson(req), ['profile']);
      if (typeof body.profile !== 'string' || !Object.hasOwn(profiles, body.profile)) throw invalid('Неизвестный локальный профиль.');
      const profile = profiles[body.profile];
      return json({ access_token: issueUser(secret, profile), token_type: 'Bearer', sub: profile.sub, role: profile.role });
    }
    const resource = /^\/api\/v1\/([a-z]+)(?:\/[^/]+)?$/.exec(path)?.[1];
    if (!resource || !paths.has(resource) || !['GET', 'POST'].includes(method)) throw missing();
    const { sub } = user(req, secret);
    const minute = Math.floor(Date.now() / 60_000);
    const window = windows.get(sub);
    const count = window?.minute === minute ? window.count + 1 : 1;
    windows.set(sub, { minute, count });
    if (count > 180) throw new Problem(429, 'RATE_LIMITED', 'Повторите запрос после паузы.');
    const headers = {
      authorization: req.headers.authorization,
      'x-correlation-id': correlationId,
      'x-lab-gateway': secret
    };
    if (req.headers['idempotency-key'] !== undefined) headers['idempotency-key'] = req.headers['idempotency-key'];
    let body;
    if (method === 'POST') {
      body = JSON.stringify(await readJson(req));
      headers['content-type'] = 'application/json';
    }
    try {
      const response = await fetch(peers[paths.get(resource)] + path + url.search, {
        method, headers, body, signal: AbortSignal.timeout(2500)
      });
      const pass = {};
      for (const header of ['location', 'content-type']) {
        const value = response.headers.get(header);
        if (value) pass[header] = value;
      }
      return json(await response.json(), response.status, pass);
    } catch {
      throw unavailable();
    }
  };
}
