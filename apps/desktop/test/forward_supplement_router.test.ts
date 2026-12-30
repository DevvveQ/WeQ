// @vitest-environment node
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { NtHelperBinding, SqlRow, SqlValue } from '@weq/native';
import { ForwardSupplementStore, toProjectedGroupSupplement } from '@weq/service';
import { forwardSupplementRouter } from '../src/main/ipc/routers/forward_supplement';
import { groupMsgToWire } from '../src/main/ipc/serde';
import { canAttachDeviceSource } from '../src/main/ipc/message_device_sources';

const state = vi.hoisted(() => ({
  root: '',
  uin: '10001',
  configId: 'cfg-1',
  store: null as ForwardSupplementStore | null,
  hiddenSessions: [] as Array<{
    storageKey: string;
    chatType: string;
    targetUid: string;
    targetUin: string;
  }>,
  dbs: new Map<string, DatabaseSync>(),
}));

vi.mock('../src/main/context/app_context', () => ({
  getAppContext: () => ({
    account: state.uin
      ? {
          context: { uin: state.uin },
          hiddenSessions: {
            listHiddenSessions: async () => state.hiddenSessions,
          },
        }
      : null,
    services: state.store
      ? {
          accountConfig: { getRecord: () => ({ configId: state.configId }) },
          forwardSupplement: state.store,
          hiddenSessions: {
            listHiddenSessions: async () => state.hiddenSessions,
          },
        }
      : null,
  }),
}));

function createLocalSqliteBinding(): Pick<
  NtHelperBinding,
  'executeSql' | 'executeSqlWrite' | 'closeDb'
> {
  const open = (path: string) => {
    let db = state.dbs.get(path);
    if (!db) {
      db = new DatabaseSync(path);
      state.dbs.set(path, db);
    }
    return db;
  };
  const toParams = (params: SqlValue[] | null | undefined): SQLInputValue[] =>
    (params ?? []).map((p) => (p === undefined ? null : (p as SQLInputValue)));
  return {
    async executeSql(path, sql, params) {
      const db = open(path);
      const stmt = db.prepare(sql);
      stmt.setReadBigInts(false);
      const rows = stmt.all(...toParams(params)) as Record<string, unknown>[];
      return rows.map((row) => Object.values(row) as SqlRow);
    },
    async executeSqlWrite(path, sql, params) {
      const db = open(path);
      if (params?.length) {
        const res = db.prepare(sql).run(...toParams(params));
        return Number(res.changes ?? 0);
      }
      db.exec(sql);
      return 0;
    },
    closeDb(path) {
      const db = state.dbs.get(path);
      if (db) {
        db.close();
        state.dbs.delete(path);
      }
    },
  };
}

afterEach(() => {
  state.store?.dispose();
  state.store = null;
  state.hiddenSessions = [];
  for (const db of state.dbs.values()) db.close();
  state.dbs.clear();
  if (state.root) {
    rmSync(state.root, { recursive: true, force: true });
    state.root = '';
  }
});

function setupRouter() {
  state.root = mkdtempSync(join(tmpdir(), 'weq-fs-router-'));
  const supplementDbPath = join(state.root, 'supplements.db');
  const nt = createLocalSqliteBinding();
  const existingGroupRow = {
    msgId: 1001n,
    msgSeq: 10n,
    msgRandom: 501n,
    targetGroupCode: '88888',
    senderUid: 'u_a',
    senderUin: 10001n,
    sendTime: 1700000100n,
    msgType: 2n,
    subType: 1n,
    elements: [{ kind: 'text', elementType: 1, textContent: '本地已有' }],
    setEmojiList: [],
  };
  state.store = new ForwardSupplementStore(nt, supplementDbPath, {
    groupMsgs: {
      listBySeqsInPartition: async (groupCode, seqs) =>
        groupCode === '88888' && seqs.includes(10n) ? [existingGroupRow as never] : [],
      listLatest: async (groupCode) => (groupCode === '88888' ? [existingGroupRow as never] : []),
    },
    c2cMsgs: {
      listBySeqsInPartition: async () => [],
      listLatest: async () => [],
      browse: async () => [],
    },
  });
  return forwardSupplementRouter.createCaller({});
}

