import { Worker } from 'node:worker_threads';
import type { PersonHistoryRow } from '@weq/db';
import { buildDeviceTree } from './person_history_devices';
import type {
  HistoryFilter,
  HistoryPoint,
  HistoryStat,
  HistoryTarget,
} from '../shared/person_history';
import type { DeviceSourceIconKind } from '../shared/message_device_source';

export interface Observation extends PersonHistoryRow {
  subAppId?: string;
  platform?: string;
  version?: string;
  icon?: DeviceSourceIconKind;
  form?: HistoryStat['form'];
  channel?: string;
  inferred?: boolean;
  verifiedVersion?: boolean;
}
export interface SubAppIdMessageRow {
  uid: string;
  kind: Kind;
  conv: string;
  id: string;
  seq: string;
  cluster: string | null;
}
export interface DeviceFieldUpdate {
  uid: string;
  kind: Kind;
  conv: string;
  id: string;
  platform?: string;
  version?: string;
  icon?: DeviceSourceIconKind;
  form?: HistoryStat['form'];
  channel?: string;
  inferred?: boolean;
  verifiedVersion?: boolean;
}
type Cursor = { after?: string; cursor?: string; high?: string; indexed?: boolean };
type Kind = HistoryPoint['kind'];
type Write = {
  restart?: boolean;
  kind: Kind;
  rows: Observation[];
  previous?: Cursor;
  next?: Cursor;
};
type Where = { target: HistoryTarget; filter: HistoryFilter; hidden?: string[] };

