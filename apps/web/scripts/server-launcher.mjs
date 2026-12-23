// 保持 node server.mjs 和原启动脚本的调用方式。验签失败不能回退到普通 Node。
import { spawn } from 'node:child_process';
import { createHash, verify } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const keys = /* WEQ_RELEASE_KEYS */ [];
const root = dirname(fileURLToPath(import.meta.url));
const host = join(root, process.platform === 'win32' ? 'weq-web.exe' : 'weq-web');
const proof = readFileSync(join(root, 'weq-web.sig'));
const message = Buffer.concat([
  Buffer.from('WEQ-WEB-HOST-V1:'),
  createHash('sha256').update(readFileSync(host)).digest(),
]);
if (proof.length !== 64 || !keys.some((key) => verify(null, message, key, proof))) {
  throw new Error('Web 宿主签名无效，请重新解压完整安装包');
}
const env = { ...process.env, WEQ_WEB_NODE: process.execPath };
delete env.NODE_OPTIONS;
delete env.NODE_PATH;
const args = ['--server', ...process.argv.slice(2)];
if (process.platform !== 'win32' && process.execve) process.execve(host, [host, ...args], env);
const child = spawn(host, args, { stdio: 'inherit', env });
for (const signal of ['SIGINT', 'SIGTERM']) {
  process.on(signal, () => child.kill(signal));
}
child.on('exit', (code) => {
  process.exitCode = code ?? 1;
});
