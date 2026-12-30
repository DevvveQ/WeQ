import { AsyncLocalStorage } from 'node:async_hooks';
import { statSync } from 'node:fs';
import type { NtHelperBinding } from '@weq/native';
import { databaseUnderMaintenance } from './maintenance';
import { retireIdleDatabaseConnections } from './query_schedule';

/** SQLite 的共享索引可以被同名、同大小甚至同修改时间的新文件替换。仅比较文件身份。 */
export function sharedIndexIdentity(stat: { dev: bigint; ino: bigint }): string | undefined {
  return stat.ino > 0n ? `${stat.dev}:${stat.ino}` : undefined;
}

function readSharedIndex(dbPath: string): string | undefined {
  try {
    const stat = statSync(`${dbPath}-shm`, { bigint: true });
    return stat.isFile() ? sharedIndexIdentity(stat) : undefined;
  } catch {
    // 尚未进入 WAL 模式、检查点后暂时消失或无权读取时都不猜测。
    return undefined;
  }
}

const restoring = new AsyncLocalStorage<DatabaseReaderRefresh>();

export interface DatabaseReaderRefreshOptions {
  /** 连接退役或刷新后置回调失败时的诊断回调（默认输出 `console.warn`）。 */
  onRefreshError?: (stage: 'retire' | 'post-refresh', error: unknown) => void;
}

/**
 * 同一进程中的 SQLite 连接可能共用旧的 SHM 映射。只关闭一条再新开仍可能读到旧页。
 * 该对象只属于一个在线账号的消息库。绝不删除文件、合并日志或自动重放写入。
 */
export class DatabaseReaderRefresh {
  private identity: string | undefined;
  private missingAtMount = false;
  private pending?: Promise<boolean>;
  private pendingIdentity?: string;
  private generation = 0;
  private refreshRequired = false;
  /** 连接已成功退役但 `refreshed()` 后置恢复尚未成功完成，下次触发时仅重试回调而不重复关连接。 */
  private postRefreshPending = false;
  private readonly onRefreshError?: DatabaseReaderRefreshOptions['onRefreshError'];

  /** 在任何连接建立前采样，区分“未采样”和“采样时尚无索引”。 */
  static capture(dbPath: string): { readonly identity?: string } {
    return { identity: readSharedIndex(dbPath) };
  }

  constructor(
    private readonly dbPath: string,
    private readonly binding: Pick<NtHelperBinding, 'closeDb'>,
    private readonly current: () => boolean,
    private readonly refreshed: () => void | Promise<void>,
    opening?: ReturnType<typeof DatabaseReaderRefresh.capture>,
    options?: DatabaseReaderRefreshOptions,
  ) {
    this.identity = opening ? opening.identity : readSharedIndex(dbPath);
    // 打开账号包含多次异步读取。在此期间先创建再替换的索引也需要安全重建。
    this.missingAtMount = opening !== undefined && !opening.identity;
    this.onRefreshError = options?.onRefreshError;
  }

  /** 供检查前后比对，丢弃已离开旧连接的检查结果。 */
  get revision() {
    return this.generation;
  }

  /**
   * 实时监听已接管检查时，读取窗口走同步快路径。
   * 未监听、前一次退役被占用或后置刷新回调未完成时，先确认旧连接与恢复状态。
   */
  beforeWindowRead(watching: boolean): boolean | Promise<boolean> {
    if (!this.current()) return false;
    // 目录监听也会触发换新。只有本次补水位自身的查询可以直接用新连接。
    if (this.postRefreshPending && restoring.getStore() === this) return true;
    if (this.pending) return this.pending;
    return watching && !this.refreshRequired && !this.postRefreshPending ? true : this.check();
  }

  check(): boolean | Promise<boolean> {
    return this.observe(readSharedIndex(this.dbPath));
  }

  /**
   * 首次打开库时共享索引可能还没有创建。挂载监听时补记首次实际看到的身份，
   * 以后重新挂载只比较，不把停用监听期间刚替换的新文件当成旧连接的基线。
   */
  syncBaseline(identity: string | undefined): boolean {
    if (!this.current()) return false;
    if (!identity) {
      if (!this.identity) this.missingAtMount = true;
      return this.refreshRequired || this.postRefreshPending;
    }
    // 首次挂载时文件还不存在，读连接可能已在下一轮合并采样前打开过另一份同名文件。
    // 这种情况下只在首次看到有效身份时排空一次，不把新文件直接认作连接的基线。
    if (!this.missingAtMount) this.identity ??= identity;
    // 重新挂载到首轮轮询之间，窗口也必须等换新完成。
    this.refreshRequired = identity !== this.identity;
    return this.refreshRequired || this.postRefreshPending;
  }

  /** 正常监听复用目录扫描得到的身份，不给逐条消息读取增加 stat。 */
  observe(identity: string | undefined): boolean | Promise<boolean> {
    if (!this.current()) return false;
    if (this.pending) {
      if (identity === this.pendingIdentity) return this.pending;
      if (
        this.postRefreshPending &&
        !this.refreshRequired &&
        (!identity || identity === this.identity)
      ) {
        return this.pending;
      }
      return false;
    }
    if (!identity) {
      if (this.postRefreshPending && !this.refreshRequired) {
        return this.runPostRefresh(this.identity);
      }
      return !this.refreshRequired;
    }
    this.syncBaseline(identity);
    if (!this.refreshRequired) {
      return this.postRefreshPending ? this.runPostRefresh(identity) : true;
    }
    if (databaseUnderMaintenance(this.dbPath)) return false;

    this.pendingIdentity = identity;
    this.pending = retireIdleDatabaseConnections(this.dbPath, this.binding, () => {
      // 排队期间账号、文件或维护状态都可能变化。重新检查实际文件，不采纳迟到的观测。
      const actual = readSharedIndex(this.dbPath);
      return (
        this.current() && actual !== undefined && actual !== this.identity && actual === identity
      );
    })
      .then((closed) => {
        if (!closed || !this.current()) return false;
        this.identity = identity;
        this.missingAtMount = false;
        this.refreshRequired = false;
        this.postRefreshPending = true;
        this.generation++;
        return this.restoreReader();
      })
      .catch((error: unknown) => {
        this.reportError('retire', error);
        return false;
      })
      .finally(() => {
        this.pending = undefined;
        this.pendingIdentity = undefined;
      });
    return this.pending;
  }

  private runPostRefresh(identity: string | undefined): Promise<boolean> {
    this.pendingIdentity = identity;
    this.pending = Promise.resolve()
      .then(() => this.restoreReader())
      .finally(() => {
        this.pending = undefined;
        this.pendingIdentity = undefined;
      });
    return this.pending;
  }

  private async restoreReader(): Promise<boolean> {
    if (!this.current()) return false;
    try {
      await restoring.run(this, () => this.refreshed());
    } catch (error) {
      this.reportError('post-refresh', error);
      return false;
    }
    if (!this.current()) return false;
    this.postRefreshPending = false;
    // 补水位是异步的，期间索引可能再次被替换。仅在恢复结束时复核，正常读取不额外 stat。
    return !this.syncBaseline(readSharedIndex(this.dbPath));
  }

  private reportError(stage: 'retire' | 'post-refresh', error: unknown): void {
    if (this.onRefreshError) {
      try {
        this.onRefreshError(stage, error);
      } catch {
        // 诊断钩子本身不得中断恢复状态机。
      }
      return;
    }
    console.warn(`[db] DatabaseReaderRefresh ${stage} failed; will retry on next check:`, error);
  }
}