// 与资料历史一样在独立线程里执行 SQLite 汇总和窗口查询。只缓存定位信息，不保存消息正文。
function openIndex(load: NodeRequire, path: string, build: typeof buildDeviceTree) {
  const { DatabaseSync } = load('node:sqlite') as typeof import('node:sqlite');
  if (path !== ':memory:')
    load('node:fs').mkdirSync(load('node:path').dirname(path), { recursive: true });
  const db = new DatabaseSync(path);
  db.exec(`PRAGMA busy_timeout=2000; PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL;
    CREATE TABLE IF NOT EXISTS messages(
      uid TEXT,kind TEXT,conv TEXT,id TEXT,seq TEXT,time INTEGER,stamp TEXT,
      nickname TEXT,card TEXT,platform TEXT,version TEXT,icon TEXT,form TEXT,channel TEXT,inferred INTEGER,
      clientSeq INTEGER,cluster TEXT,verified INTEGER,subAppId TEXT,
      PRIMARY KEY(uid,kind,conv,id));
    CREATE INDEX IF NOT EXISTS timeline ON messages(uid,stamp DESC);
    CREATE INDEX IF NOT EXISTS conversation ON messages(uid,kind,conv,stamp DESC);
    CREATE TABLE IF NOT EXISTS cursors(uid TEXT,kind TEXT,grp TEXT,data TEXT,PRIMARY KEY(uid,kind,grp));
    CREATE TABLE IF NOT EXISTS counts(uid TEXT,kind TEXT,conv TEXT,n INTEGER,PRIMARY KEY(uid,kind,conv));
    CREATE TRIGGER IF NOT EXISTS count_insert AFTER INSERT ON messages BEGIN
      INSERT INTO counts VALUES(new.uid,new.kind,new.conv,1)
      ON CONFLICT(uid,kind,conv) DO UPDATE SET n=n+1;
    END;
    UPDATE messages SET platform='本机 QQ', icon='desktop', inferred=0
    WHERE icon='weq' OR platform='WeQ';`);
  const cols = new Set(
    (db.prepare('PRAGMA table_info(messages)').all() as Array<{ name: string }>).map((c) => c.name),
  );
  if (!cols.has('channel')) db.exec('ALTER TABLE messages ADD COLUMN channel TEXT');
  if (!cols.has('subAppId')) db.exec('ALTER TABLE messages ADD COLUMN subAppId TEXT');
  db.exec('CREATE INDEX IF NOT EXISTS sub_app_id ON messages(subAppId) WHERE subAppId IS NOT NULL');
  const upsert = db.prepare(`INSERT INTO messages(
      uid,kind,conv,id,seq,time,stamp,nickname,card,platform,version,icon,form,channel,inferred,clientSeq,cluster,verified,subAppId
    ) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
    ON CONFLICT(uid,kind,conv,id) DO UPDATE SET
      seq=excluded.seq,time=excluded.time,stamp=excluded.stamp,nickname=excluded.nickname,
      card=excluded.card,platform=excluded.platform,version=excluded.version,icon=excluded.icon,form=excluded.form,
      channel=excluded.channel,inferred=excluded.inferred,clientSeq=excluded.clientSeq,cluster=excluded.cluster,
      verified=excluded.verified,subAppId=excluded.subAppId`);
  const updateDevice = db.prepare(`UPDATE messages SET
      platform=?,version=?,icon=?,form=?,channel=?,inferred=?,verified=?
    WHERE uid=? AND kind=? AND conv=? AND id=?`);
  function cursor(target: HistoryTarget, kind: Kind): Cursor {
    const row = db
      .prepare('SELECT data FROM cursors WHERE uid=? AND kind=? AND grp=?')
      .get(target.uid, kind, target.scope === 'current' ? target.groupCode! : '');
    const local: Cursor = row ? JSON.parse(String(row.data)) : {};
    if (target.scope === 'current' && !local.cursor && !local.indexed) {
      const all = cursor({ ...target, scope: 'group' }, kind);
      if (
        all.after !== undefined &&
        !all.cursor &&
        !all.indexed &&
        (!local.after || BigInt(all.after) > BigInt(local.after))
      )
        return all;
    }
    return local;
  }
  function where(t: HistoryTarget, f?: HistoryFilter, hidden?: string[]) {
    let sql = 'uid=?';
    const args = [t.uid];
    if (t.scope !== 'all') {
      sql += ' AND kind=?';
      args.push(t.scope === 'current' ? 'group' : t.scope);
    }
    if (t.scope === 'current') {
      sql += ' AND conv=?';
      args.push(t.groupCode!);
    }
    if (f?.field === 'card' || f?.field === 'nickname') {
      sql += ` AND ${f.field}=?`;
      args.push(f.value);
      if (f.field === 'card') {
        sql += " AND kind='group' AND conv=?";
        args.push(f.groupCode ?? '');
      }
    } else if (f) {
      const tree = devices(t, !!f.confirmed, hidden);
      sql += ` AND (coalesce(platform,''),coalesce(version,'')) IN
        (SELECT value->>0,value->>1 FROM json_each(?))`;
      args.push(JSON.stringify(tree.select(f)));
      if (f.confirmed) sql += ' AND inferred=0';
    }
    if (hidden?.length) {
      sql += ' AND id NOT IN (SELECT value FROM json_each(?))';
      args.push(JSON.stringify(hidden));
    }
    return { sql, args };
  }
  function count(t: HistoryTarget) {
    const { sql, args } = where(t);
    return Number(db.prepare(`SELECT sum(n) AS n FROM counts WHERE ${sql}`).get(...args)?.n ?? 0);
  }
  function point(stamp: unknown): HistoryPoint {
    const [time, , kind, conv, id, seq] = String(stamp).split('|');
    return { time: Number(time), kind: kind as Kind, conv: conv!, id: id!, seq: seq! };
  }
  function stats(rows: Record<string, unknown>[], field: 'nickname' | 'card'): HistoryStat[] {
    return rows.map((r) => ({
      field,
      value: String(r.value),
      groupCode: r.grp ? String(r.grp) : undefined,
      first: point(r.first),
      last: point(r.last),
      count: Number(r.n),
      inferred: 0,
    }));
  }
  const totals = 'min(stamp) AS first,max(stamp) AS last,count(*) AS n';
  let cached: { key: string; tree: ReturnType<typeof build> } | undefined;
  function devices(t: HistoryTarget, confirmed: boolean, hidden?: string[]) {
    const { sql, args } = where(t, undefined, hidden);
    const source = sql + (confirmed ? ' AND inferred=0 AND platform IS NOT NULL' : '');
    const key = JSON.stringify([source, args]);
    if (cached?.key === key) return cached.tree;
    const aggregates = db
      .prepare(`SELECT coalesce(platform,'') AS source,coalesce(version,'') AS version,
      icon,form,channel,sum(inferred) AS inferred,${totals} FROM messages
      WHERE ${source} GROUP BY platform,version ORDER BY first`)
      .all(...args);
    const evidence = db
      .prepare(`SELECT platform AS source,version,time FROM messages WHERE ${source}
      AND verified=1 AND platform IS NOT NULL ORDER BY stamp`)
      .iterate(...args);
    const tree = build(
      aggregates as Parameters<typeof build>[0],
      evidence as Parameters<typeof build>[1],
      point,
    );
    cached = { key, tree };
    return tree;
  }
  return {
    cursor,
    write(t: HistoryTarget, batches: Write[]) {
      db.exec('BEGIN IMMEDIATE');
      try {
        for (const { kind, rows, previous, next, restart } of batches) {
          // 多个范围可能同时补同一段历史，迟到的批次不能覆盖已推进的游标。
          if (previous && JSON.stringify(cursor(t, kind)) !== JSON.stringify(previous)) continue;
          // 重新统计时只替换当前范围的派生记录。首批读取失败不会清空旧结果。
          if (restart) {
            const { sql, args } = where(t.scope === 'all' ? { ...t, scope: kind } : t);
            db.prepare(`DELETE FROM messages WHERE ${sql}`).run(...args);
            db.prepare(`DELETE FROM counts WHERE ${sql}`).run(...args);
            if (kind === 'group' && t.scope !== 'current') {
              db.prepare("DELETE FROM cursors WHERE uid=? AND kind='group'").run(t.uid);
            }
          }
          for (const r of rows) {
            const stamp = [
              String(r.time).padStart(14, '0'),
              String(BigInt(r.msgId) + (1n << 63n)).padStart(20, '0'),
              kind,
              r.conv,
              r.msgId,
              r.seq,
            ].join('|');
            upsert.run(
              t.uid,
              kind,
              r.conv,
              r.msgId,
              r.seq,
              r.time,
              stamp,
              r.nickname ?? null,
              r.card ?? null,
              r.platform ?? null,
              r.version ?? null,
              r.icon ?? null,
              r.form ?? null,
              r.channel ?? null,
              Number(!!r.inferred),
              r.clientSeq,
              r.cluster ?? null,
              Number(!!r.verifiedVersion),
              r.subAppId ?? null,
            );
          }
          if (next)
            db.prepare('INSERT OR REPLACE INTO cursors VALUES(?,?,?,?)').run(
              t.uid,
              kind,
              t.scope === 'current' ? t.groupCode! : '',
              JSON.stringify(next),
            );
        }
        db.exec('COMMIT');
        cached = undefined;
      } catch (e) {
        db.exec('ROLLBACK');
        throw e;
      }
      return count(t);
    },
    summary(t: HistoryTarget, confirmed: boolean, hidden?: string[]) {
      const { sql, args } = where(t, undefined, hidden);
      const source = sql + (t.tab === 'devices' && confirmed ? ' AND inferred=0' : '');
      function group(field: 'nickname' | 'card') {
        const extra = field === 'card' ? ',conv AS grp' : '';
        const by = field === 'card' ? ',conv' : '';
        return stats(
          db
            .prepare(`SELECT ${field} AS value,${totals}${extra} FROM messages
          WHERE ${source} AND ${field} IS NOT NULL GROUP BY ${field}${by} ORDER BY last DESC`)
            .all(...args),
          field,
        );
      }
      const rows =
        t.tab === 'names'
          ? [...group('nickname'), ...group('card')]
          : devices(t, confirmed, hidden).rows;
      const recent =
        t.tab === 'devices' && (t.scope === 'all' || t.scope === 'c2c')
          ? db
              .prepare(`SELECT time,clientSeq,cluster FROM messages WHERE ${source} AND kind='c2c'
          AND clientSeq>0 AND cluster IS NOT NULL ORDER BY stamp DESC LIMIT 4096`)
              .all(...args)
              .reverse()
          : [];
      const complete = (['c2c', 'group'] as const).every((kind) => {
        if (t.scope !== 'all' && kind !== (t.scope === 'current' ? 'group' : t.scope)) return true;
        const c = cursor(t, kind);
        return c.after !== undefined && !c.cursor;
      });
      const total =
        t.tab === 'devices'
          ? rows.reduce((sum, r) => sum + r.count, 0)
          : hidden?.length
            ? Number(db.prepare(`SELECT count(*) AS n FROM messages WHERE ${sql}`).get(...args)?.n)
            : count(t);
      return { rows, count: total, complete, recent };
    },
    periods({ target, filter, hidden }: Where, offset: number) {
      const field = filter.field === 'card' ? 'card' : 'nickname';
      const { sql, args } = where(target, undefined, hidden);
      const scope = field === 'card' ? " AND kind='group' AND conv=?" : '';
      if (scope) args.push(filter.groupCode ?? '');
      const rows = db
        .prepare(`WITH changes AS (
        SELECT stamp,${field} AS value,lag(${field}) OVER (ORDER BY stamp) IS NOT ${field} AS changed
        FROM messages WHERE ${sql}${scope} AND ${field} IS NOT NULL
        ), periods AS (SELECT *,sum(changed) OVER (ORDER BY stamp) AS period FROM changes)
        SELECT value,${totals} FROM periods WHERE value=? GROUP BY period ORDER BY last DESC LIMIT 51 OFFSET ?`)
        .all(...args, filter.value, offset);
      return {
        rows: stats(rows.slice(0, 50), field),
        nextOffset: rows.length > 50 ? offset + 50 : undefined,
      };
    },
    conversations({ target, filter, hidden }: Where) {
      const { sql, args } = where(target, filter, hidden);
      return db
        .prepare(
          `SELECT count(*) AS n,max(stamp) AS last FROM messages WHERE ${sql} GROUP BY kind,conv ORDER BY last DESC`,
        )
        .all(...args)
        .map((row) => ({ last: point(row.last), count: Number(row.n) }));
    },
    messages({ target, filter, hidden }: Where, kind: Kind, conv: string, offset: number) {
      const { sql, args } = where(target, filter, hidden);
      return db
        .prepare(
          `SELECT stamp FROM messages WHERE ${sql} AND kind=? AND conv=? ORDER BY stamp DESC LIMIT 51 OFFSET ?`,
        )
        .all(...args, kind, conv, offset)
        .map((row) => point(row.stamp));
    },
    messagesBySubAppId(subAppId: string): SubAppIdMessageRow[] {
      return db
        .prepare('SELECT uid,kind,conv,id,seq,cluster FROM messages WHERE subAppId=?')
        .all(subAppId)
        .map((row) => ({
          uid: String(row.uid),
          kind: row.kind as Kind,
          conv: String(row.conv),
          id: String(row.id),
          seq: String(row.seq),
          cluster: row.cluster == null ? null : String(row.cluster),
        }));
    },
    updateDeviceFields(rows: DeviceFieldUpdate[]) {
      if (!rows.length) return 0;
      db.exec('BEGIN IMMEDIATE');
      try {
        for (const r of rows) {
          updateDevice.run(
            r.platform ?? null,
            r.version ?? null,
            r.icon ?? null,
            r.form ?? null,
            r.channel ?? null,
            Number(!!r.inferred),
            Number(!!r.verifiedVersion),
            r.uid,
            r.kind,
            r.conv,
            r.id,
          );
        }
        db.exec('COMMIT');
        cached = undefined;
      } catch (e) {
        db.exec('ROLLBACK');
        throw e;
      }
      return rows.length;
    },
  };
}

