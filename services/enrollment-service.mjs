import { randomUUID } from 'node:crypto';
import { publicUser } from './shared/auth.mjs';
import { Problem, iso, json, missing, readJson, unavailable, uuid } from './shared/http.mjs';
import { exactObject, idempotencyKey } from './shared/validation.mjs';

const conflict = (code, detail) => new Problem(409, code, detail);
const representation = row => ({
  enrollmentId: row.id, offeringId: row.offeringId,
  status: row.status, expiresAt: iso(row.expires),
  ...(row.reason ? { cancellationReason: row.reason } : {})
});
const signal = row => ({ enrollmentId: row.id, offeringId: row.offeringId, studentId: row.studentId });
const operation = 'request-enrollment';

export function enrollment({ db, secret, call, reserveMs = 120_000, clock = Date.now }) {
  db.run('CREATE TABLE IF NOT EXISTS capacity (offeringId TEXT PRIMARY KEY, limitValue INTEGER NOT NULL, used INTEGER NOT NULL CHECK(used >= 0 AND used <= limitValue))');
  db.run([
    'CREATE TABLE IF NOT EXISTS enrollments (id TEXT PRIMARY KEY, offeringId TEXT NOT NULL REFERENCES capacity(offeringId),',
    "studentId TEXT NOT NULL, status TEXT NOT NULL CHECK(status IN ('PENDING','CONFIRMED','CANCELLED')),",
    'expires INTEGER NOT NULL, reason TEXT)'
  ].join(' '));
  db.run("CREATE UNIQUE INDEX IF NOT EXISTS active_enrollment ON enrollments(offeringId, studentId) WHERE status IN ('PENDING','CONFIRMED')");
  db.run("CREATE INDEX IF NOT EXISTS expiration ON enrollments(expires) WHERE status = 'PENDING'");
  const find = id => db.one('SELECT * FROM enrollments WHERE id = ?', id);

  function cancel(row, reason, now) {
    const update = db.run("UPDATE enrollments SET status='CANCELLED', reason=? WHERE id=? AND status='PENDING'", reason, row.id);
    if (update.changes !== 1) return;
    db.run('UPDATE capacity SET used=used-1 WHERE offeringId=?', row.offeringId);
    const payload = { ...signal(row), reason };
    db.emit('classroom.access.revoke.v1', payload, now);
    db.emit('enrollment.cancelled.v1', payload, now);
  }

  return {
    async handle({ req, method, path, correlationId }) {
      if (method === 'POST' && path === '/api/v1/enrollments') {
        const { sub } = publicUser(req, secret, 'student');
        const key = idempotencyKey(req);
        const body = exactObject(await readJson(req), ['offeringId']);
        const offeringId = uuid(body.offeringId, 'offeringId');
        const input = { offeringId };
        const replay = () => db.replay(sub, operation, key, input, clock());
        const previous = replay();
        if (previous) return previous;
        let catalog;
        try {
          catalog = await call('catalog', '/internal/v1/offerings/' + offeringId + '/admission', 'admission:read', correlationId);
        } catch (error) {
          const saved = replay();
          if (saved) return saved;
          throw error;
        }
        if (catalog.status === 404) throw new Problem(404, 'OFFERING_NOT_FOUND', 'Такого потока нет в каталоге.');
        if (catalog.status !== 200) throw unavailable();
        const admission = catalog.data;
        return db.execute(sub, operation, key, input, () => {
          const now = clock();
          if (!admission.accepting || now >= Date.parse(admission.acceptUntil)) {
            throw conflict('ADMISSION_CLOSED', 'Срок приёма заявок истёк.');
          }
          db.run('INSERT OR IGNORE INTO capacity VALUES (?, ?, 0)', offeringId, admission.capacity);
          if (db.one("SELECT id FROM enrollments WHERE offeringId=? AND studentId=? AND status IN ('PENDING','CONFIRMED')", offeringId, sub)) {
            throw conflict('ALREADY_ENROLLED', 'У студента уже есть действующая заявка.');
          }
          const acquired = db.run('UPDATE capacity SET used=used+1 WHERE offeringId=? AND used < limitValue', offeringId);
          if (acquired.changes !== 1) throw conflict('NO_SEATS', 'Все места потока уже заняты.');
          const row = { id: randomUUID(), offeringId, studentId: sub, status: 'PENDING', expires: now + reserveMs };
          db.run('INSERT INTO enrollments (id, offeringId, studentId, status, expires) VALUES (?, ?, ?, ?, ?)',
            row.id, row.offeringId, row.studentId, row.status, row.expires);
          db.emit('classroom.access.prepare.v1', { ...signal(row), schedule: admission.schedule }, now);
          return json(representation(row), 202, { location: '/api/v1/enrollments/' + row.id });
        }, clock());
      }
      const match = /^\/api\/v1\/enrollments\/([^/]+)$/.exec(path);
      if (method === 'GET' && match) {
        const { sub } = publicUser(req, secret, 'student');
        const row = find(uuid(match[1], 'enrollmentId'));
        if (!row || row.studentId !== sub) throw missing();
        return json(representation(row));
      }
      throw missing();
    },
    receive(event) {
      db.consume(event, () => {
        const payload = event.payload;
        const row = find(payload.enrollmentId);
        if (!row || row.offeringId !== payload.offeringId || row.studentId !== payload.studentId) {
          throw Error('Результат подготовки не соответствует заявке.');
        }
        if (row.status !== 'PENDING') return;
        const now = clock();
        if (now >= row.expires) return cancel(row, 'TIMEOUT', now);
        if (event.eventType === 'classroom.access.rejected.v1') return cancel(row, 'ACCESS_REJECTED', now);
        db.run("UPDATE enrollments SET status='CONFIRMED' WHERE id=? AND status='PENDING'", row.id);
        db.emit('enrollment.confirmed.v1', signal(row), now);
      });
    },
    tick() {
      const now = clock();
      const expired = db.all("SELECT id FROM enrollments WHERE status='PENDING' AND expires<=? ORDER BY expires LIMIT 100", now);
      if (expired.length) db.tx(() => {
        for (const { id } of expired) {
          const row = find(id);
          if (row.status === 'PENDING' && row.expires <= now) cancel(row, 'TIMEOUT', now);
        }
      });
    }
  };
}
