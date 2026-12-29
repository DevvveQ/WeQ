import { createRequire } from 'node:module';
import { authenticateWorkerHost, type WorkerHostAuthBinding } from './worker_host_auth';

interface MetadataAddon extends WorkerHostAuthBinding {
  setLogPath?(path: string): void;
  getInitStatus(): number;
  resolveAppidFromMajor(path: string): unknown;
}

const [addonPath, majorPath, logPath] = process.argv.slice(2);
if (!addonPath || !majorPath || !logPath) throw new Error('metadata worker arguments missing');
const nt = createRequire(import.meta.url)(addonPath) as MetadataAddon;
if (typeof nt.setLogPath === 'function') nt.setLogPath(logPath);
if (nt.getInitStatus() !== 0) throw new Error('native initialization failed');
authenticateWorkerHost(nt);
if (typeof nt.resolveAppidFromMajor !== 'function')
  throw new Error('native appid reader unavailable');
process.stdout.write(JSON.stringify(nt.resolveAppidFromMajor(majorPath)));
