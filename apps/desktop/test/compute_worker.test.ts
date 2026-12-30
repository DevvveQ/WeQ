// @vitest-environment node
import { mkdtemp, readFile, rm, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { build } from 'esbuild';
import QRCode from 'qrcode';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  configureComputeWorkerPath,
  disposeComputeWorker,
  getComputeWorkerClient,
  resetComputeWorkerForTest,
} from '../../../packages/service/src/common/compute_worker';
import { buildZipAsync, readZipEntriesAsync } from '../../../packages/service/src/common/zip';
import { OperationError } from '../../../packages/service/src/common/operation_error';
import {
  buildWeqBackupAsync,
  readWeqBackupAsync,
} from '../../../packages/service/src/bootstrap/backup_bundle';
import {
  archiveHeader,
  makeEntry,
  readArchive,
  writeArchiveEntries,
} from '../../../packages/service/src/account/export/archive';
import { scanArchiveFile } from '../../../packages/service/src/account/export/archive_stream';
import { attachNativeMessageBatchAsync } from '../../../packages/service/src/account/export/archive_native';
import { exportToHtml } from '../../../packages/service/src/account/export/html_exporter';
import { exportToChatlab } from '../../../packages/service/src/account/export/chatlab_exporter';
import { writeTable } from '../../../packages/service/src/account/export/table_writer';
import type { MsgService } from '../../../packages/service/src/account/msg';
import { ProtoMsg } from '@weq/codec';
import { MsgCacheBody } from '@weq/codec/proto/msg/40900';
import { decodeQrFromRgba } from '../src/main/qr_decode_engine';

function renderQrRgba(text: string, scale = 6, margin = 4) {
  const qr = QRCode.create(text, { errorCorrectionLevel: 'M' });
  const modules = qr.modules.size;
  const size = (modules + margin * 2) * scale;
  const rgba = new Uint8ClampedArray(size * size * 4);
  rgba.fill(255);
  for (let row = 0; row < modules; row += 1) {
    for (let col = 0; col < modules; col += 1) {
      if (!qr.modules.get(row, col)) continue;
      for (let dy = 0; dy < scale; dy += 1) {
        for (let dx = 0; dx < scale; dx += 1) {
          const x = (col + margin) * scale + dx;
          const y = (row + margin) * scale + dy;
          const idx = (y * size + x) * 4;
          rgba[idx] = 0;
          rgba[idx + 1] = 0;
          rgba[idx + 2] = 0;
          rgba[idx + 3] = 255;
        }
      }
    }
  }
  return { rgba, width: size, height: size };
}

function makeFakeMsgService(count = 2): MsgService {
  const rawRows = Array.from({ length: count }, (_, idx) => {
    const seq = BigInt(idx + 1);
    const isAlice = idx % 2 === 0;
    return {
      msgId: 1000n + seq,
      msgSeq: seq,
      sendTime: 1700000100 + idx * 60,
      senderUid: isAlice ? 'u_alice' : 'u_bob',
      senderUin: isAlice ? 10001n : 10002n,
      sendNick: isAlice ? 'Alice' : 'Bob',
      sendMemberName: isAlice ? '爱丽丝' : '',
      elements:
        idx === 0
          ? [
              { type: 'text', data: { textContent: '你好 **世界**' } },
              { type: 'face', data: { faceId: 14, faceText: '/微笑' } },
            ]
          : [{ type: 'text', data: { textContent: idx === 1 ? '第二条消息' : `消息-${idx + 1}` } }],
    };
  });
  return {
    async getC2cAfter(_peerUid: string, afterSeq: bigint, limit: number) {
      return rawRows.filter((row) => row.msgSeq > afterSeq).slice(0, limit);
    },
    async getC2cSeqlessAfterRowId() {
      return [];
    },
    async getGroupAfter(_groupCode: string, afterSeq: bigint, limit: number) {
      return rawRows.filter((row) => row.msgSeq > afterSeq).slice(0, limit);
    },
    async getGroupSeqlessAfterRowId() {
      return [];
    },
  } as unknown as MsgService;
}

