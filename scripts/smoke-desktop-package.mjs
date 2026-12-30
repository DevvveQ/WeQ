import assert from 'node:assert/strict';
import { existsSync, lstatSync, readdirSync, readlinkSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join, resolve, sep } from 'node:path';
import { pathToFileURL } from 'node:url';
import { PassThrough } from 'node:stream';
import { fork, spawnSync } from 'node:child_process';

// 用 ELECTRON_RUN_AS_NODE=1 electron 执行，不启动应用、网络服务或用户资料。
assert.ok(process.versions.electron, '请使用 Electron 的 Node 模式执行此检查');
assert.ok(process.argv[2], '请传入打包产物的 Resources/resources 目录');
const resources = resolve(process.argv[2]);
const asar = join(resources, 'app.asar');
const require = createRequire(join(asar, 'package.json'));
const workerRequire = createRequire(join(resources, 'out/main/ocrWorker.mjs'));
const fixedHostDir = join(resources, 'resources', 'weqbot');
const fixedHostName = process.platform === 'win32' ? 'weq-bot.exe' : 'weq-bot';
assert.ok(existsSync(join(fixedHostDir, fixedHostName)), '缺少固定 Bot 宿主');
assert.ok(lstatSync(join(fixedHostDir, 'weq-bot.sig')).isFile(), '缺少固定 Bot 宿主证明');
assert.equal(lstatSync(join(fixedHostDir, 'weq-bot.sig')).size, 64, '固定 Bot 宿主证明长度错误');
assert.ok(existsSync(join(fixedHostDir, 'packages/node/src/daemon.mjs')), '缺少固定 daemon 入口');

function packagedModule(resolver, name) {
  const file = resolver.resolve(name);
  assert.ok(file.startsWith(`${resources}${sep}`), `${name} 意外回退到了开发环境：${file}`);
  assert.ok(existsSync(file), `缺少运行依赖 ${name}`);
  return file;
}

for (const name of [
  '@phosphor-icons/react',
  'react',
  'react-icons',
  'mermaid',
  'shiki',
  'lottie-web',
  'react-dom',
  'streamdown',
  'quickjs-emscripten',
]) {
  assert.equal(existsSync(join(asar, 'node_modules', name)), false, `不应携带冗余包 ${name}`);
}
assert.ok(existsSync(join(asar, 'out/renderer/index.html')));
assert.ok(readdirSync(join(asar, 'out/renderer/assets')).length > 0);
assert.equal(existsSync(join(asar, 'out/types-node')), false);
assert.equal(existsSync(join(asar, 'out/types-web')), false);
assert.equal(existsSync(join(asar, 'node_modules/exceljs/dist')), false);
assert.equal(existsSync(join(asar, 'node_modules/zxing-wasm/dist/full')), false);
assert.equal(existsSync(join(asar, 'node_modules/zxing-wasm/dist/writer')), false);
assert.equal(
  existsSync(join(asar, 'node_modules/satori')),
  false,
  '基础包 asar 不应携带 satori（已内联到 coverWorker.mjs）',
);
assert.equal(
  existsSync(join(resources, 'app.asar.unpacked/node_modules/satori')),
  false,
  '基础包 unpacked 目录不应携带 satori',
);
assert.ok(existsSync(join(resources, 'out/main/coverWorker.mjs')), '缺少封面渲染 worker');
for (const name of [
  'electron-trpc/main',
  '@electron-toolkit/preload',
  '@electron-toolkit/utils',
  '@trpc/server',
  '@trpc/client',
  '@modelcontextprotocol/sdk/server/mcp.js',
  'quickjs-emscripten-core',
  '@jitl/quickjs-wasmfile-release-sync',
  'zxing-wasm/reader',
  'zxing-wasm/reader/zxing_reader.wasm',
  'ws',
]) {
  packagedModule(require, name);
}

const { newQuickJSWASMModuleFromVariant } = require('quickjs-emscripten-core');
const quickjsVariant = require('@jitl/quickjs-wasmfile-release-sync');
const quickjs = await newQuickJSWASMModuleFromVariant(quickjsVariant.default ?? quickjsVariant);
const quickjsContext = quickjs.newContext();
try {
  const evaluated = quickjsContext.evalCode('1 + 2');
  try {
    assert.equal(evaluated.error, undefined);
    assert.equal(quickjsContext.dump(evaluated.value), 3);
  } finally {
    evaluated.error?.dispose();
    evaluated.value?.dispose();
  }
} finally {
  quickjsContext.dispose();
}
console.log('PASS QuickJS WASM 沙箱精简变体校验');

