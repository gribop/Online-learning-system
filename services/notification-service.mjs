import { randomUUID } from 'node:crypto';
import { publicUser } from './shared/auth.mjs';
import { iso, json, missing } from './shared/http.mjs';
import { unpack } from './shared/store.mjs';
import { pagination, pageResult } from './shared/validation.mjs';

export function notification({ db, secret, clock = Date.now }) {
  db.run('CREATE TABLE IF NOT EXISTS notifications (id TEXT PRIMARY KEY, recipient TEXT NOT NULL, eventId TEXT NOT NULL, createdAt TEXT NOT NULL, data TEXT NOT NULL, UNIQUE(recipient,eventId))');
  return {
    handle({ req, method, path, url }) {
      if (method !== 'GET' || path !== '/api/v1/notifications') throw missing();
      const { sub } = publicUser(req, secret, 'student');
      const page = pagination(url);
      const items = db.all('SELECT data FROM notifications WHERE recipient=? ORDER BY createdAt DESC,id DESC LIMIT ? OFFSET ?',
        sub, page.size, page.offset).map(unpack);
      return json(pageResult(items, page, db.one('SELECT count(*) AS total FROM notifications WHERE recipient=?', sub).total));
    },
    receive(event) {
      db.consume(event, () => {
        const confirmed = event.eventType === 'enrollment.confirmed.v1';
        const text = confirmed ? 'Запись на поток подтверждена.'
          : event.payload.reason === 'TIMEOUT' ? 'Запись отменена. Срок резерва истёк.' : 'Запись отменена. Подготовка участия отклонена.';
        const card = {
          notificationId: randomUUID(), enrollmentId: event.payload.enrollmentId,
          kind: confirmed ? 'ENROLLMENT_CONFIRMED' : 'ENROLLMENT_CANCELLED', text, createdAt: iso(clock())
        };
        db.run('INSERT INTO notifications VALUES (?, ?, ?, ?, ?)', card.notificationId, event.payload.studentId,
          event.eventId, card.createdAt, JSON.stringify(card));
      });
    }
  };
}
