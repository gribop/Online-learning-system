import { publicUser, service, profiles } from './shared/auth.mjs';
import { json, missing, uuid } from './shared/http.mjs';
import { pagination, pageResult } from './shared/validation.mjs';

export function classroom({ db, secret, demoFaults = false, clock = Date.now }) {
  db.run([
    'CREATE TABLE IF NOT EXISTS participation (id TEXT PRIMARY KEY, offeringId TEXT NOT NULL, studentId TEXT NOT NULL,',
    "state TEXT NOT NULL CHECK(state IN ('PREPARED','ACTIVE','REVOKED')), schedule TEXT)"
  ].join(' '));
  db.run("CREATE UNIQUE INDEX IF NOT EXISTS active_participant ON participation(offeringId, studentId) WHERE state='ACTIVE'");

  return {
    handle({ req, method, path, url }) {
      if (method === 'GET' && path === '/api/v1/memberships') {
        const { sub } = publicUser(req, secret, 'student');
        const page = pagination(url);
        const items = db.all(
          "SELECT id, offeringId, schedule FROM participation WHERE studentId=? AND state='ACTIVE' ORDER BY id LIMIT ? OFFSET ?",
          sub, page.size, page.offset
        ).map(row => ({ enrollmentId: row.id, offeringId: row.offeringId, schedule: JSON.parse(row.schedule) }));
        const { total } = db.one("SELECT count(*) AS total FROM participation WHERE studentId=? AND state='ACTIVE'", sub);
        return json(pageResult(items, page, total));
      }
      const match = /^\/internal\/v1\/offerings\/([^/]+)\/students\/([^/]+)\/access$/.exec(path);
      if (method === 'GET' && match) {
        service(req, secret, 'classroom', 'gradebook', 'student-access:read');
        const offeringId = uuid(match[1], 'offeringId');
        const studentId = uuid(match[2], 'studentId');
        const active = Boolean(db.one("SELECT id FROM participation WHERE offeringId=? AND studentId=? AND state='ACTIVE'", offeringId, studentId));
        return json({ offeringId, studentId, active });
      }
      throw missing();
    },
    receive(event) {
      db.consume(event, () => {
        const { enrollmentId, offeringId, studentId, schedule } = event.payload;
        const identity = { enrollmentId, offeringId, studentId };
        const row = db.one('SELECT * FROM participation WHERE id=?', enrollmentId);
        if (row && (row.studentId !== studentId || row.offeringId !== offeringId)) throw Error('Команда не соответствует участию.');
        if (event.eventType === 'classroom.access.prepare.v1') {
          if (row) return;
          if (demoFaults && studentId === profiles.rejected.sub) {
            db.emit('classroom.access.rejected.v1', { ...identity, reason: 'ACCESS_REJECTED' }, clock());
            return;
          }
          db.run("INSERT INTO participation VALUES (?, ?, ?, 'PREPARED', ?)", enrollmentId, offeringId, studentId, JSON.stringify(schedule));
          if (!demoFaults || studentId !== profiles.timeout.sub) db.emit('classroom.access.prepared.v1', identity, clock());
          return;
        }
        if (event.eventType === 'classroom.access.revoke.v1') {
          if (row?.state === 'ACTIVE') throw Error('Получена команда отзыва для активного участия.');
          db.run([
            "INSERT INTO participation VALUES (?, ?, ?, 'REVOKED', NULL)",
            "ON CONFLICT(id) DO UPDATE SET state='REVOKED', schedule=NULL"
          ].join(' '), enrollmentId, offeringId, studentId);
          return;
        }
        if (!row || row.state === 'REVOKED') throw Error('Подтверждена заявка без подготовленного участия.');
        db.run("UPDATE participation SET state='ACTIVE' WHERE id=? AND state='PREPARED'", enrollmentId);
      });
    }
  };
}