const ExcelJS = require('exceljs');
const workbook = new ExcelJS.Workbook();
workbook.addWorksheet('smoke').addRow(['weq', 42]);
const output = new PassThrough();
const chunks = [];
output.on('data', (chunk) => chunks.push(chunk));
const streaming = new ExcelJS.stream.xlsx.WorkbookWriter({ stream: output });
const worksheet = streaming.addWorksheet('smoke');
worksheet.addRow(['weq', 42]).commit();
worksheet.commit();
await streaming.commit();
const zip = await require('jszip').loadAsync(Buffer.concat(chunks));
assert.ok((await zip.file('xl/worksheets/sheet1.xml').async('string')).includes('<v>42</v>'));
assert.ok((await workbook.xlsx.writeBuffer()).length > 0);
assert.ok((await workbook.csv.writeBuffer()).length > 0);
console.log('PASS ExcelJS 流式 XLSX/CSV 导出与工作表内容校验');

const sharp = require('sharp');
const png = await sharp({ create: { width: 8, height: 8, channels: 4, background: '#ff0000' } })
  .resize(4, 4)
  .png()
  .toBuffer();
assert.equal((await sharp(png).metadata()).width, 4);
const { Resvg } = require('@resvg/resvg-js');
assert.ok(
  new Resvg(
    '<svg xmlns="http://www.w3.org/2000/svg" width="8" height="8"><rect width="8" height="8" fill="red"/></svg>',
  )
    .render()
    .asPng().length > 0,
);
console.log('PASS sharp 缩图和 resvg 原生渲染');

// 基础包仅携带增强清单（electron-builder.yml 已排除 onnxruntime / sherpa 等专用引擎）；
// 仍存在内置引擎目录时执行内存推理校验，否则确认两个专用引擎都未残留在 asar / 解包目录中并指向 verify-enhancement-engines.mjs。
assert.ok(existsSync(join(resources, 'enhancements/manifest.json')), '缺少增强引擎固定清单');
assert.equal(
  existsSync(join(asar, 'node_modules/onnxruntime-node')),
  false,
  '基础包 asar 不应携带 onnxruntime-node',
);
assert.equal(
  existsSync(join(asar, 'node_modules/sherpa-onnx-node')),
  false,
  '基础包 asar 不应携带 sherpa-onnx-node',
);
const hasBundledOnnx = existsSync(join(resources, 'node_modules/onnxruntime-node'));
const hasBundledSherpa = existsSync(
  join(resources, 'app.asar.unpacked/node_modules/sherpa-onnx-node'),
);
assert.equal(
  hasBundledOnnx,
  hasBundledSherpa,
  '内置 onnxruntime-node 与 sherpa-onnx-node 打包状态不一致',
);
if (!hasBundledOnnx) {
  assert.equal(
    existsSync(join(resources, 'app.asar.unpacked/node_modules/onnxruntime-node')),
    false,
    '拆分包 unpacked 目录不应携带 onnxruntime-node',
  );
  assert.equal(
    existsSync(join(resources, 'node_modules/sherpa-onnx-node')),
    false,
    '拆分包 resources/node_modules 不应携带 sherpa-onnx-node',
  );
  console.log(
    'SKIP ONNX CPU 推理：基础包已按清单拆出专用引擎（由 verify-enhancement-engines.mjs 单独验收）',
  );
} else if (process.platform === 'darwin' && process.arch === 'x64') {
  console.log('SKIP Intel Mac：当前 ONNX Runtime 未提供该平台绑定，与现有产品限制一致');
} else {
  packagedModule(workerRequire, 'onnxruntime-node');
  packagedModule(workerRequire, 'onnxruntime-common');
  packagedModule(workerRequire, '@huggingface/tokenizers');
  packagedModule(workerRequire, '@receptron/laya');
  const ort = workerRequire('onnxruntime-node');
  assert.equal(typeof ort.InferenceSession.create, 'function');
  const tensor = new ort.Tensor('float32', new Float32Array([1]), [1]);
  assert.equal(tensor.data[0], 1);
  // IR 8 / opset 13 的单个 float32 Identity 黄金模型，仅在内存中执行。
  const identity = Buffer.from(
    '080812097765712d736d6f6b653a3b0a100a017812017922084964656e746974791205736d6f6b655a0f0a0178120a0a08080112040a020801620f0a0179120a0a08080112040a0208014202100d',
    'hex',
  );
  const session = await ort.InferenceSession.create(identity, {
    executionProviders: ['cpu'],
    intraOpNumThreads: 1,
    interOpNumThreads: 1,
  });
  try {
    const output = await session.run({ x: tensor });
    assert.deepEqual(Array.from(output.y.data), [1]);
  } finally {
    await session.release();
  }
  const { Laya } = await import(pathToFileURL(workerRequire.resolve('@receptron/laya')).href);
  assert.equal(typeof Laya, 'function');
  console.log('PASS ONNX CPU 推理及 OCR/意图分析子进程依赖加载（不下载模型）');
}

