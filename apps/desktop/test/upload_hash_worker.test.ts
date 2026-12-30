// @vitest-environment node
import { createHash } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import { hashUploadSource, uploadPrefixHash } from '../src/renderer/src/lib/uploadContinuation';

class MockHashWorker extends EventTarget {
  terminated = false;
  posted: Array<{ id: number; source: Blob | Uint8Array; length?: number }> = [];

  constructor(
    private readonly handler: (
      worker: MockHashWorker,
      msg: { id: number; source: Blob | Uint8Array; length?: number },
    ) => void,
  ) {
    super();
  }

  postMessage(msg: { id: number; source: Blob | Uint8Array; length?: number }) {
    this.posted.push(msg);
    queueMicrotask(() => {
      if (!this.terminated) this.handler(this, msg);
    });
  }

  terminate() {
    this.terminated = true;
  }
}

describe('按需 Web Worker 文件 SHA-256 哈希', () => {
  it('将 File 零拷贝传给 Worker 计算，完成后立刻 terminate()', async () => {
    const raw = new Uint8Array([10, 20, 30, 40, 50, 60]);
    const file = new File([raw], 'large.bin');
    const mainThreadReadSpy = vi.spyOn(file, 'arrayBuffer');
    const expectedHex = createHash('sha256').update(raw.subarray(0, 4)).digest('hex');

    let created: MockHashWorker | undefined;
    const hex = await uploadPrefixHash(
      file,
      4,
      () => {},
      undefined,
      () => {
        created = new MockHashWorker((worker, msg) => {
          worker.dispatchEvent(
            new MessageEvent('message', { data: { id: msg.id, ok: true, hex: expectedHex } }),
          );
        });
        return created as unknown as Worker;
      },
    );

    expect(hex).toBe(expectedHex);
    expect(mainThreadReadSpy).not.toHaveBeenCalled();
    expect(created?.posted[0]?.source).toBe(file);
    expect(created?.posted[0]?.length).toBe(4);
    expect(created?.terminated).toBe(true);
  });

  it('Worker 报错或 AbortSignal 中止时均立即 terminate() 并拒绝 Promise', async () => {
    const file = new File([new Uint8Array([1, 2, 3])], 'abort.bin');

    let abortedWorker: MockHashWorker | undefined;
    const controller = new AbortController();
    const pendingAbort = hashUploadSource(file, 3, {
      signal: controller.signal,
      createWorker: () => {
        abortedWorker = new MockHashWorker(() => {
          // 模拟长文件仍在 Worker 内哈希中
        });
        return abortedWorker as unknown as Worker;
      },
    });
    controller.abort(new Error('cancelled-by-user'));
    await expect(pendingAbort).rejects.toThrow('cancelled-by-user');
    expect(abortedWorker?.terminated).toBe(true);

    let failedWorker: MockHashWorker | undefined;
    await expect(
      hashUploadSource(file, 3, {
        createWorker: () => {
          failedWorker = new MockHashWorker((worker, msg) => {
            worker.dispatchEvent(
              new MessageEvent('message', { data: { id: msg.id, ok: false, error: 'boom' } }),
            );
          });
          return failedWorker as unknown as Worker;
        },
      }),
    ).rejects.toThrow('boom');
    expect(failedWorker?.terminated).toBe(true);
  });

  it('无 Worker 环境回退分片 SHA-256，与 Node crypto 结果完全一致', async () => {
    const payload = new Uint8Array(1024 * 1024 + 17);
    for (let i = 0; i < payload.length; i++) payload[i] = (i * 31) & 0xff;
    const file = new File([payload], 'fallback.bin');

    const prefixLen = 1024 * 1024 + 5;
    const expectedPrefix = createHash('sha256')
      .update(payload.subarray(0, prefixLen))
      .digest('hex');
    const expectedFull = createHash('sha256').update(payload).digest('hex');

    expect(await uploadPrefixHash(file, prefixLen, () => {})).toBe(expectedPrefix);
    expect(await hashUploadSource(payload, payload.length)).toBe(expectedFull);
  });
});
