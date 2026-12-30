import { parentPort } from 'node:worker_threads';
import { createAnnualReportWorkerHandler, type AnnualReportWorkerRequest } from './worker_handler';

const port = parentPort;
if (!port) throw new Error('annualReportWorker must run inside worker_threads');

const handle = createAnnualReportWorkerHandler();
let queue = Promise.resolve();

port.on('message', (msg: AnnualReportWorkerRequest) => {
  queue = queue.then(async () => {
    try {
      const value = await handle(msg);
      port.postMessage({ id: msg.id, value });
    } catch (error: unknown) {
      port.postMessage({
        id: msg.id,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  });
});
