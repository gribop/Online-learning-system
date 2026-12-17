import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { startLab } from './lab4-start.mjs';

const directory = mkdtempSync(join(tmpdir(), 'online-learning-demo-'));
const args = process.argv.slice(2);
let lab;
try {
  const env = { LAB4_DATA_DIR: directory, LAB4_RESERVE_MS: '3000', LAB4_DEMO_FAULTS: '1' };
  lab = await startLab({ env, stdio: 'ignore' });
  const demo = fileURLToPath(new URL('./lab4-demo.mjs', import.meta.url));
  await new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [demo, ...args], { stdio: 'inherit', env: { ...process.env, ...env } });
    child.once('error', reject);
    child.once('exit', (code, signal) => {
      if (code === 0) resolve();
      else reject(Error('Демонстрация завершилась с ошибкой: ' + (signal ?? code)));
    });
  });
} finally {
  await lab?.stop();
  rmSync(directory, { recursive: true, force: true });
}
