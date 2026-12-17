import { randomUUID } from 'node:crypto';
import { publicUser, service } from './shared/auth.mjs';
import { invalid, json, missing, readJson, uuid } from './shared/http.mjs';
import { unpack } from './shared/store.mjs';
import { dateTime, exactObject, idempotencyKey, integer, pagination, pageResult, schedule } from './shared/validation.mjs';

export function catalog({ db, secret, clock = Date.now }) {
  db.run('CREATE TABLE IF NOT EXISTS offerings (id TEXT PRIMARY KEY, data TEXT NOT NULL)');
  const find = id => {
    const row = db.one('SELECT data FROM offerings WHERE id = ?', id);
    if (!row) throw missing();
    return unpack(row);
  };

  return {
    async handle({ req, method, path, url }) {
      if (path === '/api/v1/offerings' && method === 'GET') {
        publicUser(req, secret);
        const page = pagination(url);
        const items = db.all('SELECT data FROM offerings ORDER BY id LIMIT ? OFFSET ?', page.size, page.offset).map(unpack);
        return json(pageResult(items, page, db.one('SELECT count(*) AS total FROM offerings').total));
      }
      if (path === '/api/v1/offerings' && method === 'POST') {
        const { sub } = publicUser(req, secret, 'admin');
        const key = idempotencyKey(req);
        const body = exactObject(await readJson(req), ['discipline', 'teacherId', 'capacity', 'acceptUntil', 'schedule']);
        if (typeof body.discipline !== 'string' || !body.discipline.trim()) throw invalid('Укажите название дисциплины.');
        const payload = {
          discipline: body.discipline, teacherId: uuid(body.teacherId, 'teacherId'),
          capacity: integer(body.capacity, 'capacity', 1, 500), acceptUntil: dateTime(body.acceptUntil), schedule: schedule(body.schedule)
        };
        return db.execute(sub, 'publish-offering', key, payload, () => {
          const offering = { offeringId: randomUUID(), ...payload };
          db.run('INSERT INTO offerings (id, data) VALUES (?, ?)', offering.offeringId, JSON.stringify(offering));
          return json(offering, 201);
        });
      }
      const internal = /^\/internal\/v1\/offerings\/([^/]+)\/(admission|teaching-assignment)$/.exec(path);
      if (internal && method === 'GET') {
        const admission = internal[2] === 'admission';
        service(req, secret, 'catalog', admission ? 'enrollment' : 'gradebook',
          admission ? 'admission:read' : 'teaching-assignment:read');
        const { offeringId, teacherId, capacity, acceptUntil, schedule } = find(uuid(internal[1], 'offeringId'));
        return admission
          ? json({ offeringId, accepting: clock() < Date.parse(acceptUntil), capacity, acceptUntil, schedule })
          : json({ offeringId, teacherId });
      }
      throw missing();
    }
  };
}
