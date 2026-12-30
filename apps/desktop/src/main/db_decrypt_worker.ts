import { copyFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname } from 'node:path';
import { authenticateWorkerHost, type WorkerHostAuthBinding } from './worker_host_auth';

interface DecryptAddon extends WorkerHostAuthBinding {
  getInitStatus?(): number;
  [method: string]: unknown;
}

async function main(): Promise<void> {
  let input = '';
  process.stdin.setEncoding('utf8');
  for await (const chunk of process.stdin) input += chunk;
  if (Buffer.byteLength(input) > 1024 * 1024) throw new Error('decrypt worker request too large');
  const request = JSON.parse(input) as {
    method: string;
    dbPath: string;
    outPath: string;
    ntHelperPath?: string;
    key?: string;
    algo?: unknown;
  };
  if (!['copy', 'fastDecryptDatabase', 'safeDecryptDatabase'].includes(request.method)) {
    throw new Error(`unsupported decrypt worker method: ${request.method}`);
  }
  if (request.method === 'copy') {
    copyFileSync(request.dbPath, request.outPath);
    return;
  }
  if (!request.ntHelperPath) throw new Error('decrypt worker missing ntHelperPath');
  process.chdir(dirname(request.ntHelperPath));
  const nt = createRequire(import.meta.url)(request.ntHelperPath) as DecryptAddon;
  if (typeof nt.getInitStatus === 'function' && nt.getInitStatus() !== 0) {
    throw new Error('nt_helper initialization failed in decrypt worker');
  }
  authenticateWorkerHost(nt);
  const method = nt[request.method];
  if (typeof method !== 'function')
    throw new Error(`native decrypt method unavailable: ${request.method}`);
  method.call(nt, request.dbPath, request.outPath, request.key, request.algo);
}

void main().catch((error: unknown) => {
  process.stderr.write(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});
