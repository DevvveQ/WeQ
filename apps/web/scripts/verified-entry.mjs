// 只在单文件宿主内部执行，文件清单随可执行文件一起签名。
import { createHash } from 'node:crypto';
import { lstatSync, readFileSync, readdirSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createRequire } from 'node:module';
import { getAsset } from 'node:sea';

const root = dirname(process.execPath);
const manifest = JSON.parse(getAsset('manifest', 'utf8'));
function check(name) {
  const path = join(root, name);
  const entry = lstatSync(path);
  if (entry.isDirectory()) {
    for (const child of readdirSync(path)) {
      if (name === 'node_modules' && child === '.bin') continue;
      check(`${name}/${child}`);
    }
  } else if (
    !entry.isFile() ||
    createHash('sha256').update(readFileSync(path)).digest('hex') !== manifest.files[name]
  ) {
    throw new Error(`Web 组件校验失败，请重新解压完整安装包（${name}）`);
  } else {
    delete manifest.files[name];
  }
}

for (const name of manifest.roots) check(name);
if (Object.keys(manifest.files).length) throw new Error('Web 组件缺失，请重新解压完整安装包');

delete process.env.NODE_OPTIONS;
delete process.env.NODE_PATH;
delete process.env.ELECTRON_RUN_AS_NODE;
delete process.env.NINEBIRD_ROOT_PUBKEY_HEX;
process.env.WEQ_NATIVE_DIR = join(root, 'native');
// 只接受清单内的固定 worker 绝对路径（fork IPC 或独立管道），禁止把宿主当作
// node -e 或通用脚本解释器。
const [entry, ...args] = process.argv.slice(2);
const ipcWorker = manifest.workers.find((name) => resolve(root, name) === entry);
const stdioWorker = (manifest.stdioWorkers ?? []).find((name) => resolve(root, name) === entry);
if (entry !== '--server' && !(ipcWorker && typeof process.send === 'function') && !stdioWorker)
  throw new Error('不支持的 Web 启动参数');
const target = join(root, ipcWorker || stdioWorker || 'server-main.mjs');
process.execArgv = [];
process.argv = [process.execPath, target, ...args];
// SEA 入口的 import() 仅解析内置模块，交由已校验的磁盘入口加载 ESM。
await createRequire(process.execPath)(join(root, 'web-entry.cjs'))(pathToFileURL(target).href);
