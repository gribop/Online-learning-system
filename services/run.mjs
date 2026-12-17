import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { catalog } from './catalog-service.mjs';
import { enrollment } from './enrollment-service.mjs';
import { classroom } from './classroom-service.mjs';
import { gradebook } from './gradebook-service.mjs';
import { notification } from './notification-service.mjs';
import { gateway } from './gateway.mjs';
import { broker } from '../mocks/broker.mjs';
import { configuration } from './shared/config.mjs';
import { listen } from './shared/http.mjs';
import { openStore } from './shared/store.mjs';
import { peerClient } from './shared/peers.mjs';
import { startMessageLoop } from './shared/messaging.mjs';

const name = process.argv[2];
const config = configuration();
if (!config.ports[name] || typeof config.secret !== 'string' || !/^[a-f0-9]{64}$/.test(config.secret)) {
  throw Error('Запустите локальный стенд через npm start.');
}
mkdirSync(config.dataDir, { recursive: true });
const db = name === 'gateway' ? null : openStore(join(config.dataDir, name + '.sqlite'));
const call = peerClient({ ...config, name });
const setup = { ...config, db, call };
const services = { catalog, enrollment, classroom, gradebook, notification };
const instance = services[name]?.(setup);
const handle = instance?.handle ?? (name === 'broker' ? broker(setup) : gateway(setup));
const server = await listen(handle, { name, port: config.ports[name] });
const stopWorker = instance ? startMessageLoop({
  name, db, service: instance, secret: config.secret, brokerUrl: config.peers.broker
}) : async () => {};
console.info(JSON.stringify({ component: name, ready: config.peers[name] }));

let closing = false;
async function shutdown() {
  if (closing) return;
  closing = true;
  await Promise.all([stopWorker(), new Promise(resolve => server.close(resolve))]);
  db?.close();
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