// 与转写 worker 一致，从物理解包目录加载，不借用主进程的 asar 支持。
const transcribeRequire = createRequire(join(resources, 'app.asar.unpacked/package.json'));
const bindingPlatform = process.platform === 'win32' ? 'win' : process.platform;
const binding = `sherpa-onnx-${bindingPlatform}-${process.arch}`;
if (!hasBundledSherpa) {
  console.log(
    'SKIP sherpa 语音引擎：基础包已按清单拆出专用引擎（由 verify-enhancement-engines.mjs 单独验收）',
  );
} else {
  packagedModule(transcribeRequire, 'sherpa-onnx-node');
  const sherpa = transcribeRequire('sherpa-onnx-node');
  assert.equal(typeof sherpa.OfflineRecognizer, 'function');
  const sherpaVersion = typeof sherpa.version === 'function' ? sherpa.version() : sherpa.version;
  assert.equal(typeof sherpaVersion, 'string');
  assert.ok(sherpaVersion.length > 0);
  assert.ok(existsSync(join(resources, 'app.asar.unpacked/node_modules', binding)));
  console.log('PASS sherpa 语音引擎原生绑定加载（不下载模型）');
}

if (process.platform === 'darwin') {
  for (const directory of [
    join(resources, 'node_modules/onnxruntime-node/bin/napi-v6/darwin', process.arch),
    join(resources, 'app.asar.unpacked/node_modules', binding),
  ]) {
    if (!existsSync(directory)) continue;
    const aliases = readdirSync(directory).filter((name) =>
      /^libonnxruntime(?:\.\d+)?\.dylib$/.test(name),
    );
    for (const alias of aliases) {
      const file = join(directory, alias);
      assert.ok(lstatSync(file).isSymbolicLink(), `${alias} 尚未去重`);
      assert.match(readlinkSync(file), /^libonnxruntime\.\d+\.\d+\.\d+\.dylib$/);
      assert.ok(existsSync(file));
    }
  }
  console.log('PASS 同版本运行库相对别名与目标完整性');
}

// 无效探测请求在解析阶段结束，不加载 QQ 数据库。
const backup = spawnSync(process.execPath, [join(resources, 'out/main/backupProbeWorker.mjs')], {
  input: '{}',
  encoding: 'utf8',
  timeout: 10_000,
  env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
});
assert.equal(backup.error, undefined);
assert.equal(backup.status, 1);
assert.equal(JSON.parse(backup.stdout).status, 'error');

async function probeWorker(name, plan, expected, params) {
  const child = fork(join(resources, 'out/main', name), [], {
    execPath: process.execPath,
    env: { ...process.env, ELECTRON_RUN_AS_NODE: '1', NODE_PATH: '' },
    cwd: resources,
    serialization: 'advanced',
    stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
  });
  const closed = new Promise((resolve) => child.once('close', resolve));
  let stderr = '';
  child.stderr.on('data', (chunk) => {
    stderr = (stderr + chunk.toString()).slice(-4096);
  });
  let timer;
  try {
    const message = await new Promise((resolve, reject) => {
      timer = setTimeout(() => reject(new Error(`${name} 未响应`)), 10_000);
      child.once('message', resolve);
      child.once('error', reject);
      child.once('close', (code) => reject(new Error(`${name} 提前退出：${code} ${stderr}`)));
      child.send(params ?? { type: 'prepare', plan, parentPid: process.pid });
    });
    if (expected !== undefined) assert.equal(message.type, expected, JSON.stringify(message));
    return message;
  } finally {
    clearTimeout(timer);
    // 从不发送 commit；准备阶段仅验证模块加载，结束自己的测试子进程。
    child.kill();
    await closed;
  }
}
assert.ok(existsSync(join(resources, 'out/main/transcribeWorker.mjs')));
if (hasBundledSherpa) {
  const transcription = await probeWorker('transcribeWorker.mjs', {}, 'final', {
    wavData: Buffer.alloc(0),
    sampleRate: 16000,
  });
  assert.equal(transcription.text, '');
  console.log('PASS 转写 worker 实体启动、原生依赖加载及 IPC 往返（不下载模型）');
}
const image = await probeWorker('imageWorker.mjs', {}, undefined, {
  id: 1,
  operation: 'preview',
  input: png,
  maxPixels: 100,
  preserveAnimation: true,
});
assert.equal(image.id, 1);
assert.ok(Buffer.isBuffer(image.result), JSON.stringify(image));
assert.equal((await sharp(image.result).metadata()).format, 'webp');
console.log('PASS 图片 worker 实体启动、解包依赖加载及真实缩图 IPC 往返');
const cover = await probeWorker('coverWorker.mjs', {}, undefined, {
  id: 2,
  operation: 'cover',
  spec: { title: '封面渲染验收', theme: { mode: 'dark', accent: '#00a389' } },
});
assert.equal(cover.id, 2);
assert.ok(Buffer.isBuffer(cover.result), JSON.stringify(cover));
assert.equal((await sharp(cover.result).metadata()).width, 1440);
assert.equal((await sharp(cover.result).metadata()).height, 720);
console.log('PASS 封面 worker 实体启动、内联 satori 中文排版与 PNG 编码 IPC 往返');
await probeWorker('storageCleanupWorker.mjs', {}, 'ready');
if (process.platform === 'darwin') await probeWorker('macUpdateWorker.mjs', {}, 'error');
console.log('PASS 备份/清理/更新 worker 依赖闭包（未提交任何操作）');
console.log('PASS 桌面包瘦身冒烟完成');
