import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  fixedDesktopWorkerInvocation,
  fixedWebHostPath,
  fixedWebWorkerInvocation,
  fixedWorkerInvocation,
} from '../src/fixed_worker';

const originalResources = Object.getOwnPropertyDescriptor(process, 'resourcesPath');
const originalDefaultApp = Object.getOwnPropertyDescriptor(process, 'defaultApp');
const roots: string[] = [];

afterEach(() => {
  if (originalResources) Object.defineProperty(process, 'resourcesPath', originalResources);
  else Reflect.deleteProperty(process, 'resourcesPath');
  if (originalDefaultApp) Object.defineProperty(process, 'defaultApp', originalDefaultApp);
  else Reflect.deleteProperty(process, 'defaultApp');
  delete (globalThis as { __WEQ_FIXED_WEB_HOST__?: string }).__WEQ_FIXED_WEB_HOST__;
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function rootDir(): string {
  const root = mkdtempSync(join(tmpdir(), 'weq-fixed-worker-'));
  roots.push(root);
  return root;
}

function setRuntime(resourcesPath: string | undefined, defaultApp?: boolean): void {
  if (resourcesPath === undefined) Reflect.deleteProperty(process, 'resourcesPath');
  else
    Object.defineProperty(process, 'resourcesPath', { configurable: true, value: resourcesPath });
  if (defaultApp === undefined) Reflect.deleteProperty(process, 'defaultApp');
  else Object.defineProperty(process, 'defaultApp', { configurable: true, value: defaultApp });
}

function addFile(path: string): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, 'fixture');
}

const workers = ['clientMetadataWorker.mjs', 'dbDecryptWorker.mjs'] as const;

describe('fixed worker runtime selection', () => {
  it('普通 Node 无固定入口，保留原派生路径', () => {
    setRuntime(undefined, undefined);
    expect(fixedWebHostPath()).toBeUndefined();
    for (const worker of workers) {
      expect(fixedDesktopWorkerInvocation(worker, [])).toBeUndefined();
      expect(fixedWorkerInvocation(worker, [])).toBeUndefined();
    }
  });

  it('未打包开发版 Electron 即使存在 resourcesPath 也不强制固定桌面入口', () => {
    const root = rootDir();
    // 真实开发 Electron：defaultApp=true 且没有 app.asar。
    setRuntime(root, true);
    for (const worker of workers) expect(fixedDesktopWorkerInvocation(worker, [])).toBeUndefined();
    for (const worker of workers) expect(fixedWorkerInvocation(worker, [])).toBeUndefined();

    // 即使误放了 app.asar，defaultApp=true 仍按开发版处理。
    addFile(join(root, 'app.asar'));
    for (const worker of workers) expect(fixedWorkerInvocation(worker, [])).toBeUndefined();

    // 没有 defaultApp 但资源目录没有 app.asar 也不是正式桌面。
    rmSync(join(root, 'app.asar'));
    setRuntime(root, undefined);
    for (const worker of workers) expect(fixedWorkerInvocation(worker, [])).toBeUndefined();
  });

  it('正式桌面存在入口时选择固定 extraResources worker', () => {
    const root = rootDir();
    addFile(join(root, 'app.asar'));
    setRuntime(root, undefined);
    for (const [index, worker] of workers.entries()) {
      const workerPath = join(root, 'out', 'main', worker);
      addFile(workerPath);
      const args = ['--fixture', String(index)];
      expect(fixedDesktopWorkerInvocation(worker, args)).toEqual({
        command: process.execPath,
        args: [workerPath, ...args],
      });
      expect(fixedWorkerInvocation(worker, args)).toEqual({
        command: process.execPath,
        args: [workerPath, ...args],
      });
    }
  });

  it('正式桌面缺固定 worker 明确失败且不回落任意脚本', () => {
    const root = rootDir();
    addFile(join(root, 'app.asar'));
    setRuntime(root, false);
    for (const worker of workers) {
      expect(() => fixedDesktopWorkerInvocation(worker, [])).toThrow(
        `桌面固定 worker 缺失：${worker}`,
      );
      expect(() => fixedWorkerInvocation(worker, [])).toThrow(`桌面固定 worker 缺失：${worker}`);
    }
  });

  it.each([undefined, 'formal-desktop'] as const)(
    '正式 Web 固定入口覆盖两种 worker 且缺件明确失败（桌面上下文=%s）',
    (desktop) => {
      const root = rootDir();
      const host = join(root, 'weq-web');
      (globalThis as { __WEQ_FIXED_WEB_HOST__?: string }).__WEQ_FIXED_WEB_HOST__ = host;
      if (desktop) {
        addFile(join(root, 'app.asar'));
        setRuntime(root, false);
      } else {
        setRuntime(undefined, undefined);
      }
      expect(fixedWebHostPath()).toBe(host);
      for (const worker of workers) {
        expect(() => fixedWebWorkerInvocation(worker, [])).toThrow(
          `Web 固定 worker 缺失：${worker}`,
        );
        expect(() => fixedWorkerInvocation(worker, [])).toThrow(`Web 固定 worker 缺失：${worker}`);
      }
      for (const [index, worker] of workers.entries()) {
        const workerPath = join(root, worker);
        addFile(workerPath);
        const args = ['--web', String(index)];
        expect(fixedWebWorkerInvocation(worker, args)).toEqual({
          command: host,
          args: [workerPath, ...args],
        });
        expect(fixedWorkerInvocation(worker, args)).toEqual({
          command: host,
          args: [workerPath, ...args],
        });
      }
    },
  );
});
