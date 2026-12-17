import { randomUUID } from 'node:crypto';
import { requirePrivateHeader } from '../services/shared/auth.mjs';
import { forbidden, invalid, json, missing, readJson, uuid } from '../services/shared/http.mjs';
import { checkMessage, queueOwner } from '../services/shared/messaging.mjs';
import { exactObject } from '../services/shared/validation.mjs';

const retry = [2000, 10000, 30000];
const leaseMs = 10000;

// This local AMQP stand-in exposes a private HTTP transport. Queues use separate
// delivery records and survive a restart of the mock through SQLite.
export function broker({ db, secret, clock = Date.now }) {
  db.run([
    'CREATE TABLE IF NOT EXISTS queue_entries (queue TEXT, eventId TEXT, message TEXT NOT NULL, state TEXT NOT NULL,',
    'availableAt INTEGER NOT NULL, attempts INTEGER NOT NULL, receipt TEXT UNIQUE, PRIMARY KEY(queue,eventId))'
  ].join(' '));
  db.run('CREATE INDEX IF NOT EXISTS ready_queue ON queue_entries(queue,state,availableAt)');

  return async ({ req, path, method }) => {
    if (method !== 'POST' || !['/publish', '/next', '/ack', '/nack'].includes(path)) throw missing();
    requirePrivateHeader(req, 'x-lab-broker', secret);
    const caller = req.headers['x-lab-component'];
    const body = await readJson(req, 256 * 1024);
    if (path === '/publish') {
      const { publisher, queues } = checkMessage(body);
      if (caller !== publisher) throw forbidden();
      db.tx(() => {
        for (const queue of queues) db.run(
          "INSERT OR IGNORE INTO queue_entries VALUES (?, ?, ?, 'READY', ?, 0, NULL)",
          queue, body.eventId, JSON.stringify(body), clock()
        );
      });
      return json({ accepted: true }, 202);
    }
    const fields = path === '/next' ? ['queue'] : path === '/ack' ? ['queue', 'receipt'] : ['queue', 'receipt', 'permanent'];
    exactObject(body, fields);
    const { queue } = body;
    if (!Object.hasOwn(queueOwner, queue) || queueOwner[queue] !== caller) throw forbidden();
    if (path === '/next') {
      return db.tx(() => {
        const now = clock();
        db.run("UPDATE queue_entries SET state='DEAD',receipt=NULL WHERE queue=? AND state='INFLIGHT' AND availableAt<=? AND attempts>=?",
          queue, now, retry.length + 1);
        const row = db.one([
          "SELECT rowid, message FROM queue_entries WHERE queue=? AND state IN ('READY','INFLIGHT') AND availableAt<=?",
          'ORDER BY availableAt, rowid LIMIT 1'
        ].join(' '), queue, now);
        if (!row) return json({ delivery: null });
        const receipt = randomUUID();
        db.run("UPDATE queue_entries SET state='INFLIGHT',receipt=?,availableAt=?,attempts=attempts+1 WHERE rowid=?",
          receipt, now + leaseMs, row.rowid);
        return json({ delivery: { receipt, message: JSON.parse(row.message) } });
      });
    }
    const receipt = uuid(body.receipt, 'receipt');
    if (path === '/nack' && typeof body.permanent !== 'boolean') throw invalid('permanent должен быть логическим значением.');
    return db.tx(() => {
      const row = db.one("SELECT rowid, attempts FROM queue_entries WHERE queue=? AND receipt=? AND state='INFLIGHT'", queue, receipt);
      if (!row) return json({ accepted: false });
      if (path === '/ack') db.run("UPDATE queue_entries SET state='ACKED',receipt=NULL WHERE rowid=?", row.rowid);
      else if (body.permanent || row.attempts > retry.length) {
        db.run("UPDATE queue_entries SET state='DEAD',receipt=NULL WHERE rowid=?", row.rowid);
      } else {
        db.run("UPDATE queue_entries SET state='READY',receipt=NULL,availableAt=? WHERE rowid=?", clock() + retry[row.attempts - 1], row.rowid);
      }
      return json({ accepted: true });
    });
  };
}
