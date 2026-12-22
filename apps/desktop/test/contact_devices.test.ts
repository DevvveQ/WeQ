import { alternatingVersions } from '../src/shared/device_sequences';
import { resolveDeviceSourcePresentation } from '../src/shared/message_device_source';
import { withWindowDevices } from '../src/renderer/src/views/workspace/deviceWindow';
import type { MessageWire } from '../src/renderer/src/views/workspace/types';
import { describe, expect, it } from 'vitest';
import { bundledQqClientBuildCatalog } from '@weq/codec/qq-client-builds';
import { contactDevices, sequenceEvidence } from '../src/main/contact_devices';

function series(seq: number[]) {
  return seq.map((clientSeq, i) => ({
    clientSeq,
    seq: String(i + 1),
    time: 100 + i,
    cluster: 'android-main' as const,
  }));
}
const pattern = [200, 201, 9000, 9001, 203, 204, 9003, 9004];
describe('私聊序号交替', () => {
  it('缺少构建号时仍可发现同平台交替，序号不传给名片', () => {
    expect(sequenceEvidence(series(pattern))).toEqual([
      { cluster: 'android-main', start: 100, end: 107, labels: [], groupCount: 2 },
    ]);
  });
  it('跳号、回绕、单次回切、异平台、跨日和同秒乱序均不拆分', () => {
    for (const seq of [
      [1, 2, 700, 701],
      [65534, 65535, 1, 2, 3, 4, 5, 6],
      pattern.slice(0, 7),
      [1, 2, 60, 61, 3, 4, 62, 63],
    ]) {
      expect(sequenceEvidence(series(seq))).toEqual([]);
    }
    const rows = series(pattern);
    expect(
      sequenceEvidence(
        rows.map((r) => ({ ...r, cluster: r.clientSeq > 500 ? 'desktop' : r.cluster })),
      ),
    ).toEqual([]);
    expect(sequenceEvidence(rows.map((r) => ({ ...r, time: 100 })))).toEqual([]);
    expect(
      sequenceEvidence(rows.map((r, i) => ({ ...r, time: r.time + (i >= 4 ? 90000 : 0) }))),
    ).toEqual([]);
  });
});

it('按群与消息序号去重，保留同平台两个已核验版本反复交替的记录', () => {
  const groups = pattern.map((n, i) => ({
    conv: '100',
    seq: String(i + 1),
    time: 100 + i,
    source: {
      fromAppId: 1001,
      fromInstId: n < 500 ? 537401671 : 537408668,
      liveCluster: undefined,
    },
  }));
  const summary = contactDevices(
    { privateRows: [], groupRows: series(pattern) },
    {
      recentGroupSources: () => groups,
      lookupBatch: () => new Map(),
    },
    'u_peer',
    '100',
    bundledQqClientBuildCatalog,
    {},
  );
  expect(summary.entries.map((x) => x.count)).toEqual([4, 4]);
  expect(summary.hints).toHaveLength(1);
  expect(summary.hints[0].labels).toHaveLength(2);
  const upgrade = contactDevices(
    { privateRows: [], groupRows: [] },
    {
      recentGroupSources: () => groups.slice(0, 4),
      lookupBatch: () => new Map(),
    },
    'u_peer',
    undefined,
    bundledQqClientBuildCatalog,
    {},
  );
  expect(upgrade.hints).toEqual([]);
});

it('同一构建号仍可有两组私聊序号，不能用机器人记录凑出交替', () => {
  const rows = series(pattern);
  function summarize(skip: boolean) {
    return contactDevices(
      { privateRows: rows, groupRows: [] },
      {
        recentGroupSources: () => [],
        lookupBatch: () =>
          new Map(
            rows.map((r) => [
              r.seq,
              {
                fromAppId: skip && r.clientSeq > 500 ? 3091 : 1001,
                fromInstId: 537407149,
              },
            ]),
          ),
      },
      'u_peer',
      undefined,
      bundledQqClientBuildCatalog,
      {},
    );
  }
  expect(summarize(false).hints).toMatchObject([{ platform: 'Android' }]);
  expect(summarize(true).hints).toEqual([]);
  expect(summarize(true).entries).toMatchObject([{ count: 4 }]);
});

