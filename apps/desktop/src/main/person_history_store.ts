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
  const MIN_INT64 = -(1n << 63n);
  const MAX_INT64 = (1n << 63n) - 1n;
  const parseInt64 = (value: unknown): bigint => {
    const raw = typeof value === 'bigint' ? value : BigInt(String(value ?? 0));
    if (raw < MIN_INT64 || raw > MAX_INT64) throw new RangeError(`超出 int64 范围: ${raw}`);
    return raw;
  };
  const parseInt64Opt = (value: unknown): bigint | null => {
    if (value === null || value === undefined) return null;
    const text = String(value).trim();
    if (!/^-?\d{1,19}$/.test(text)) return null;
    try {
      const raw = BigInt(text);
      return raw >= MIN_INT64 && raw <= MAX_INT64 ? raw : null;
    } catch {
      return null;
    }
  };
  const kindCode = (kind: string): number => (kind === 'group' ? 1 : 0);
  const kindName = (code: unknown): Kind => (Number(code) === 1 ? 'group' : 'c2c');
  const createCompactSchema = () => {
    db.exec(`
      CREATE TABLE IF NOT EXISTS dict_str(id INTEGER PRIMARY KEY, val TEXT UNIQUE NOT NULL);
      CREATE TABLE IF NOT EXISTS messages(
        uid INTEGER NOT NULL, kind INTEGER NOT NULL, conv INTEGER NOT NULL,
        id INTEGER NOT NULL, seq INTEGER NOT NULL, time INTEGER NOT NULL,
        nickname INTEGER, card INTEGER, platform INTEGER, version INTEGER,
        icon INTEGER, form INTEGER, channel INTEGER, inferred INTEGER NOT NULL,
        clientSeq INTEGER, cluster INTEGER, verified INTEGER NOT NULL, subAppId INTEGER,
        PRIMARY KEY(uid, kind, conv, id)
      ) WITHOUT ROWID;
      CREATE INDEX IF NOT EXISTS timeline ON messages(uid, time DESC, id DESC);
      CREATE INDEX IF NOT EXISTS conversation ON messages(uid, kind, conv, time DESC, id DESC);
      CREATE INDEX IF NOT EXISTS sub_app_id ON messages(subAppId) WHERE subAppId IS NOT NULL;
      CREATE TABLE IF NOT EXISTS cursors(
        uid INTEGER NOT NULL, kind INTEGER NOT NULL, grp INTEGER NOT NULL, data TEXT NOT NULL,
        PRIMARY KEY(uid, kind, grp)
      ) WITHOUT ROWID;
      CREATE TABLE IF NOT EXISTS counts(
        uid INTEGER NOT NULL, kind INTEGER NOT NULL, conv INTEGER NOT NULL, n INTEGER NOT NULL,
        PRIMARY KEY(uid, kind, conv)
      ) WITHOUT ROWID;
      CREATE TRIGGER IF NOT EXISTS count_insert AFTER INSERT ON messages BEGIN
        INSERT INTO counts VALUES(new.uid, new.kind, new.conv, 1)
        ON CONFLICT(uid, kind, conv) DO UPDATE SET n = n + 1;
      END;`);
  };
  db.exec(`PRAGMA busy_timeout=2000; PRAGMA auto_vacuum=INCREMENTAL; PRAGMA journal_mode=WAL;
    PRAGMA synchronous=NORMAL; PRAGMA journal_size_limit=4194304;`);
  const legacyCols = db.prepare('PRAGMA table_info(messages)').all() as Array<{ name: string }>;
  const isLegacy = legacyCols.some((c) => c.name === 'stamp');
  const DICT_CACHE_LIMIT = 8_192;
  let strToId = new Map<string, number>();
  let idToStr = new Map<number, string>();
  const clearDictCache = () => {
    strToId = new Map();
    idToStr = new Map();
  };
  const cacheDict = (value: string, id: number) => {
    if (!strToId.has(value) && strToId.size >= DICT_CACHE_LIMIT)
      strToId.delete(strToId.keys().next().value!);
    if (!idToStr.has(id) && idToStr.size >= DICT_CACHE_LIMIT)
      idToStr.delete(idToStr.keys().next().value!);
    strToId.set(value, id);
    idToStr.set(id, value);
  };
  if (!isLegacy) createCompactSchema();
  const dictReady = () => {
    if (isLegacy) createCompactSchema();
  };
  // dict 语句在紧凑表就绪后再 prepare；旧库先迁移再建语句。
  let getDictId: ReturnType<typeof db.prepare>;
  let putDictStr: ReturnType<typeof db.prepare>;
  let getDictStr: ReturnType<typeof db.prepare>;
  const prepareDictStmts = () => {
    getDictId = db.prepare('SELECT id FROM dict_str WHERE val=?');
    putDictStr = db.prepare('INSERT INTO dict_str(val) VALUES(?)');
    getDictStr = db.prepare('SELECT val FROM dict_str WHERE id=?');
  };
  const lookupStrId = (value: string): number | undefined => {
    const cached = strToId.get(value);
    if (cached !== undefined) return cached;
    const row = getDictId.get(value) as { id: number } | undefined;
    if (!row) return undefined;
    const id = Number(row.id);
    cacheDict(value, id);
    return id;
  };
  const intern = (value: string): number => {
    const existing = lookupStrId(value);
    if (existing !== undefined) return existing;
    const id = Number(putDictStr.run(value).lastInsertRowid);
    cacheDict(value, id);
    return id;
  };
  const internOpt = (value: unknown): number | null => {
    if (value === null || value === undefined) return null;
    return intern(String(value));
  };
  const strOf = (id: number): string => {
    const cached = idToStr.get(id);
    if (cached !== undefined) return cached;
    const row = getDictStr.get(id) as { val: string } | undefined;
    if (!row) return '';
    cacheDict(row.val, id);
    return row.val;
  };
  if (isLegacy) {
    const legacyNames = new Set(legacyCols.map((c) => c.name));
    const hasCursors = Boolean(
      db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='cursors'").get(),
    );
    const hasCounts = Boolean(
      db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='counts'").get(),
    );
    db.exec('BEGIN IMMEDIATE');
    try {
      db.exec('DROP TRIGGER IF EXISTS count_insert;');
      db.exec(
        'DROP INDEX IF EXISTS timeline; DROP INDEX IF EXISTS conversation; DROP INDEX IF EXISTS sub_app_id;',
      );
      db.exec('ALTER TABLE messages RENAME TO _legacy_messages;');
      if (hasCursors) db.exec('ALTER TABLE cursors RENAME TO _legacy_cursors;');
      if (hasCounts) db.exec('DROP TABLE counts;');
      createCompactSchema();
      prepareDictStmts();
      const selCols = [
        'uid',
        'kind',
        'conv',
        'id',
        'seq',
        'time',
        'nickname',
        'card',
        'platform',
        'version',
        'icon',
        'form',
        legacyNames.has('channel') ? 'channel' : 'NULL AS channel',
        'inferred',
        'clientSeq',
        'cluster',
        'verified',
        legacyNames.has('subAppId') ? 'subAppId' : 'NULL AS subAppId',
      ].join(',');
      const ins = db.prepare(`INSERT OR REPLACE INTO messages(
        uid,kind,conv,id,seq,time,nickname,card,platform,version,icon,form,channel,inferred,clientSeq,cluster,verified,subAppId
      ) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`);
      for (const r of db.prepare(`SELECT ${selCols} FROM _legacy_messages`).iterate() as Iterable<
        Record<string, unknown>
      >) {
        const normalizeWeq = r.icon === 'weq' || r.platform === 'WeQ';
        ins.run(
          intern(String(r.uid)),
          kindCode(String(r.kind)),
          intern(String(r.conv)),
          parseInt64(r.id),
          parseInt64(r.seq),
          Number(r.time),
          internOpt(r.nickname),
          internOpt(r.card),
          internOpt(normalizeWeq ? '本机 QQ' : r.platform),
          internOpt(r.version),
          internOpt(normalizeWeq ? 'desktop' : r.icon),
          internOpt(r.form),
          internOpt(r.channel),
          normalizeWeq ? 0 : Number(r.inferred ?? 0),
          Number(r.clientSeq ?? 0),
          internOpt(r.cluster),
          Number(r.verified ?? 0),
          internOpt(r.subAppId),
        );
      }
      if (hasCursors) {
        const insCur = db.prepare('INSERT OR REPLACE INTO cursors VALUES(?,?,?,?)');
        for (const r of db.prepare('SELECT uid,kind,grp,data FROM _legacy_cursors').all() as Array<{
          uid: string;
          kind: string;
          grp: string;
          data: string;
        }>) {
          insCur.run(intern(r.uid), kindCode(r.kind), r.grp ? intern(r.grp) : 0, r.data);
        }
        db.exec('DROP TABLE _legacy_cursors;');
      }
      db.exec(
        'DELETE FROM counts; INSERT INTO counts SELECT uid,kind,conv,COUNT(*) FROM messages GROUP BY uid,kind,conv;',
      );
      db.exec('DROP TABLE _legacy_messages;');
      db.exec('COMMIT');
    } catch (error) {
      db.exec('ROLLBACK');
      clearDictCache();
      throw error;
    }
  } else {
    dictReady();
    prepareDictStmts();
    const weqIcon = lookupStrId('weq');
    const weqPlat = lookupStrId('WeQ');
    if (weqIcon !== undefined || weqPlat !== undefined) {
      const localPlat = intern('本机 QQ');
      const desktopIcon = intern('desktop');
      db.prepare(
        'UPDATE messages SET platform=?, icon=?, inferred=0 WHERE icon=? OR platform=?',
      ).run(localPlat, desktopIcon, weqIcon ?? -1, weqPlat ?? -1);
    }
  }
  if (path !== ':memory:') {
    const mode = Number(
      (db.prepare('PRAGMA auto_vacuum').get() as { auto_vacuum: number }).auto_vacuum,
    );
    if (mode !== 2) {
      try {
        db.exec('PRAGMA auto_vacuum=INCREMENTAL; VACUUM;');
      } catch {
        /* 下次打开时重试 */
      }
    } else if (isLegacy) {
      try {
        db.exec('PRAGMA incremental_vacuum;');
      } catch {
        /* 下次回收时重试 */
      }
    }
  }
  const upsert = db.prepare(`INSERT INTO messages(
      uid,kind,conv,id,seq,time,nickname,card,platform,version,icon,form,channel,inferred,clientSeq,cluster,verified,subAppId
    ) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
    ON CONFLICT(uid,kind,conv,id) DO UPDATE SET
      seq=excluded.seq,time=excluded.time,nickname=excluded.nickname,
      card=excluded.card,platform=excluded.platform,version=excluded.version,icon=excluded.icon,form=excluded.form,
      channel=excluded.channel,inferred=excluded.inferred,clientSeq=excluded.clientSeq,cluster=excluded.cluster,
      verified=excluded.verified,subAppId=excluded.subAppId`);
  const updateDevice = db.prepare(`UPDATE messages SET
      platform=?,version=?,icon=?,form=?,channel=?,inferred=?,verified=?
    WHERE uid=? AND kind=? AND conv=? AND id=?`);
  // 运行期临时拼接排序键以替代落盘 stamp 列；time 与 id 均按有符号 int64 偏移避开负数和最小值溢出。
  const signedKey = (col: string) =>
    `(CASE WHEN ${col}<0 THEN '0'||printf('%019d',9223372036854775807+(${col}+1)) ELSE '1'||printf('%019d',${col}) END)`;
  const stampExpr = `${signedKey('time')}||'|'||${signedKey('id')}||'|'||kind||'|'||conv||'|'||id||'|'||seq||'|'||time`;
  const totals = `min(${stampExpr}) AS first,max(${stampExpr}) AS last,count(*) AS n`;
  function cursor(target: HistoryTarget, kind: Kind): Cursor {
    const uidId = lookupStrId(target.uid);
    if (uidId === undefined) return {};
    const grpId = target.scope === 'current' ? lookupStrId(target.groupCode!) : 0;
    const row =
      grpId === undefined
        ? undefined
        : db
            .prepare('SELECT data FROM cursors WHERE uid=? AND kind=? AND grp=?')
            .get(uidId, kindCode(kind), grpId);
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
    const uidId = lookupStrId(t.uid);
    if (uidId === undefined) return { sql: '1=0', args: [] as Array<string | number> };
    let sql = 'uid=?';
    const args: Array<string | number> = [uidId];
    if (t.scope !== 'all') {
      sql += ' AND kind=?';
      args.push(kindCode(t.scope === 'current' ? 'group' : t.scope));
    }
    if (t.scope === 'current') {
      const convId = lookupStrId(t.groupCode!);
      if (convId === undefined) return { sql: '1=0', args: [] };
      sql += ' AND conv=?';
      args.push(convId);
    }
    if (f?.field === 'card' || f?.field === 'nickname') {
      const valId = lookupStrId(f.value);
      if (valId === undefined) return { sql: '1=0', args: [] };
      sql += ` AND ${f.field}=?`;
      args.push(valId);
      if (f.field === 'card') {
        const grpId = lookupStrId(f.groupCode ?? '');
        if (grpId === undefined) return { sql: '1=0', args: [] };
        sql += ' AND kind=1 AND conv=?';
        args.push(grpId);
      }
    } else if (f) {
      const tree = devices(t, !!f.confirmed, hidden);
      const emptyId = lookupStrId('');
      const expand = (val: string): number[] => {
        if (val === '') return emptyId === undefined ? [0] : [0, emptyId];
        const id = lookupStrId(val);
        return id === undefined ? [] : [id];
      };
      const pairs: Array<[number, number]> = [];
      for (const [p, v] of tree.select(f)) {
        for (const pId of expand(p)) {
          for (const vId of expand(v)) pairs.push([pId, vId]);
        }
      }
      if (!pairs.length) return { sql: '1=0', args: [] };
      sql += ` AND (coalesce(platform,0),coalesce(version,0)) IN
        (SELECT value->>0,value->>1 FROM json_each(?))`;
      args.push(JSON.stringify(pairs));
      if (f.confirmed) sql += ' AND inferred=0';
    }
    if (hidden?.length) {
      const ids = hidden
        .map((item) => parseInt64Opt(item))
        .filter((item): item is bigint => item !== null)
        .map((item) => item.toString());
      if (ids.length) {
        sql += ' AND id NOT IN (SELECT CAST(value AS INTEGER) FROM json_each(?))';
        args.push(JSON.stringify(ids));
      }
    }
    return { sql, args };
  }
  function count(t: HistoryTarget) {
    const { sql, args } = where(t);
    return Number(db.prepare(`SELECT sum(n) AS n FROM counts WHERE ${sql}`).get(...args)?.n ?? 0);
  }
  function point(stamp: unknown): HistoryPoint {
    const [, , kind, conv, id, seq, rawTime] = String(stamp).split('|');
    return {
      time: Number(rawTime),
      kind: kindName(kind),
      conv: strOf(Number(conv)),
      id: id!,
      seq: seq!,
    };
  }
  function stats(rows: Record<string, unknown>[], field: 'nickname' | 'card'): HistoryStat[] {
    return rows.map((r) => ({
      field,
      value: strOf(Number(r.value)),
      groupCode: r.grp == null ? undefined : strOf(Number(r.grp)),
      first: point(r.first),
      last: point(r.last),
      count: Number(r.n),
      inferred: 0,
    }));
  }
  let cached: { key: string; tree: ReturnType<typeof build> } | undefined;
  function devices(t: HistoryTarget, confirmed: boolean, hidden?: string[]) {
    const { sql, args } = where(t, undefined, hidden);
    const source = sql + (confirmed ? ' AND inferred=0 AND platform IS NOT NULL' : '');
    const key = JSON.stringify([source, args]);
    if (cached?.key === key) return cached.tree;
    const rawAggregates = db
      .prepare(`SELECT coalesce(platform,0) AS source_id,coalesce(version,0) AS version_id,
      icon,form,channel,sum(inferred) AS inferred,${totals} FROM messages
      WHERE ${source} GROUP BY platform,version ORDER BY first`)
      .all(...args) as Array<Record<string, unknown>>;
    const aggregates = rawAggregates.map((r) => ({
      source: Number(r.source_id) ? strOf(Number(r.source_id)) : '',
      version: Number(r.version_id) ? strOf(Number(r.version_id)) : '',
      icon: r.icon == null ? null : strOf(Number(r.icon)),
      form: r.form == null ? null : strOf(Number(r.form)),
      channel: r.channel == null ? null : strOf(Number(r.channel)),
      inferred: Number(r.inferred),
      first: r.first,
      last: r.last,
      n: Number(r.n),
    }));
    const rawEvidence = db
      .prepare(`SELECT platform AS source_id,version AS version_id,time FROM messages WHERE ${source}
      AND verified=1 AND platform IS NOT NULL ORDER BY time,id`)
      .iterate(...args) as Iterable<{ source_id: number; version_id: number | null; time: number }>;
    function* mapEvidence() {
      for (const r of rawEvidence) {
        yield {
          source: strOf(Number(r.source_id)),
          version: r.version_id == null ? null : strOf(Number(r.version_id)),
          time: Number(r.time),
        };
      }
    }
    const tree = build(
      aggregates as unknown as Parameters<typeof build>[0],
      mapEvidence() as unknown as Parameters<typeof build>[1],
      point,
    );
    cached = { key, tree };
    return tree;
  }
  return {
    cursor,
    write(t: HistoryTarget, batches: Write[]) {
      let restarted = false;
      db.exec('BEGIN IMMEDIATE');
      try {
        for (const { kind, rows, previous, next, restart } of batches) {
          // 多个范围可能同时补同一段历史，迟到的批次不能覆盖已推进的游标。
          if (previous && JSON.stringify(cursor(t, kind)) !== JSON.stringify(previous)) continue;
          const uidId = intern(t.uid);
          const kCode = kindCode(kind);
          // 重新统计时只替换当前范围的派生记录。首批读取失败不会清空旧结果。
          if (restart) {
            restarted = true;
            const { sql, args } = where(t.scope === 'all' ? { ...t, scope: kind } : t);
            db.prepare(`DELETE FROM messages WHERE ${sql}`).run(...args);
            db.prepare(`DELETE FROM counts WHERE ${sql}`).run(...args);
            if (kind === 'group' && t.scope !== 'current') {
              db.prepare('DELETE FROM cursors WHERE uid=? AND kind=1').run(uidId);
            }
          }
          for (const r of rows) {
            upsert.run(
              uidId,
              kCode,
              intern(r.conv),
              parseInt64(r.msgId),
              parseInt64(r.seq),
              r.time,
              internOpt(r.nickname),
              internOpt(r.card),
              internOpt(r.platform),
              internOpt(r.version),
              internOpt(r.icon),
              internOpt(r.form),
              internOpt(r.channel),
              Number(!!r.inferred),
              r.clientSeq,
              internOpt(r.cluster),
              Number(!!r.verifiedVersion),
              internOpt(r.subAppId),
            );
          }
          if (next)
            db.prepare('INSERT OR REPLACE INTO cursors VALUES(?,?,?,?)').run(
              uidId,
              kCode,
              t.scope === 'current' ? intern(t.groupCode!) : 0,
              JSON.stringify(next),
            );
        }
        db.exec('COMMIT');
        cached = undefined;
      } catch (e) {
        db.exec('ROLLBACK');
        clearDictCache();
        throw e;
      }
      if (restarted && path !== ':memory:') {
        try {
          db.exec('PRAGMA incremental_vacuum(256);');
        } catch {
          /* 批次已提交，回收遇锁留待下次触发 */
        }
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
            .all(...args) as Array<Record<string, unknown>>,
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
              .prepare(`SELECT time,clientSeq,cluster AS cluster_id FROM messages WHERE ${source} AND kind=0
          AND clientSeq>0 AND cluster IS NOT NULL ORDER BY time DESC,id DESC LIMIT 4096`)
              .all(...args)
              .map((r) => ({
                time: Number(r.time),
                clientSeq: Number(r.clientSeq),
                cluster: r.cluster_id == null ? null : strOf(Number(r.cluster_id)),
              }))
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
      const valId = lookupStrId(filter.value);
      if (valId === undefined) return { rows: [], nextOffset: undefined };
      const { sql, args } = where(target, undefined, hidden);
      let scope = '';
      if (field === 'card') {
        const grpId = lookupStrId(filter.groupCode ?? '');
        if (grpId === undefined) return { rows: [], nextOffset: undefined };
        scope = ' AND kind=1 AND conv=?';
        args.push(grpId);
      }
      const rows = db
        .prepare(`WITH changes AS (
        SELECT time,id,${stampExpr} AS stamp,${field} AS value,lag(${field}) OVER (ORDER BY time,id) IS NOT ${field} AS changed
        FROM messages WHERE ${sql}${scope} AND ${field} IS NOT NULL
        ), periods AS (SELECT *,sum(changed) OVER (ORDER BY time,id) AS period FROM changes)
        SELECT value,min(stamp) AS first,max(stamp) AS last,count(*) AS n
        FROM periods WHERE value=? GROUP BY period ORDER BY last DESC LIMIT 51 OFFSET ?`)
        .all(...args, valId, offset) as Array<Record<string, unknown>>;
      return {
        rows: stats(rows.slice(0, 50), field),
        nextOffset: rows.length > 50 ? offset + 50 : undefined,
      };
    },
    conversations({ target, filter, hidden }: Where) {
      const { sql, args } = where(target, filter, hidden);
      return db
        .prepare(
          `SELECT count(*) AS n,max(${stampExpr}) AS last FROM messages WHERE ${sql} GROUP BY kind,conv ORDER BY last DESC`,
        )
        .all(...args)
        .map((row) => ({ last: point(row.last), count: Number(row.n) }));
    },
    messages({ target, filter, hidden }: Where, kind: Kind, conv: string, offset: number) {
      const convId = lookupStrId(conv);
      if (convId === undefined) return [];
      const { sql, args } = where(target, filter, hidden);
      return db
        .prepare(
          `SELECT time,kind,conv,CAST(id AS TEXT) AS id_text,CAST(seq AS TEXT) AS seq_text
          FROM messages WHERE ${sql} AND kind=? AND conv=? ORDER BY time DESC,id DESC LIMIT 51 OFFSET ?`,
        )
        .all(...args, kindCode(kind), convId, offset)
        .map((row) => ({
          time: Number(row.time),
          kind: kindName(row.kind),
          conv: strOf(Number(row.conv)),
          id: String(row.id_text),
          seq: String(row.seq_text),
        }));
    },
    messageWindow(
      { target, filter, hidden }: Where,
      kind: Kind,
      conv: string,
      offset: number,
      anchor?: { time: number; id: string },
    ) {
      const convId = lookupStrId(conv);
      if (convId === undefined) return { rows: [], offset: 0 };
      const { sql, args } = where(target, filter, hidden);
      let pageOffset = offset;
      if (anchor) {
        const anchorId = parseInt64Opt(anchor.id);
        if (anchorId !== null) {
          const newer = Number(
            db
              .prepare(
                `SELECT count(*) AS n FROM messages
                WHERE ${sql} AND kind=? AND conv=? AND (time,id)>(?,?)`,
              )
              .get(...args, kindCode(kind), convId, anchor.time, anchorId)?.n ?? 0,
          );
          pageOffset = Math.max(0, newer - 20);
        }
      }
      const rows = db
        .prepare(
          `SELECT time,kind,conv,CAST(id AS TEXT) AS id_text,CAST(seq AS TEXT) AS seq_text
          FROM messages WHERE ${sql} AND kind=? AND conv=? ORDER BY time DESC,id DESC LIMIT 51 OFFSET ?`,
        )
        .all(...args, kindCode(kind), convId, pageOffset)
        .map((row) => ({
          time: Number(row.time),
          kind: kindName(row.kind),
          conv: strOf(Number(row.conv)),
          id: String(row.id_text),
          seq: String(row.seq_text),
        }));
      return { rows, offset: pageOffset };
    },
    messagesBySubAppId(subAppId: string): SubAppIdMessageRow[] {
      const subId = lookupStrId(subAppId);
      if (subId === undefined) return [];
      return db
        .prepare(
          'SELECT uid,kind,conv,CAST(id AS TEXT) AS id,CAST(seq AS TEXT) AS seq,cluster FROM messages WHERE subAppId=?',
        )
        .all(subId)
        .map((row) => ({
          uid: strOf(Number(row.uid)),
          kind: kindName(row.kind),
          conv: strOf(Number(row.conv)),
          id: String(row.id),
          seq: String(row.seq),
          cluster: row.cluster == null ? null : strOf(Number(row.cluster)),
        }));
    },
    updateDeviceFields(rows: DeviceFieldUpdate[]) {
      if (!rows.length) return 0;
      let updated = 0;
      db.exec('BEGIN IMMEDIATE');
      try {
        for (const r of rows) {
          const uidId = lookupStrId(r.uid);
          const convId = lookupStrId(r.conv);
          if (uidId === undefined || convId === undefined) continue;
          updateDevice.run(
            internOpt(r.platform),
            internOpt(r.version),
            internOpt(r.icon),
            internOpt(r.form),
            internOpt(r.channel),
            Number(!!r.inferred),
            Number(!!r.verifiedVersion),
            uidId,
            kindCode(r.kind),
            convId,
            parseInt64(r.id),
          );
          updated++;
        }
        db.exec('COMMIT');
        cached = undefined;
      } catch (e) {
        db.exec('ROLLBACK');
        clearDictCache();
        throw e;
      }
      return updated;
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