describe('单按需空闲自毁主计算线程（QR + ZIP + Export）', () => {
  let root: string;
  let workerFile: string;
  let bundleSource: string;

  beforeAll(async () => {
    root = await mkdtemp(join(tmpdir(), 'weq-compute-worker-'));
    await symlink(resolve(__dirname, '../node_modules'), join(root, 'node_modules'), 'junction');
    workerFile = join(root, 'computeWorker.mjs');
    await build({
      entryPoints: [resolve(__dirname, '../src/main/compute_worker.ts')],
      outfile: workerFile,
      bundle: true,
      platform: 'node',
      format: 'esm',
      external: ['zxing-wasm', 'zxing-wasm/*', 'exceljs', 'sharp', '*.node'],
      banner: {
        js: [
          "import { createRequire as __weqCreateRequire } from 'node:module';",
          'const require = __weqCreateRequire(import.meta.url);',
        ].join('\n'),
      },
    });
    bundleSource = await readFile(workerFile, 'utf8');
    resetComputeWorkerForTest();
    configureComputeWorkerPath(workerFile);
  }, 30_000);

  afterAll(async () => {
    await disposeComputeWorker();
    resetComputeWorkerForTest();
    if (root) await rm(root, { recursive: true, force: true });
  });

  it('构建与打包配置均注册了 computeWorker.mjs，且产物绝不包含 nt_helper 或 sharp', async () => {
    expect(await readFile(resolve(__dirname, '../electron.vite.config.ts'), 'utf8')).toContain(
      'computeWorker:',
    );
    expect(await readFile(resolve(__dirname, '../electron-builder.yml'), 'utf8')).toContain(
      'from: out/main/computeWorker.mjs',
    );
    expect(
      await readFile(resolve(__dirname, '../../web/scripts/build-server.mjs'), 'utf8'),
    ).toContain('computeWorker:');
    expect(
      await readFile(resolve(__dirname, '../../web/scripts/pack-release.mjs'), 'utf8'),
    ).toContain("'computeWorker.mjs'");
    expect(await readFile(resolve(__dirname, '../../web/scripts/smoke-dist.ts'), 'utf8')).toContain(
      "'computeWorker.mjs'",
    );
    expect(bundleSource).not.toContain('nt_helper');
    expect(bundleSource).not.toContain('sharp');
    expect(bundleSource).not.toContain('exceljs');
    // 除 node:* 内置模块外，asar 外 worker 产物不得包含裸外部 ESM 静态导入（防止 packaged Desktop 报 ERR_MODULE_NOT_FOUND）
    const bareStaticImports = [
      ...bundleSource.matchAll(/^\s*import\s+[^;]*?\bfrom\s+["']([^"']+)["']/gm),
    ]
      .map((m) => m[1]!)
      .filter(
        (spec) => !spec.startsWith('node:') && !spec.startsWith('.') && !spec.startsWith('/'),
      );
    expect(bareStaticImports).toEqual([]);
  });

  it('QR 解码在计算线程执行、支持 TransferList 零拷贝移交及 AbortSignal 中止', async () => {
    const client = getComputeWorkerClient();
    expect(client.isRunning()).toBe(false);

    // 1. 默认模式不分离调用方缓冲区
    const sample1 = renderQrRgba('https://weq.example/qr-copy');
    const res1 = await decodeQrFromRgba(sample1.rgba, sample1.width, sample1.height);
    expect(client.isRunning()).toBe(true);
    expect(res1.codes[0]?.data).toBe('https://weq.example/qr-copy');
    expect(sample1.rgba.buffer.byteLength).toBeGreaterThan(0);

    // 2. transferRgba: true 通过 TransferList 零拷贝移交 ArrayBuffer
    const sample2 = renderQrRgba('https://weq.example/qr-transfer');
    const res2 = await decodeQrFromRgba(sample2.rgba, sample2.width, sample2.height, {
      transferRgba: true,
    });
    expect(res2.codes[0]?.data).toBe('https://weq.example/qr-transfer');
    expect(sample2.rgba.buffer.byteLength).toBe(0);

    // 3. 已中止 AbortSignal 立即拒绝且不影响后续调用
    const aborted = new AbortController();
    aborted.abort(new Error('识别已取消'));
    const sample3 = renderQrRgba('https://weq.example/qr-aborted');
    await expect(
      decodeQrFromRgba(sample3.rgba, sample3.width, sample3.height, { signal: aborted.signal }),
    ).rejects.toThrow('识别已取消');

    // 4. 在途取消立即返回并保持线程健康
    const inFlightAbort = new AbortController();
    const blank = new Uint8ClampedArray(600 * 600 * 4).fill(180);
    const pending = decodeQrFromRgba(blank, 600, 600, { signal: inFlightAbort.signal });
    inFlightAbort.abort(new Error('中途取消识别'));
    await expect(pending).rejects.toThrow('中途取消识别');

    const sample4 = renderQrRgba('https://weq.example/qr-after-abort');
    const res4 = await decodeQrFromRgba(sample4.rgba, sample4.width, sample4.height);
    expect(res4.codes[0]?.data).toBe('https://weq.example/qr-after-abort');
  }, 25_000);

  it('ZIP 打包/解压与备份在计算线程往返一致并跨线程透传 OperationError', async () => {
    const payload = Buffer.from('WeQ Compute Worker ZIP Payload '.repeat(400));
    const zip = await buildZipAsync([
      { name: '目录/测试.txt', data: payload },
      { name: 'raw.bin', data: Buffer.from([0xde, 0xad, 0xbe, 0xef]) },
    ]);
    const entries = await readZipEntriesAsync(zip, {
      maxEntries: 8,
      maxEntryBytes: 1024 * 1024,
      maxTotalBytes: 2 * 1024 * 1024,
    });
    expect(entries.map((e) => e.name)).toEqual(['目录/测试.txt', 'raw.bin']);
    expect(entries[0]?.data.equals(payload)).toBe(true);
    expect(entries[1]?.data).toEqual(Buffer.from([0xde, 0xad, 0xbe, 0xef]));

    await expect(
      readZipEntriesAsync(Buffer.from('corrupt-bytes'), {
        maxEntries: 4,
        maxEntryBytes: 1024,
        maxTotalBytes: 2048,
      }),
    ).rejects.toBeInstanceOf(OperationError);

    const backupZip = await buildWeqBackupAsync([
      {
        path: 'settings/app.json',
        data: Buffer.from(JSON.stringify({ renderTextMarkdown: true })),
      },
    ]);
    const bundle = await readWeqBackupAsync(backupZip);
    expect(bundle.files.map((f) => f.path)).toEqual(['settings/app.json']);
  });

  it('聊天与归档导出管线（Archive JSON/JSONL.GZ、NativeProto、HTML、ChatLab、Table）在计算线程端到端落盘', async () => {
    // 1. Archive json + jsonl.gz
    const header = archiveHeader({ accountUin: '10001', formats: ['json', 'jsonl.gz'] });
    const entry = makeEntry(
      'message',
      ['10001', 'c2c', 'u_alice', 'm1'],
      {
        conversation: { kind: 'c2c', id: 'u_alice' },
        messageId: 'm1',
        seq: '1',
        sentAt: { unixSeconds: '1700000100', precision: 'second' },
        sender: { identities: [{ namespace: 'qq-uin', value: '10001' }], name: 'Alice' },
        content: [{ type: 'text', text: '归档正文' }],
      },
      { profile: 'full' },
    );
    const cacheBlob = new ProtoMsg(MsgCacheBody).encode({
      msgs: [
        {
          msgId: 1n,
          msgSeq: 1,
          senderUin: 10001,
          senderUid: 'u_alice',
          sendNick: 'Alice',
          sendTime: 1700000100,
          elements: [{ elementType: 1, textContent: '归档正文' }],
        },
      ],
    });
    const [enriched] = await attachNativeMessageBatchAsync([
      {
        entry,
        source: { table: 'c2c_msg_table', rowId: '1', columns: { '40900': cacheBlob } },
        full: true,
        sourceId: 'source:worker-test',
        targets: [],
        fieldTargets: [],
        extraAttributes: [],
        extraResiduals: [],
        scanId: 'scan-worker',
      },
    ]);

    const jsonArchivePath = join(root, 'archive.json');
    await writeArchiveEntries(jsonArchivePath, 'json', { ...header, formats: ['json'] }, [
      enriched!,
    ]);
    const parsedArchive = readArchive(JSON.parse(await readFile(jsonArchivePath, 'utf8')));
    expect(parsedArchive.records).toHaveLength(1);
    expect(parsedArchive.records[0]?.native).toBeTruthy();

    const gzArchivePath = join(root, 'archive.jsonl.gz');
    await writeArchiveEntries(gzArchivePath, 'jsonl.gz', { ...header, formats: ['jsonl'] }, [
      enriched!,
    ]);
    const scanned = await scanArchiveFile(gzArchivePath, 'jsonl.gz');
    expect(scanned.observations.size).toBe(1);

    // 2. HTML exporter（跨多批反压流式渲染、严格保序 + 收集系统表情）
    const fakeMsgs = makeFakeMsgService(300);
    const htmlPath = join(root, 'chat.html');
    const faces = new Set<string>();
    const htmlRes = await exportToHtml(
      fakeMsgs,
      {
        kind: 'c2c',
        conv: 'u_alice',
        name: '测试私聊',
        outputPath: htmlPath,
        collectFaces: faces,
      },
      {},
    );
    expect(htmlRes.messageCount).toBe(300);
    expect(htmlRes.fileSize).toBeGreaterThan(0);
    expect(faces.has('14')).toBe(true);
    const htmlBody = await readFile(htmlPath, 'utf8');
    expect(htmlBody).toContain('测试私聊');
    expect(htmlBody).toContain('第二条消息');
    expect(htmlBody.indexOf('第二条消息')).toBeLessThan(htmlBody.indexOf('消息-300'));

    // 3. ChatLab JSON & JSONL exporter（跨多批反压）
    const chatlabJsonPath = join(root, 'chatlab.json');
    const chatlabJsonlPath = join(root, 'chatlab.jsonl');
    const clJsonRes = await exportToChatlab(
      fakeMsgs,
      {
        kind: 'c2c',
        conv: 'u_alice',
        name: '测试私聊',
        format: 'json',
        outputPath: chatlabJsonPath,
      },
      {},
    );
    expect(clJsonRes.messageCount).toBe(300);
    const clJson = JSON.parse(await readFile(chatlabJsonPath, 'utf8')) as {
      messages: Array<{ content: string }>;
    };
    expect(clJson.messages).toHaveLength(300);
    expect(clJson.messages[1]?.content).toBe('第二条消息');
    expect(clJson.messages[299]?.content).toBe('消息-300');

    const clJsonlRes = await exportToChatlab(
      fakeMsgs,
      {
        kind: 'c2c',
        conv: 'u_alice',
        name: '测试私聊',
        format: 'jsonl',
        outputPath: chatlabJsonlPath,
      },
      {},
    );
    expect(clJsonlRes.messageCount).toBe(300);
    const clLines = (await readFile(chatlabJsonlPath, 'utf8')).trim().split('\n');
    expect(clLines.length).toBeGreaterThanOrEqual(301);

    // 4. Table writer（异步原子写盘）
    const csvPath = join(root, 'contacts.csv');
    await writeTable(
      'csv',
      [
        { key: 'uin', header: 'QQ号', get: (r: { uin: string; nick: string }) => r.uin },
        { key: 'nick', header: '昵称', get: (r: { uin: string; nick: string }) => r.nick },
      ],
      [{ uin: '10001', nick: 'Alice, "A"' }],
      csvPath,
      '联系人',
    );
    const csvText = await readFile(csvPath, 'utf8');
    expect(csvText).toContain('QQ号,昵称');
    expect(csvText).toContain('"Alice, ""A"""');
  });

  it('空闲超时后自动终止释放 RSS，且下次请求按需重新拉起', async () => {
    const client = getComputeWorkerClient();
    client.setIdleTimeoutMs(120);
    await buildZipAsync([{ name: 'a.txt', data: Buffer.from('ping') }]);
    expect(client.isRunning()).toBe(true);

    await expect.poll(() => client.isRunning(), { timeout: 2_000 }).toBe(false);

    // 再次调用自动按需拉起
    const zip = await buildZipAsync([{ name: 'b.txt', data: Buffer.from('pong') }]);
    expect(client.isRunning()).toBe(true);
    const entries = await readZipEntriesAsync(zip);
    expect(entries[0]?.data.toString()).toBe('pong');

    // 应用退出清理立即终止
    await disposeComputeWorker();
    expect(client.isRunning()).toBe(false);
  });

  it('导出中途工作线程崩溃时干净拒绝且不会为已死亡会话重新拉起新线程', async () => {
    const crashWorkerFile = join(root, 'crashComputeWorker.mjs');
    const { writeFile } = await import('node:fs/promises');
    await writeFile(
      crashWorkerFile,
      [
        "import { parentPort } from 'node:worker_threads';",
        "parentPort.on('message', (msg) => {",
        "  if (msg.op === 'export:archive:start') { parentPort.postMessage({ id: msg.id, ok: true, value: true }); return; }",
        "  if (msg.op === 'export:archive:batch') { process.exit(1); }",
        '});',
      ].join('\n'),
      'utf8',
    );
    resetComputeWorkerForTest();
    configureComputeWorkerPath(crashWorkerFile);
    const client = getComputeWorkerClient();

    const header = archiveHeader({ accountUin: '10001', formats: ['json'] });
    const sampleEntry = makeEntry(
      'message',
      ['10001', 'c2c', 'u_alice', 'crash-m1'],
      {
        conversation: { kind: 'c2c', id: 'u_alice' },
        messageId: 'crash-m1',
        seq: '1',
        sentAt: { unixSeconds: '1700000100', precision: 'second' },
        sender: { identities: [{ namespace: 'qq-uin', value: '10001' }], name: 'Alice' },
        content: [{ type: 'text', text: '崩溃测试' }],
      },
      { profile: 'basic' },
    );

    await expect(
      writeArchiveEntries(join(root, 'crash-archive.json'), 'json', header, [sampleEntry]),
    ).rejects.toThrow(/主计算线程已退出/);
    // 关键断言：catch 分支不得为已崩溃会话调用 abort 从而重新拉起新线程
    expect(client.isRunning()).toBe(false);

    // 切回正常 worker 后可无缝恢复
    resetComputeWorkerForTest();
    configureComputeWorkerPath(workerFile);
    const zip = await buildZipAsync([{ name: 'ok.txt', data: Buffer.from('recovered') }]);
    expect((await readZipEntriesAsync(zip))[0]?.data.toString()).toBe('recovered');
  });
});