it('同一群消息的实时记录缺少平台信息时，沿用本地特征且只计一次', () => {
  const source = { fromAppId: 1001, fromInstId: undefined, liveCluster: undefined };
  const summary = contactDevices(
    { privateRows: [], groupRows: series([30]) },
    {
      recentGroupSources: () => [{ conv: '70001', seq: '1', time: 100, source }],
      lookupBatch: () => new Map(),
    },
    'u_peer',
    '70001',
    bundledQqClientBuildCatalog,
    {},
  );
  expect(summary.entries).toMatchObject([{ kind: 'android', count: 1 }]);
});

it('三组同平台序号或三个版本都能分别接续', () => {
  const seq = [100, 101, 900, 901, 2000, 2001, 102, 103, 902, 903, 2002, 2003];
  expect(sequenceEvidence(series(seq))).toMatchObject([{ groupCount: 3 }]);
  const labels = ['v1', 'v1', 'v2', 'v2', 'v3', 'v3', 'v1', 'v1', 'v2', 'v2', 'v3', 'v3'];
  expect(alternatingVersions(labels.map((label, i) => ({ label, time: i + 100 })))?.labels).toEqual(
    ['v1', 'v2', 'v3'],
  );
});

it('24 小时内出现 A → B → A（含单条段）识别为两版本并存，单向升级或跨日不误报', () => {
  expect(
    alternatingVersions([
      { label: '9.5.0.44475', time: 1000 },
      { label: '9.3.95.44050', time: 2260 },
      { label: '9.3.95.44050', time: 2267 },
      { label: '9.3.95.44050', time: 2646 },
      { label: '9.5.0.44475', time: 7808 },
    ]),
  ).toEqual({ start: 1000, end: 7808, labels: ['9.5.0.44475', '9.3.95.44050'] });
  expect(
    alternatingVersions([
      { label: '9.3.95.44050', time: 1000 },
      { label: '9.5.0.44475', time: 2000 },
    ]),
  ).toBeUndefined();
  expect(
    alternatingVersions([
      { label: '9.5.0.44475', time: 1000 },
      { label: '9.3.95.44050', time: 50000 },
      { label: '9.5.0.44475', time: 90000 },
    ]),
  ).toBeUndefined();
  // A → B → C → A（单条段）保留中间的 B，不漏算也不误丢。
  expect(
    alternatingVersions([
      { label: 'v1', time: 1000 },
      { label: 'v2', time: 1300 },
      { label: 'v3', time: 1600 },
      { label: 'v1', time: 1900 },
    ]),
  ).toEqual({ start: 1000, end: 1900, labels: ['v1', 'v2', 'v3'] });
  // 相邻两组重叠的回跳窗口合并，与更早的独立旧版本隔离。
  expect(
    alternatingVersions([
      { label: 'old', time: 100 },
      { label: 'v1', time: 90000 },
      { label: 'v2', time: 90100 },
      { label: 'v1', time: 90200 },
      { label: 'v3', time: 90300 },
      { label: 'v2', time: 90400 },
    ]),
  ).toEqual({ start: 90000, end: 90400, labels: ['v1', 'v2', 'v3'] });
});

function messages(seq: number[]): MessageWire[] {
  return series(seq).map((r) => ({
    clientSeq: String(r.clientSeq),
    msgSeq: r.seq,
    sendTime: String(r.time),
    msgId: r.seq,
    senderUid: 'u_peer',
    senderUin: '12345',
    sendType: '0',
    offlineDeviceCluster: r.cluster,
    elements: [],
  }));
}

