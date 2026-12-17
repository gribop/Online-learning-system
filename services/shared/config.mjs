import { resolve } from 'node:path';

export const components = ['broker', 'catalog', 'enrollment', 'classroom', 'gradebook', 'notification', 'gateway'];
const offset = { gateway: 0, broker: 1, catalog: 2, enrollment: 3, classroom: 4, gradebook: 5, notification: 6 };
export function configuration(env = process.env) {
  const basePort = Number(env.LAB4_BASE_PORT ?? 8080);
  const reserveMs = Number(env.LAB4_RESERVE_MS ?? 120_000);
  if (!Number.isInteger(basePort) || basePort < 1024 || basePort > 65529) throw Error('LAB4_BASE_PORT должен быть от 1024 до 65529.');
  if (!Number.isInteger(reserveMs) || reserveMs < 250 || reserveMs > 120_000) throw Error('LAB4_RESERVE_MS должен быть от 250 до 120000.');
  const ports = Object.fromEntries(components.map(name => [name, basePort + offset[name]]));
  const peers = Object.fromEntries(components.map(name => [name, 'http://127.0.0.1:' + ports[name]]));
  return {
    ports, peers, reserveMs, demoFaults: env.LAB4_DEMO_FAULTS === '1',
    dataDir: resolve(env.LAB4_DATA_DIR ?? '.lab4-data'), secret: env.LAB4_SECRET
  };
}
