import { setImmediate as yieldToEventLoop } from 'node:timers/promises';
import { ProtoMsg } from '@weq/codec';
import {
  GroupNotifyGroupInfoColumn,
  GroupNotifyOperatedColumn,
  GroupNotifyOperatorColumn,
  GroupNotifyActorColumn,
} from '@weq/codec/proto/group_info/notify';
import type { DatabaseAlgorithms, NtHelperBinding, SqlRow, SqlValue } from '@weq/native';
import { QqDb } from '../qq_db';
import { databaseRequestSignal } from '../query_schedule';

const groupCodec = new ProtoMsg(GroupNotifyGroupInfoColumn);
const operatedCodec = new ProtoMsg(GroupNotifyOperatedColumn);
const operatorCodec = new ProtoMsg(GroupNotifyOperatorColumn);
const actorCodec = new ProtoMsg(GroupNotifyActorColumn);

export enum GroupNotifyStatus {
  Apply = 1,
  SetAdmin = 3,
  Kicked = 6,
  Rejected = 11,
  Quit = 13,
  RevokeAdmin = 15,
  RevokeAdminNotice = 16,
}

/** 61003 — 这条通知的处理状态。 */
export enum GroupNotifyVerifyStatus {
  /** 无需处理（退群/被踢等纯知会类通知）。 */
  NoAction = 0,
  /** 待处理（入群申请挂着，等管理员点同意/拒绝）。 */
  Pending = 1,
  Agreed = 2,
  Refused = 3,
}

export interface GroupNotifyUserInfo {
  uid: string;
  nick: string;
  /** QQ 号。列里没有，由 service 层查 profile_info_v6 补上（未命中为 ''）。 */
  uin?: string;
}

export interface GroupNotifyGroupInfo {
  groupUin: bigint;
  groupName: string;
}

export interface GroupNotify {
  /** 61001 原值，用于 QQ 通知已读同步。 */
  sequence?: bigint;
  /** 61001 去掉末三位。原列有毫秒和微秒两种精度，此值也用于已有的通知标识。 */
  msgTime: number;
  status: GroupNotifyStatus;
  verifyStatus: GroupNotifyVerifyStatus;
  groupInfo?: GroupNotifyGroupInfo;
  operatedUser?: GroupNotifyUserInfo;
  operatorUser?: GroupNotifyUserInfo;
  opTime: number; // s
  remark: string;
  systemRemark: string;
  sourceTable: 'group_notify_list' | 'doubt_group_notify_list';
}

export interface GroupNotifyDbOptions {
  dbPath: string;
  key?: string;
  algo?: DatabaseAlgorithms;
}

const SELECT_COLUMNS = `"61001","61002","61003","61004","61005","61006","61007","61008","61010","61011"`;

export class GroupNotifyDb {
  private readonly qq: QqDb;

  constructor(nt: NtHelperBinding, opts: GroupNotifyDbOptions) {
    this.qq = new QqDb(nt, { dbPath: opts.dbPath, key: opts.key, algo: opts.algo });
  }

  /** 只取本次入群附近已获同意的申请，避免重进群误用旧记录。 */
  async approvedJoin(group: bigint, uid: string, joinedAt: number): Promise<boolean> {
    return (await this.approvedJoinTime(group, uid, joinedAt)) !== undefined;
  }

  /** 申请人和群号位于独立的消息体。先按时间筛选，再逐页比对，不能只看全账号的头 128 条。 */
  async approvedJoinTime(
    group: bigint,
    uid: string,
    joinedAt: number,
    tolerance = 60,
  ): Promise<number | undefined> {
    if (
      !uid ||
      !Number.isSafeInteger(joinedAt) ||
      joinedAt <= 1 ||
      !Number.isSafeInteger(tolerance) ||
      tolerance < 0 ||
      tolerance > 60
    )
      return;
    const signal = databaseRequestSignal();
    let pageSize = 128;
    let closest: number | undefined;
    for (const table of ['group_notify_list', 'doubt_group_notify_list'] as const) {
      signal?.throwIfAborted();
      const exists = await this.qq.hasTable(table);
      signal?.throwIfAborted();
      if (!exists) continue;
      let cursor: bigint | undefined;
      while (true) {
        signal?.throwIfAborted();
        const { rows, limit } = await this.qq.queryPage(
          `SELECT rowid, "61004", "61005", "61008" FROM ${table}
           WHERE "61002" = ? AND "61003" = ? AND "61008" BETWEEN ? AND ?
           ${cursor === undefined ? '' : 'AND rowid < ?'} ORDER BY rowid DESC LIMIT ?`,
          [
            GroupNotifyStatus.Apply,
            GroupNotifyVerifyStatus.Agreed,
            joinedAt - tolerance,
            joinedAt + tolerance,
            ...(cursor === undefined ? [] : [cursor]),
          ],
          pageSize,
        );
        signal?.throwIfAborted();
        for (const [, groupBlob, operatedBlob, time] of rows) {
          if (!(groupBlob instanceof Uint8Array) || !(operatedBlob instanceof Uint8Array)) continue;
          try {
            if (
              toBigint(groupCodec.decode(groupBlob).body?.groupUin) !== group ||
              operatedCodec.decode(operatedBlob).body?.uid !== uid
            )
              continue;
          } catch {
            // 单条损坏的群信息或申请人不能遮住后面的有效记录。
            continue;
          }
          const at = Number(time);
          if (!Number.isSafeInteger(at)) continue;
          if (at === joinedAt) return at;
          if (closest === undefined || Math.abs(at - joinedAt) < Math.abs(closest - joinedAt))
            closest = at;
        }
        if (rows.length < limit) break;
        // 原生读取超出预算后会缩小本页，后续沿用缩小的页长，不能把它当成末页。
        pageSize = limit;
        cursor = toBigint(rows.at(-1)![0]);
        await yieldToEventLoop();
      }
    }
    return closest;
  }

