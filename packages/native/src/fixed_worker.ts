import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { isPackagedElectronRuntime } from './provenance';

declare const __WEQ_FIXED_WEB_HOST__: string | undefined;

export interface FixedWorkerInvocation {
  command: string;
  args: string[];
}

/** Host executable path injected by the Web esbuild bundle, undefined elsewhere. */
export function fixedWebHostPath(): string | undefined {
  return typeof __WEQ_FIXED_WEB_HOST__ === 'string' ? __WEQ_FIXED_WEB_HOST__ : undefined;
}

/**
 * Launch a fixed worker beside the signed Web host. The host entry verifies the
 * manifest and only imports allowlisted worker entries; no external Node -e.
 */
export function fixedWebWorkerInvocation(
  workerName: string,
  args: readonly string[],
): FixedWorkerInvocation | undefined {
  const host = fixedWebHostPath();
  if (!host) return undefined;
  const worker = join(dirname(host), workerName);
  if (!existsSync(worker)) throw new Error(`Web 固定 worker 缺失：${workerName}`);
  return { command: host, args: [worker, ...args] };
}

/**
 * Launch a fixed worker beside the packaged desktop Electron executable.
 *
 * Only a packaged Electron runtime uses the fixed entry: development Electron
 * also exposes `process.resourcesPath` (with `defaultApp=true` and no signed
 * app.asar), and must keep its existing authorized dev/isolated child path.
 * Once packaged, a missing fixed worker is a hard failure — never a fallback to
 * an arbitrary script or external Node.
 */
export function fixedDesktopWorkerInvocation(
  workerName: string,
  args: readonly string[],
): FixedWorkerInvocation | undefined {
  const resourcesPath = (process as NodeJS.Process & { resourcesPath?: string }).resourcesPath;
  if (!resourcesPath || !isPackagedElectronRuntime()) return undefined;
  const worker = join(resourcesPath, 'out', 'main', workerName);
  if (!existsSync(worker)) throw new Error(`桌面固定 worker 缺失：${workerName}`);
  return { command: process.execPath, args: [worker, ...args] };
}

export function fixedWorkerInvocation(
  workerName: string,
  args: readonly string[],
): FixedWorkerInvocation | undefined {
  return (
    fixedWebWorkerInvocation(workerName, args) ?? fixedDesktopWorkerInvocation(workerName, args)
  );
}
