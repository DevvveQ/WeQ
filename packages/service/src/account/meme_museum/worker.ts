import { parentPort } from 'node:worker_threads';
import { createMemeMuseumWorkerHandler, type MemeMuseumWorkerRequest } from './worker_handler';

const port = parentPort;
if (!port) throw new Error('memeMuseumWorker must run inside worker_threads');

const handle = createMemeMuseumWorkerHandler();

port.on('message', (msg: MemeMuseumWorkerRequest) => {
  try {
    const value = handle(msg);
    port.postMessage({ id: msg.id, value });
  } catch (error: unknown) {
    port.postMessage({
      id: msg.id,
      error: error instanceof Error ? error.message : String(error),
    });
  }
});