it('窗口补全只用前后直接证据，不跨会话、不改原消息，不级联补全', () => {
  const rows = messages([1, 2, 3, 4]);
  const m = rows[1]!;
  delete m.offlineDeviceCluster;
  m.deviceSource = { fromAppId: 1001 };
  const projected = withWindowDevices(rows, 'u_peer');
  expect(projected[1]).not.toBe(m);
  expect(projected[0]).toBe(rows[0]);
  expect(withWindowDevices(rows, 'u_peer')[1]).toBe(projected[1]);
  expect(resolveDeviceSourcePresentation(projected[1]?.deviceSource)).toMatchObject({
    matchKind: 'sequence',
    iconKind: 'android',
    menuLabel: 'Android（推测）',
    iconLabel: 'Android（推测）',
    versionLabel: null,
  });
  expect(withWindowDevices(rows, 'u_other')).toBe(rows);
  expect(withWindowDevices(rows.slice(0, 2), 'u_peer')[1]?.deviceSource?.sequenceHint?.side).toBe(
    'previous',
  );
  const third = rows[2]!;
  third.offlineDeviceCluster = 'desktop';
  expect(withWindowDevices(rows, 'u_peer')).toBe(rows);
  delete third.offlineDeviceCluster;
  expect(withWindowDevices(rows, 'u_peer')[1]?.deviceSource?.sequenceHint?.platform).toBe(
    'android-main',
  );
  rows[3]!.clientSeq = '99';
  expect(withWindowDevices(rows, 'u_peer')[2]).toBe(third);
  rows[3]!.clientSeq = '4';
  third.offlineDeviceCluster = 'android-main';
  m.sendType = '2';
  expect(withWindowDevices(rows, 'u_peer')).toBe(rows);
  m.sendType = '0';
  m.deviceSource = { fromInstId: 537391628 };
  expect(withWindowDevices(rows, 'u_peer')).toBe(rows);
});

it('图标提示与菜单共用私聊交替分组，组号不写回原始消息', () => {
  const rows = messages(pattern);
  const annotated = withWindowDevices(rows, 'u_peer');
  expect(annotated.map((m) => m.deviceSource?.sequenceHint?.group)).toEqual([
    1, 1, 2, 2, 1, 1, 2, 2,
  ]);
  expect(
    resolveDeviceSourcePresentation(
      annotated[0]?.deviceSource,
      undefined,
      undefined,
      'android-main',
    ),
  ).toMatchObject({ iconLabel: 'Android · 本段第 1 组', menuLabel: 'Android · 本段第 1 组' });
  expect(rows[0]?.deviceSource).toBeUndefined();
});

it('两次分离的双端交替不累加为四组', () => {
  const twice = [
    ...series(pattern),
    ...series(pattern.map((n) => n + 500)).map((r) => ({ ...r, time: r.time + 90000 })),
  ];
  expect(sequenceEvidence(twice)).toMatchObject([{ groupCount: 2, start: 90100, end: 90107 }]);
});

it('名片区分直接识别和序号补充，不串用下一条推测', () => {
  const privateRows = series([11, 12, 13, 14, 15]).map((r, i) => ({
    ...r,
    cluster: i === 0 || i === 4 ? r.cluster : undefined,
  }));
  const summary = contactDevices(
    { privateRows, groupRows: [] },
    { lookupBatch: () => new Map(), recentGroupSources: () => [] },
    'u_peer',
    undefined,
    bundledQqClientBuildCatalog,
    {},
  );
  expect(summary.entries).toMatchObject([{ kind: 'android', count: 5, supplemented: 3 }]);
});

it('单侧补全接受 60 秒和差 4，拒绝超界、倒序、回绕与跨多条接力', () => {
  for (const seq of [
    [1, 6],
    [45, 44],
    [65534, 1],
    [0, 1],
    [1, 1],
  ]) {
    const rows = messages(seq);
    delete rows[1]!.offlineDeviceCluster;
    expect(withWindowDevices(rows, 'u_peer')).toBe(rows);
  }
  const rows = messages([1, 5]);
  delete rows[0]!.offlineDeviceCluster;
  rows[1]!.sendTime = '160';
  const next = withWindowDevices(rows, 'u_peer')[0]?.deviceSource;
  expect(next?.sequenceHint?.side).toBe('next');
  expect(resolveDeviceSourcePresentation(next)?.originLabel).toContain('下一条');
  rows[1]!.sendTime = '161';
  expect(withWindowDevices(rows, 'u_peer')).toBe(rows);
});
