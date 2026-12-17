import { randomUUID } from 'node:crypto';
import { publicUser } from './shared/auth.mjs';
import { Problem, forbidden, iso, json, missing, readJson, unavailable, uuid } from './shared/http.mjs';
import { unpack } from './shared/store.mjs';
import { exactObject, idempotencyKey, integer, pagination, pageResult } from './shared/validation.mjs';

const operation = 'record-grade';
export function gradebook({ db, secret, call, clock = Date.now }) {
  db.run([
    'CREATE TABLE IF NOT EXISTS grades (id TEXT PRIMARY KEY, offeringId TEXT NOT NULL, studentId TEXT NOT NULL, workId TEXT NOT NULL,',
    'gradedAt TEXT NOT NULL, data TEXT NOT NULL, UNIQUE(offeringId,studentId,workId))'
  ].join(' '));

  return {
    async handle({ req, method, path, url, correlationId }) {
      if (path !== '/api/v1/grades') throw missing();
      if (method === 'GET') {
        const { sub } = publicUser(req, secret, 'student');
        const page = pagination(url);
        const items = db.all('SELECT data FROM grades WHERE studentId=? ORDER BY gradedAt DESC,id DESC LIMIT ? OFFSET ?',
          sub, page.size, page.offset).map(unpack);
        return json(pageResult(items, page, db.one('SELECT count(*) AS total FROM grades WHERE studentId=?', sub).total));
      }
      if (method !== 'POST') throw missing();
      const { sub: teacherId } = publicUser(req, secret, 'teacher');
      const key = idempotencyKey(req);
      const body = exactObject(await readJson(req), ['offeringId', 'studentId', 'workId', 'score']);
      const input = {
        offeringId: uuid(body.offeringId, 'offeringId'), studentId: uuid(body.studentId, 'studentId'),
        workId: uuid(body.workId, 'workId'), score: integer(body.score, 'score', 2, 5)
      };
      const replay = () => db.replay(teacherId, operation, key, input, clock());
      const previous = replay();
      if (previous) return previous;
      const base = '/internal/v1/offerings/' + input.offeringId;
      let assignment, access;
      try {
        [assignment, access] = await Promise.all([
          call('catalog', base + '/teaching-assignment', 'teaching-assignment:read', correlationId),
          call('classroom', base + '/students/' + input.studentId + '/access', 'student-access:read', correlationId)
        ]);
      } catch (error) {
        const saved = replay();
        if (saved) return saved;
        throw error;
      }
      if (assignment.status === 404) throw new Problem(404, 'OFFERING_NOT_FOUND', 'Такого потока нет в каталоге.');
      if (assignment.status !== 200 || access.status !== 200) throw unavailable();
      if (assignment.data.teacherId !== teacherId) throw forbidden();
      if (!access.data.active) throw new Problem(409, 'PARTICIPATION_INACTIVE', 'У студента нет активного участия.');
      return db.execute(teacherId, operation, key, input, () => {
        if (db.one('SELECT id FROM grades WHERE offeringId=? AND studentId=? AND workId=?', input.offeringId, input.studentId, input.workId)) {
          throw new Problem(409, 'GRADE_ALREADY_EXISTS', 'Оценка за эту работу уже выставлена.');
        }
        const grade = { gradeId: randomUUID(), ...input, teacherId, gradedAt: iso(clock()) };
        db.run('INSERT INTO grades VALUES (?, ?, ?, ?, ?, ?)', grade.gradeId, input.offeringId,
          input.studentId, input.workId, grade.gradedAt, JSON.stringify(grade));
        return json(grade, 201);
      }, clock());
    }
  };
}