type Index = ReturnType<typeof openIndex>;
function serve(load: NodeRequire, open: typeof openIndex, build: typeof buildDeviceTree) {
  const { parentPort, workerData } = load(
    'node:worker_threads',
  ) as typeof import('node:worker_threads');
  const index = open(load, workerData, build);
  parentPort!.on('message', ({ id, method, args }) => {
    try {
      const operation = index[method as keyof Index] as (...values: unknown[]) => unknown;
      parentPort!.postMessage({ id, result: operation(...args) });
    } catch (error) {
      parentPort!.postMessage({ id, error });
    }
  });
}

export class PersonHistoryStore {
  private worker?: Worker;
  private serial = 0;
  private waiting = new Map<
    number,
    { resolve: (result: unknown) => void; reject: (error: Error) => void }
  >();
  constructor(private path: string) {}
  call<K extends keyof Index>(
    method: K,
    ...args: Parameters<Index[K]>
  ): Promise<ReturnType<Index[K]>> {
    if (!this.worker) {
      const worker = new Worker(
        `(${serve.toString()})(require,${openIndex.toString()},${buildDeviceTree.toString()})`,
        {
          eval: true,
          workerData: this.path,
        },
      );
      this.worker = worker;
      worker.on('message', ({ id, error, result }) => {
        const entry = this.waiting.get(id);
        this.waiting.delete(id);
        if (error) entry?.reject(error);
        else entry?.resolve(result);
      });
      worker.on('error', (error) => this.close(error));
      worker.on('exit', () => {
        if (this.worker === worker) this.close();
      });
      worker.unref();
    }
    const id = ++this.serial;
    return new Promise((resolve, reject) => {
      this.waiting.set(id, {
        resolve: (result) => resolve(result as ReturnType<Index[K]>),
        reject,
      });
      this.worker!.postMessage({ id, method, args });
    });
  }
  close(error = new Error('账号已切换')) {
    const worker = this.worker;
    this.worker = undefined;
    void worker?.terminate();
    for (const entry of this.waiting.values()) entry.reject(error);
    this.waiting.clear();
  }
}
