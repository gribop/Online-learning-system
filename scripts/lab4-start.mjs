import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { configuration, components } from '../services/shared/config.mjs';
import { delay } from '../services/shared/http.mjs';

const childPath = fileURLToPath(new URL('../services/run.mjs', import.meta.url));

export async function startLab({ env = {}, stdio = 'inherit' } = {}) {
  const childEnv = { ...process.env, ...env, LAB4_SECRET: randomBytes(32).toString('hex') };
  const config = configuration(childEnv);
  const children = new Map();
  let stopped = false;
  function launch(name) {
    const child = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', childPath, name], { env: childEnv, stdio });
    children.set(name, child);
    child.once('error', () => {});
    return child;
  }
  async function waitReady(name) {
    const child = children.get(name);
    const deadline = Date.now() + 10_000;
    while (Date.now() < deadline) {
      if (child.exitCode !== null || child.signalCode !== null) throw Error('Не запустился компонент ' + name);
      try {
        const res = await fetch(config.peers[name] + '/_health', { signal: AbortSignal.timeout(300) });
        if (res.ok && (await res.json()).component === name && Date.now() < deadline) {
          // A component might answer on a port that is already occupied by an old run.
          await delay(120);
          if (child.exitCode === null && child.signalCode === null) return;
        }
      } catch {
        // The child's listener is not ready yet.
      }
      await delay(80);
    }
    throw Error('Не дождались запуска компонента ' + name);
  }
  async function stop() {
    if (stopped) return;
    stopped = true;
    await Promise.all(Array.from(children.values(), child => new Promise(resolve => {
      if (child.exitCode !== null || child.signalCode !== null || !child.pid) return resolve();
      const timeout = setTimeout(() => child.kill('SIGKILL'), 4000);
      child.once('exit', () => { clearTimeout(timeout); resolve(); });
      child.kill();
    })));
  }

  try {
    launch('broker');
    await waitReady('broker');
    const workers = components.filter(name => !['broker', 'gateway'].includes(name));
    workers.forEach(launch);
    await Promise.all(workers.map(waitReady));
    launch('gateway');
    await waitReady('gateway');
    return { url: config.peers.gateway, peers: config.peers, children, stop };
  } catch (error) {
    await stop();
    throw error;
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const lab = await startLab({ env: process.argv.includes('--demo') ? { LAB4_DEMO_FAULTS: '1' } : {} });
  console.info('Учебный API Gateway доступен на ' + lab.url);
  process.on('SIGINT', () => void lab.stop());
  process.on('SIGTERM', () => void lab.stop());
  for (const [component, child] of lab.children) {
    child.once('exit', code => {
      if (code) {
        console.error('Компонент ' + component + ' завершился с кодом ' + code);
        process.exitCode = 1;
        void lab.stop();
      }
    });
  }
}