  /**
   * 列出指定群在本地已获批准的入群申请记录（含正常与过滤表），按操作时间倒序。
   * 用于双向入群/邀请溯源中区分「审批人」与「邀请人」。
   */
  async listApprovedJoinsForGroup(group: bigint, limit = 500): Promise<GroupNotify[]> {
    const matched: GroupNotify[] = [];
    const signal = databaseRequestSignal();
    for (const table of ['group_notify_list', 'doubt_group_notify_list'] as const) {
      signal?.throwIfAborted();
      if (!(await this.qq.hasTable(table))) continue;
      const columns = await this.qq.tableColumns(table);
      const select = SELECT_COLUMNS.split(',')
        .map((column) => (columns.has(column.slice(1, -1)) ? column : 'NULL'))
        .join(',');
      let cursor: bigint | undefined;
      let pageSize = 256;
      for (;;) {
        signal?.throwIfAborted();
        const page = await this.qq.queryPage(
          `SELECT rowid,${select} FROM ${table}
           WHERE "61002" = ? AND "61003" = ?
            ${cursor === undefined ? '' : 'AND rowid < ?'} ORDER BY rowid DESC LIMIT ?`,
          [
            GroupNotifyStatus.Apply,
            GroupNotifyVerifyStatus.Agreed,
            ...(cursor === undefined ? [] : [cursor]),
          ],
          pageSize,
        );
        signal?.throwIfAborted();
        for (const [, ...fields] of page.rows) {
          const record = rowToNotify(fields, table);
          if (record.groupInfo?.groupUin === group && record.operatedUser?.uid)
            matched.push(record);
        }
        if (page.rows.length < page.limit) break;
        pageSize = page.limit;
        cursor = toBigint(page.rows.at(-1)![0]);
        await yieldToEventLoop();
      }
    }
    matched.sort((a, b) => b.opTime - a.opTime || b.msgTime - a.msgTime);
    return limit === -1 ? matched : matched.slice(0, Math.max(1, Math.min(limit, 5000)));
  }

  async listNormal(limit = 100, offset = 0): Promise<GroupNotify[]> {
    return this.listFromTable('group_notify_list', limit, offset);
  }

  async listDoubt(limit = 100, offset = 0): Promise<GroupNotify[]> {
    return this.listFromTable('doubt_group_notify_list', limit, offset);
  }

  private async listFromTable(
    tableName: 'group_notify_list' | 'doubt_group_notify_list',
    limit: number,
    offset: number,
  ): Promise<GroupNotify[]> {
    if (!(await this.qq.hasTable(tableName))) return [];
    const rows = await this.qq.query(
      `SELECT ${SELECT_COLUMNS} FROM ${tableName} ORDER BY "61001" DESC LIMIT ? OFFSET ?`,
      [limit, offset],
    );
    return rows.map((row) => rowToNotify(row, tableName));
  }

  close(): void {
    this.qq.close();
  }
}

function rowToNotify(
  row: SqlRow,
  sourceTable: 'group_notify_list' | 'doubt_group_notify_list',
): GroupNotify {
  const groupBlob = row[3];
  const operatedBlob = row[4];
  const operatorBlob = row[5];
  const actorBlob = row[6];

  let groupInfo: GroupNotifyGroupInfo | undefined;
  if (groupBlob instanceof Uint8Array) {
    try {
      const decoded = groupCodec.decode(groupBlob);
      if (decoded.body) {
        groupInfo = {
          groupUin: toBigint(decoded.body.groupUin),
          groupName: String(decoded.body.groupName ?? ''),
        };
      }
    } catch {}
  }

  let operatedUser: GroupNotifyUserInfo | undefined;
  if (operatedBlob instanceof Uint8Array) {
    try {
      const decoded = operatedCodec.decode(operatedBlob);
      if (decoded.body) {
        operatedUser = {
          uid: String(decoded.body.uid ?? ''),
          nick: String(decoded.body.nick ?? ''),
        };
      }
    } catch {}
  }

  // 审批记录优先读 61007，撤管通知等记录的处理人在 61006。
  let operatorUser: GroupNotifyUserInfo | undefined;
  if (actorBlob instanceof Uint8Array) {
    try {
      const decoded = actorCodec.decode(actorBlob);
      if (decoded.body) {
        operatorUser = {
          uid: String(decoded.body.uid ?? ''),
          nick: String(decoded.body.nick ?? ''),
        };
      }
    } catch {}
  }

  if (!operatorUser && operatorBlob instanceof Uint8Array) {
    try {
      const decoded = operatorCodec.decode(operatorBlob);
      if (decoded.body) {
        operatorUser = {
          uid: String(decoded.body.uid ?? ''),
          nick: String(decoded.body.nick ?? ''),
        };
      }
    } catch {}
  }

  return {
    sequence: toBigint(row[0]),
    msgTime: Number(toBigint(row[0]) / 1000n),
    status: Number(row[1] ?? 0) as GroupNotifyStatus,
    verifyStatus: Number(row[2] ?? 0) as GroupNotifyVerifyStatus,
    groupInfo,
    operatedUser,
    operatorUser,
    opTime: Number(row[7] ?? 0),
    remark: String(row[8] ?? ''),
    systemRemark: String(row[9] ?? ''),
    sourceTable,
  };
}

function toBigint(v: SqlValue | undefined): bigint {
  if (v === undefined || v === null) return 0n;
  if (typeof v === 'bigint') return v;
  if (typeof v === 'number') return BigInt(v);
  if (typeof v === 'string' && v !== '') return BigInt(v);
  return 0n;
}
