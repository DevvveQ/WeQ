const EXIT_REASONS = new Set([
  'clean-exit',
  'abnormal-exit',
  'killed',
  'crashed',
  'oom',
  'launch-failed',
  'integrity-failure',
  'memory-eviction',
]);

export function normalizeRendererExitReason(reason: string): string {
  return EXIT_REASONS.has(reason) ? reason : 'unknown';
}

export const RENDERER_AUTO_RELOAD_DELAY_MS = 1000;
export const RENDERER_AUTO_RELOAD_COOLDOWN_MS = 10 * 60_000;
export const RENDERER_RELOAD_TIMEOUT_MS = 30_000;
const AUTOMATIC_REASONS = new Set(['crashed', 'oom', 'abnormal-exit', 'memory-eviction']);
// Chromium 的连接重置、拒绝与连接超时。文件丢失等情况直接提示。
const TRANSIENT_CONNECTION_ERRORS = new Set([-101, -102, -118]);

/** 自动恢复有冷却与超时；失败后保留独立于 renderer 的原生入口。 */
export function createRendererRecovery(options: {
  automatic?: boolean;
  now?(): number;
  unavailable(): boolean;
  quitting(): boolean;
  showDialog(reason: 'exit' | 'load'): Promise<number>;
  reload(): void | Promise<void>;
  quit(): void;
  record(
    event:
      | 'load-failed'
      | 'gone'
      | 'dialog-failed'
      | 'reload'
      | 'quit'
      | 'auto-reload'
      | 'reload-failed',
    details?: {
      reason: string;
      exitCode: number;
    },
  ): void;
}) {
  let failure: 'exit' | 'load' | null = null;
  let disposed = false;
  let pending = false;
  let generation = 0;
  let autoTimer: ReturnType<typeof setTimeout> | undefined;
  let loadTimer: ReturnType<typeof setTimeout> | undefined;
  let loading = false;
  let lastAutomaticReload: number | null = null;
  let automaticLoad = false;
  let noticeSequence = 0;
  let notice: { id: number } | null = null;
  const now = options.now ?? (() => performance.now());
  const available = () => !disposed && !options.unavailable() && !options.quitting();
  const clearTimers = () => {
    clearTimeout(autoTimer);
    clearTimeout(loadTimer);
    autoTimer = loadTimer = undefined;
    loading = false;
    automaticLoad = false;
  };
  const failed = () => {
    if (!loading || !failure || !available()) return;
    clearTimers();
    options.record('reload-failed');
    queueMicrotask(request);
  };
  const reload = (automatic: boolean) => {
    if (!failure || !available()) return;
    clearTimers();
    if (automatic) lastAutomaticReload = now();
    options.record(automatic ? 'auto-reload' : 'reload');
    loading = true;
    automaticLoad = automatic;
    loadTimer = setTimeout(failed, RENDERER_RELOAD_TIMEOUT_MS);
    loadTimer.unref?.();
    load();
  };

  const request = (): void => {
    if (!failure || pending || !available()) return;
    clearTimers();
    pending = true;
    const reason = failure;
    const expected = generation;
    void (async () => {
      try {
        const choice = await options.showDialog(reason);
        if (!available() || !failure || expected !== generation) return;
        if (choice === 0) {
          reload(false);
        } else if (choice === 1) {
          options.record('quit');
          options.quit();
        }
      } catch {
        if (available()) options.record('dialog-failed');
      } finally {
        pending = false;
        if (failure && expected !== generation && available()) request();
      }
    })();
  };
  const loaded = () => {
    if (loading && automaticLoad) notice = { id: ++noticeSequence };
    clearTimers();
    generation += 1;
    failure = null;
  };

  const recover = (reason: 'exit' | 'load', automatic: boolean) => {
    // 同一故障重复到达时不消耗恢复额度，也不抢占已经打开的提示。
    if (failure === reason && !loading) return;
    const failedWhileLoading = loading;
    clearTimers();
    generation += 1;
    failure = reason;
    if (
      options.automatic &&
      !failedWhileLoading &&
      automatic &&
      available() &&
      (lastAutomaticReload === null ||
        now() - lastAutomaticReload >= RENDERER_AUTO_RELOAD_COOLDOWN_MS)
    ) {
      const expected = generation;
      autoTimer = setTimeout(() => {
        autoTimer = undefined;
        if (expected === generation) reload(true);
      }, RENDERER_AUTO_RELOAD_DELAY_MS);
      autoTimer.unref?.();
    } else request();
  };

  // 主框架导航失败也会发生在进程仍存活的时候。中止旧导航不表示页面不可用。
  const loadFailed = (code: number) => {
    if (code === -3 || !available() || (failure === 'load' && !loading)) return;
    options.record('load-failed', { reason: 'navigation', exitCode: code });
    notice = null;
    recover('load', TRANSIENT_CONNECTION_ERRORS.has(code));
  };
  // loadURL / loadFile 的拒绝和 did-fail-load 可能同时到达。只处理当前一轮，
  // 不把旧导航的报错、URL 或本地路径带到下一次恢复中。
  const load = () => {
    const expected = generation;
    const rejected = (error: unknown) => {
      if (expected !== generation) return;
      const { errno, code } = (error ?? {}) as NodeJS.ErrnoException;
      if (code !== 'ERR_ABORTED') loadFailed(typeof errno === 'number' ? errno : 0);
    };
    try {
      options.reload()?.catch(rejected);
    } catch (error) {
      rejected(error);
    }
  };

  return {
    request,
    failed,
    load,
    loadFailed,
    notice: () => (notice ? { ...notice } : null),
    rendererReady() {
      // 账号与目标工作区就绪才完成恢复，不把 HTML 加载完成当作业务就绪。
      loaded();
      return notice ? { ...notice } : null;
    },
    acknowledgeNotice(id: number) {
      if (notice?.id === id) notice = null;
    },
    needsRecovery: () => failure !== null,
    gone(details: { reason: string; exitCode: number }) {
      if (disposed) return;
      notice = null;
      options.record('gone', {
        reason: normalizeRendererExitReason(details.reason),
        exitCode: details.exitCode,
      });
      recover('exit', AUTOMATIC_REASONS.has(details.reason));
    },
    loaded() {
      // Chromium 在连接失败的空白错误页上也会触发 did-finish-load。
      if (!loading && failure !== 'load') loaded();
    },
    dispose() {
      notice = null;
      clearTimers();
      disposed = true;
      generation += 1;
    },
  };
}
