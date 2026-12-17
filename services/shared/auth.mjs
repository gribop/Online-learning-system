import { createHmac, timingSafeEqual } from 'node:crypto';
import { Problem, forbidden, isUUID } from './http.mjs';

export const profiles = Object.freeze({
  admin: { sub: '00000000-0000-4000-8000-000000000001', role: 'admin' },
  teacher: { sub: '00000000-0000-4000-8000-000000000002', role: 'teacher' },
  student: { sub: '00000000-0000-4000-8000-000000000003', role: 'student' },
  second: { sub: '00000000-0000-4000-8000-000000000004', role: 'student' },
  rejected: { sub: '00000000-0000-4000-8000-000000000005', role: 'student' },
  timeout: { sub: '00000000-0000-4000-8000-000000000006', role: 'student' }
});
const issuer = 'lab4-local-identity-mock';
const encode = value => Buffer.from(JSON.stringify(value)).toString('base64url');
const signature = (input, secret) => createHmac('sha256', secret).update(input).digest();

function issue(secret, claims) {
  const raw = encode({ alg: 'HS256', typ: 'JWT' }) + '.' +
    encode({ ...claims, iss: issuer, exp: Math.floor(Date.now() / 1000) + 3600 });
  return raw + '.' + signature(raw, secret).toString('base64url');
}
export const issueUser = (secret, profile) => issue(secret, { ...profile, aud: 'learning-api' });
export const issueService = (secret, sub, aud, permission) => issue(secret, { sub, aud, scope: permission });

function readToken(req, secret, audience) {
  const authorization = req.headers.authorization;
  try {
    if (typeof authorization !== 'string' || !authorization.startsWith('Bearer ')) throw Error();
    const parts = authorization.slice(7).split('.');
    if (parts.length !== 3 || parts.some(x => !/^[\w-]+$/.test(x))) throw Error();
    const [header, payload, mac] = parts;
    const tokenHeader = JSON.parse(Buffer.from(header, 'base64url'));
    const claims = JSON.parse(Buffer.from(payload, 'base64url'));
    const actual = Buffer.from(mac, 'base64url');
    const expected = signature(header + '.' + payload, secret);
    if (actual.length !== expected.length || !timingSafeEqual(actual, expected) ||
        tokenHeader.alg !== 'HS256' || claims.iss !== issuer || claims.aud !== audience ||
        !Number.isInteger(claims.exp) || claims.exp <= Date.now() / 1000) throw Error();
    return claims;
  } catch {
    throw new Problem(401, 'UNAUTHENTICATED', 'Нужен действующий токен с правильной аудиторией.');
  }
}

export function user(req, secret, role) {
  const claims = readToken(req, secret, 'learning-api');
  if (!isUUID(claims.sub) || !['admin', 'student', 'teacher'].includes(claims.role) ||
      (role && claims.role !== role)) throw forbidden();
  return claims;
}
export function requirePrivateHeader(req, name, secret) {
  const value = req.headers[name];
  if (typeof value !== 'string' || Buffer.byteLength(value) !== Buffer.byteLength(secret) ||
      !timingSafeEqual(Buffer.from(value), Buffer.from(secret))) throw forbidden();
}
export function publicUser(req, secret, role) {
  requirePrivateHeader(req, 'x-lab-gateway', secret);
  return user(req, secret, role);
}
export function service(req, secret, audience, caller, permission) {
  const claims = readToken(req, secret, audience);
  if (claims.sub !== caller || claims.scope !== permission) throw forbidden();
}
