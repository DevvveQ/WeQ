import { createInterface } from 'node:readline';
import { loadNative, type NtHelperBinding } from '@weq/native';

interface Request {
  id: number;
  op: string;
  [key: string]: unknown;
}

type Json = Record<string, unknown>;
const bigintReplacer = (_key: string, value: unknown) =>
  typeof value === 'bigint' ? value.toString() : value;
const send = (value: unknown) => process.stdout.write(`${JSON.stringify(value, bigintReplacer)}\n`);

function assertRequiredNative(nt: NtHelperBinding): void {
  if (nt.getInitStatus() !== 0) throw new Error('维护预检无法加载 native');
  for (const name of [
    'beginDatabaseMaintenance',
    'endDatabaseMaintenance',
    'protectDatabaseMaintenanceProduct',
    'setDatabaseMaintenanceWriteBarrier',
    'scanBadPagesFrom',
    'assessDatabaseQuickRepair',
    'repairDatabaseQuick',
    'cloneDatabaseRepairBackup',
    'recoverDatabaseStreaming',
  ] as const) {
    if (typeof nt[name] !== 'function') {
      throw new Error(`缺少 ${name}，请更新配套 native 版本锚`);
    }
  }
}

async function main(): Promise<void> {
  const { ntHelper: nt } = loadNative();
  assertRequiredNative(nt);
  const caps = nt.getHostCapabilities?.();
  if (caps?.role !== 'worker' || !caps.authenticated) {
    throw new Error('维护预检 worker 未通过固定 worker 角色认证');
  }
  send({ type: 'ready', capabilities: caps });

  const lines = createInterface({ input: process.stdin, crlfDelay: Infinity });
  let barrier: { id: string; paths: string[] } | undefined;

  const run = async (request: Request): Promise<unknown> => {
    const args = request as Json;
    const str = (name: string) => {
      const value = args[name];
      if (typeof value !== 'string' || !value) throw new Error(`missing ${name}`);
      return value;
    };
    switch (request.op) {
      case 'barrier': {
        const id = str('barrierId');
        const paths = args.paths;
        if (!Array.isArray(paths) || !paths.every((path) => typeof path === 'string')) {
          throw new Error('invalid barrier paths');
        }
        const enabled = args.enabled === true;
        if (!nt.setDatabaseMaintenanceWriteBarrier) {
          throw new Error('native missing setDatabaseMaintenanceWriteBarrier');
        }
        nt.setDatabaseMaintenanceWriteBarrier(id, paths as string[], enabled);
        barrier = enabled ? { id, paths: paths as string[] } : undefined;
        return { enabled };
      }
      case 'write-repair-fixture': {
        const dbPath = str('dbPath');
        const key = str('key');
        const algo = args.algo as Parameters<
          NonNullable<NtHelperBinding['executeSqlWriteWithKey']>
        >[3];
        if (!nt.executeSqlWriteWithKey) throw new Error('native missing executeSqlWriteWithKey');
        await nt.executeSqlWriteWithKey(dbPath, 'CREATE TABLE probe(n INTEGER)', key, algo);
        await nt.executeSqlWriteWithKey(dbPath, 'INSERT INTO probe VALUES(42)', key, algo);
        nt.closeDb(dbPath);
        return { ok: true };
      }
      case 'scan-repair': {
        const dbPath = str('dbPath');
        const key = str('key');
        const algo = args.algo as Parameters<NonNullable<NtHelperBinding['scanBadPages']>>[2];
        if (!nt.scanBadPages || !nt.scanBadPagesFrom) {
          throw new Error('native missing bad page scan APIs');
        }
        const full = await nt.scanBadPages(dbPath, key, algo);
        const checkpoints: unknown[] = [];
        const resumed = await nt.scanBadPagesFrom(
          dbPath,
          key,
          algo,
          2,
          undefined,
          (error, value) => {
            if (!error) checkpoints.push(value);
          },
        );
        await new Promise((resolve) => setImmediate(resolve));
        return { full, resumed, checkpoints };
      }
      case 'scan-pages': {
        const dbPath = str('dbPath');
        const key = str('key');
        const algo = args.algo as Parameters<NonNullable<NtHelperBinding['scanBadPages']>>[2];
        if (!nt.scanBadPages) throw new Error('native missing scanBadPages');
        return { scan: await nt.scanBadPages(dbPath, key, algo) };
      }
      case 'recover-streaming': {
        const options = args.options as Parameters<
          NonNullable<NtHelperBinding['recoverDatabaseStreaming']>
        >[0];
        if (!nt.recoverDatabaseStreaming)
          throw new Error('native missing recoverDatabaseStreaming');
        const progress: number[] = [];
        const report = await nt.recoverDatabaseStreaming(options, (error, value) => {
          const rebuilt = (value as { rebuiltBytes?: number }).rebuiltBytes;
          if (!error && rebuilt !== undefined && rebuilt > 0) progress.push(rebuilt);
        });
        await new Promise((resolve) => setImmediate(resolve));
        return { report, progress };
      }
      case 'read-probe': {
        const dbPath = str('dbPath');
        const key = str('key');
        const algo = args.algo as Parameters<NonNullable<NtHelperBinding['executeSqlWithKey']>>[3];
        if (!nt.executeSqlWithKey) throw new Error('native missing executeSqlWithKey');
        const rows = await nt.executeSqlWithKey(dbPath, 'SELECT n FROM probe', key, algo);
        nt.closeDb(dbPath);
        return { rows };
      }
      case 'assess-quick': {
        const dbPath = str('dbPath');
        const key = str('key');
        const algo = args.algo as Parameters<
          NonNullable<NtHelperBinding['assessDatabaseQuickRepair']>
        >[2];
        const scan = args.scan as Parameters<
          NonNullable<NtHelperBinding['assessDatabaseQuickRepair']>
        >[3];
        const references = args.references as string[];
        if (!nt.assessDatabaseQuickRepair)
          throw new Error('native missing assessDatabaseQuickRepair');
        return {
          quick: await nt.assessDatabaseQuickRepair(dbPath, key, algo, scan, 'qq', references),
        };
      }
      case 'repair-quick': {
        const options = args.options as Parameters<
          NonNullable<NtHelperBinding['repairDatabaseQuick']>
        >[0];
        const references = args.references as string[];
        if (!nt.repairDatabaseQuick) throw new Error('native missing repairDatabaseQuick');
        return { result: await nt.repairDatabaseQuick(options, references) };
      }
      case 'close-all': {
        nt.closeAllDb();
        return { ok: true };
      }
      case 'shutdown': {
        if (barrier) {
          nt.setDatabaseMaintenanceWriteBarrier?.(barrier.id, barrier.paths, false);
          barrier = undefined;
        }
        nt.closeAllDb();
        // 等响应写出后再退出，避免调用方把正常关闭误判为失败。
        setImmediate(() => process.exit(0));
        return { ok: true };
      }
      default:
        throw new Error(`unsupported maintenance precheck operation: ${request.op}`);
    }
  };

  let chain = Promise.resolve();
  lines.on('line', (line) => {
    if (!line.trim()) return;
    let request: Request;
    try {
      request = JSON.parse(line) as Request;
    } catch {
      send({ type: 'fatal', error: 'invalid JSON request' });
      process.exit(1);
    }
    chain = chain.then(async () => {
      try {
        const value = await run(request);
        send({ id: request.id, ok: true, value });
      } catch (error) {
        send({
          id: request.id,
          ok: false,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    });
  });
  await new Promise<void>((resolve) => lines.once('close', resolve));
  await chain;
  if (barrier) {
    nt.setDatabaseMaintenanceWriteBarrier?.(barrier.id, barrier.paths, false);
  }
}

void main().catch((error: unknown) => {
  send({
    type: 'fatal',
    error: error instanceof Error ? error.message : String(error),
  });
  process.exitCode = 1;
});
