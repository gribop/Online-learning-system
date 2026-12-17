import { createHash, randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { Problem } from './http.mjs';

export const unpack = row => JSON.parse(row.data);
const canonical = value => {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.keys(value).sort().map(key => [key, canonical(value[key])]));
  }
  return value;
};

export function openStore(filename, ddl = '') {
  const db = new DatabaseSync(filename);
  db.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL; PRAGMA busy_timeout = 1000; PRAGMA foreign_keys = ON;');
  db.exec([
    'CREATE TABLE IF NOT EXISTS idempotency (actor TEXT, operation TEXT, key TEXT, hash TEXT NOT NULL,',
    'response TEXT NOT NULL, expires INTEGER NOT NULL, PRIMARY KEY(actor, operation, key));',
    'CREATE TABLE IF NOT EXISTS outbox (id TEXT PRIMARY KEY, message TEXT NOT NULL, sent INTEGER NOT NULL DEFAULT 0);',
    'CREATE TABLE IF NOT EXISTS inbox (id TEXT PRIMARY KEY);'
  ].join(' '));
  db.exec(ddl);
  return {
    close: () => db.close(),
    run: (sql, ...args) => db.prepare(sql).run(...args),
    one: (sql, ...args) => db.prepare(sql).get(...args),
    all: (sql, ...args) => db.prepare(sql).all(...args),
    tx(fn) {
      db.exec('BEGIN IMMEDIATE');
      try {
        const result = fn();
        db.exec('COMMIT');
        return result;
      } catch (error) {
        db.exec('ROLLBACK');
        throw error;
      }
    },
    replay(actor, operation, key, body, now = Date.now()) {
      const found = this.one(
        'SELECT hash, response FROM idempotency WHERE actor = ? AND operation = ? AND key = ? AND expires > ?',
        actor, operation, key, now
      );
      if (!found) return null;
      const hash = createHash('sha256').update(JSON.stringify(canonical(body))).digest('hex');
      if (hash !== found.hash) throw new Problem(409, 'IDEMPOTENCY_CONFLICT', 'Для ключа уже сохранено другое тело запроса.');
      return JSON.parse(found.response);
    },
    execute(actor, operation, key, body, fn, now = Date.now()) {
      return this.tx(() => {
        const replay = this.replay(actor, operation, key, body, now);
        if (replay) return replay;
        const hash = createHash('sha256').update(JSON.stringify(canonical(body))).digest('hex');
        const result = fn();
        this.run(
          'INSERT OR REPLACE INTO idempotency (actor, operation, key, hash, response, expires) VALUES (?, ?, ?, ?, ?, ?)',
          actor, operation, key, hash, JSON.stringify(result), now + 24 * 60 * 60 * 1000
        );
        return result;
      });
    },
    emit(eventType, payload, now = Date.now()) {
      const eventId = randomUUID();
      const event = {
        eventId, eventType, occurredAt: new Date(now).toISOString(),
        schemaVersion: 1, correlationId: payload.enrollmentId, payload
      };
      this.run('INSERT INTO outbox (id, message) VALUES (?, ?)', eventId, JSON.stringify(event));
    },
    consume(event, fn) {
      return this.tx(() => {
        const inserted = this.run('INSERT OR IGNORE INTO inbox (id) VALUES (?)', event.eventId);
        if (inserted.changes === 1) fn(event);
      });
    }
  };
}
