import { readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { writeFileAtomicSync } from '@weq/service';
import { SAFE_MODE_ARG } from './startup_window';

const MAX_AGE = 24 * 60 * 60 * 1000;
const STABLE_MS = 60_000;
let safeMode = false;

/** 同一桌面进程的各个账号窗口共用；独立 Web 宿主不启动检测。 */
export function isStartupSafeMode(): boolean {
  return safeMode;
}

function interruptedStarts(path: string, now: number): number {
  try {
    const { startedAt, attempts } = JSON.parse(readFileSync(path, 'utf8'));
    if (
      Number.isSafeInteger(startedAt) &&
      startedAt <= now &&
      now - startedAt < MAX_AGE &&
      Number.isSafeInteger(attempts) &&
      attempts > 0
    )
      return Math.min(attempts, 2);
  } catch {
    // 首次启动、正常退出或损坏的标记均从零开始。
  }
  return 0;
}

/** 仅持有单实例锁的主进程在加载原生组件前调用。原生闪退不会经过 quit。 */
export function beginStartupRecovery(
  root: string,
  argv: readonly string[],
  onError: (error: unknown) => void,
) {
  const path = join(root, 'startup-pending.json');
  const startedAt = Date.now();
  const attempts = interruptedStarts(path, startedAt);
  const manual = argv.includes(SAFE_MODE_ARG);
  safeMode = manual || attempts >= 2;
  try {
    writeFileAtomicSync(path, JSON.stringify({ startedAt, attempts: attempts + 1 }));
  } catch (error) {
    onError(error);
  }

  let timer: NodeJS.Timeout | undefined;
  let finished = false;
  function finish() {
    if (finished) return;
    if (timer) clearTimeout(timer);
    try {
      rmSync(path, { force: true });
      finished = true;
    } catch (error) {
      onError(error);
    }
  }
  return {
    manual,
    finish,
    /** 窗口就绪且自动进入结束后，再覆盖首次后台任务可能触发闪退的时间段。 */
    settled() {
      if (!finished && !timer) timer = setTimeout(finish, STABLE_MS).unref();
    },
  };
}
