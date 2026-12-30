import { sha256 } from '@noble/hashes/sha2.js';
import { bytesToHex } from '@noble/hashes/utils.js';

const HASH_SLICE_BYTES = 1024 * 1024;

type HashRequest = {
  id: number;
  source: Blob | Uint8Array;
  length?: number;
};

type HashResponse =
  | { id: number; ok: true; hex: string }
  | { id: number; ok: false; error: string };

const workerScope = self as unknown as {
  onmessage: ((event: MessageEvent<HashRequest>) => void) | null;
  postMessage: (message: HashResponse) => void;
};

workerScope.onmessage = async (event: MessageEvent<HashRequest>) => {
  const { id, source, length } = event.data;
  try {
    const hash = sha256.create();
    if (source instanceof Uint8Array) {
      const targetLength =
        length === undefined ? source.byteLength : Math.max(0, Math.min(length, source.byteLength));
      for (let offset = 0; offset < targetLength; offset += HASH_SLICE_BYTES) {
        hash.update(source.subarray(offset, Math.min(offset + HASH_SLICE_BYTES, targetLength)));
      }
    } else {
      const targetLength =
        length === undefined ? source.size : Math.max(0, Math.min(length, source.size));
      for (let offset = 0; offset < targetLength; offset += HASH_SLICE_BYTES) {
        const buf = await source
          .slice(offset, Math.min(offset + HASH_SLICE_BYTES, targetLength))
          .arrayBuffer();
        hash.update(new Uint8Array(buf));
      }
    }
    workerScope.postMessage({ id, ok: true, hex: bytesToHex(hash.digest()) });
  } catch (error) {
    workerScope.postMessage({
      id,
      ok: false,
      error: error instanceof Error ? error.message : String(error),
    });
  }
};