describe('forwardSupplement IPC router 与投影序列化', () => {
  it('拒绝未验证来源与占位目标群号；允许已验证来源 applySupplements/list/remove/checkRoamingHint', async () => {
    const api = setupRouter();
    const binding = { expectedAccountUin: '10001', expectedAccountConfigId: 'cfg-1' };

    // 未验证来源必须拒绝
    await expect(
      api.applySupplements({
        ...binding,
        sourceVerified: false as unknown as true,
        targetKind: 'group',
        targetConvId: '88888',
        sourceForwardKind: 'group',
        sourceForwardMsgId: 'fwd-1',
        sourceForwardConvId: '99999',
        items: [
          {
            msgSeq: '11',
            sendTime: 1700000110,
            sanitizationLevel: 'identity',
            record: { elements: [{ type: 'text', data: { textContent: 'hello' } }] },
          },
        ],
      }),
    ).rejects.toThrow();

    // 占位群号 284840486 必须拒绝
    await expect(
      api.applySupplements({
        ...binding,
        sourceVerified: true,
        targetKind: 'group',
        targetConvId: '284840486',
        sourceForwardKind: 'group',
        sourceForwardMsgId: 'fwd-1',
        sourceForwardConvId: '99999',
        items: [
          {
            msgSeq: '11',
            sendTime: 1700000110,
            sanitizationLevel: 'identity',
            record: { elements: [{ type: 'text', data: { textContent: 'hello' } }] },
          },
        ],
      }),
    ).rejects.toThrow('脱敏占位值');

    // 前置分流检查
    const hint = await api.checkRoamingHint({
      ...binding,
      kind: 'group',
      convId: '88888',
      items: [{ msgSeq: '11', sendTime: 1700000110 }],
    });
    expect(hint.shouldPreferOnlineBackfill).toBe(true);

    // applySupplements：seq=10 命中本地跳过，seq=11/12 写入独立库
    const applied = await api.applySupplements({
      ...binding,
      sourceVerified: true,
      targetKind: 'group',
      targetConvId: '88888',
      sourceForwardKind: 'group',
      sourceForwardMsgId: 'fwd-1',
      sourceForwardConvId: '99999',
      items: [
        {
          msgSeq: '10',
          sendTime: 1700000100,
          sanitizationLevel: 'none',
          record: { elements: [{ type: 'text', data: { textContent: '本地已有' } }] },
        },
        {
          msgSeq: '11',
          sendTime: 1700000110,
          sanitizationLevel: 'identity',
          sendNick: '甲',
          record: { elements: [{ type: 'text', data: { textContent: '补全 11' } }] },
        },
        {
          msgSeq: '12',
          sendTime: 1700000120,
          sanitizationLevel: 'full',
          sendNick: 'QQ用户',
          record: { elements: [{ type: 'text', data: { textContent: '补全 12' } }] },
        },
      ],
    });
    expect(applied.dryRun).toBe(false);
    expect(applied.skippedExisting.map((s) => s.msgSeq)).toEqual(['10']);
    expect(applied.inserted.map((r) => r.msgSeq)).toEqual(['11', '12']);
    expect(applied.roamingHint?.shouldPreferOnlineBackfill).toBe(true);

    // list（按会话 & 按来源转发）
    const byConv = await api.list({ ...binding, kind: 'group', convId: '88888' });
    expect(byConv.items).toHaveLength(2);
    const bySource = await api.list({ ...binding, sourceForwardMsgId: 'fwd-1' });
    expect(bySource.items).toHaveLength(2);

    // 投影序列化透传 forwardSupplement 与 senderName，且跳过实时设备来源富化
    const projected = toProjectedGroupSupplement(byConv.items[0]!);
    const wire = groupMsgToWire(projected);
    expect(wire.forwardSupplement).toMatchObject({
      sourceForwardMsgId: 'fwd-1',
      sourceForwardKind: 'group',
      sanitizationLevel: 'identity',
    });
    expect(wire.senderName).toBe('甲');
    expect(canAttachDeviceSource(wire, 'group', '88888')).toBe(false);

    // 单条撤销 + 按源撤销
    expect(
      await api.remove({
        ...binding,
        mode: 'single',
        kind: 'group',
        convId: '88888',
        msgSeq: '11',
      }),
    ).toEqual({ removed: 1 });
    expect(
      await api.remove({
        ...binding,
        mode: 'bySourceForward',
        sourceForwardMsgId: 'fwd-1',
      }),
    ).toEqual({ removed: 1 });
    expect((await api.list({ ...binding, kind: 'group', convId: '88888' })).items).toEqual([]);
  });

  it('服务端对隐藏会话做兜底鉴权：未传 allowHiddenSession=true 时拒绝写入/查询提示/撤销且 list 返回空，传 true 后放行', async () => {
    const api = setupRouter();
    const binding = { expectedAccountUin: '10001', expectedAccountConfigId: 'cfg-1' };
    state.hiddenSessions = [
      {
        storageKey: 'group:88888',
        chatType: 'KCHATTYPEGROUP',
        targetUid: '88888',
        targetUin: '88888',
      },
    ];

    const payload = {
      ...binding,
      sourceVerified: true as const,
      targetKind: 'group' as const,
      targetConvId: '88888',
      sourceForwardKind: 'group' as const,
      sourceForwardMsgId: 'fwd-hidden-1',
      sourceForwardConvId: '99999',
      items: [
        {
          msgSeq: '21',
          sendTime: 1700000210,
          sanitizationLevel: 'identity' as const,
          sendNick: '隐身群友',
          record: { elements: [{ type: 'text', data: { textContent: '隐藏会话补全' } }] },
        },
      ],
    };

    // 未授权时拒绝 applySupplements 与 checkRoamingHint
    await expect(api.applySupplements(payload)).rejects.toThrow('隐藏会话');
    await expect(
      api.checkRoamingHint({
        ...binding,
        kind: 'group',
        convId: '88888',
        items: [{ msgSeq: '21', sendTime: 1700000210 }],
      }),
    ).rejects.toThrow('隐藏会话');

    // 显式 allowHiddenSession: true 后允许写入
    const applied = await api.applySupplements({ ...payload, allowHiddenSession: true });
    expect(applied.inserted).toHaveLength(1);

    // 未授权时 list 返回空（按会话与按来源转发均拦截）
    expect((await api.list({ ...binding, kind: 'group', convId: '88888' })).items).toEqual([]);
    expect((await api.list({ ...binding, sourceForwardMsgId: 'fwd-hidden-1' })).items).toEqual([]);
    // 授权后 list 可见
    expect(
      (await api.list({ ...binding, kind: 'group', convId: '88888', allowHiddenSession: true }))
        .items,
    ).toHaveLength(1);

    // 未授权时拒绝单条与按源撤销
    await expect(
      api.remove({
        ...binding,
        mode: 'single',
        kind: 'group',
        convId: '88888',
        msgSeq: '21',
      }),
    ).rejects.toThrow('隐藏会话');
    await expect(
      api.remove({
        ...binding,
        mode: 'bySourceForward',
        sourceForwardMsgId: 'fwd-hidden-1',
      }),
    ).rejects.toThrow('隐藏会话');

    // 授权后允许撤销
    expect(
      await api.remove({
        ...binding,
        mode: 'bySourceForward',
        sourceForwardMsgId: 'fwd-hidden-1',
        allowHiddenSession: true,
      }),
    ).toEqual({ removed: 1 });
  });
});
